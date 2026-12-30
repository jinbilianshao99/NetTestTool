'use strict';
const { spawn } = require('child_process');
const core = require('../core');

function createPingModule(ctx) {
    const { safeSend, decodeOutput, registerTask } = ctx;
    const state = { timer: null, children: new Set(), running: false, runId: 0 };
    const multiState = { timer: null, children: new Set(), running: false, runId: 0 };
    const stabilityState = { timer: null, children: new Set(), running: false, runId: 0 };
    const standaloneChildren = new Set();

    function stop(silent = false, reason = 'stopped') {
        const wasRunning = state.running || state.timer !== null || state.children.size > 0;
        const endedRunId = state.runId;
        state.running = false;
        state.runId += 1;
        if (state.timer) { clearInterval(state.timer); state.timer = null; }
        state.children.forEach(c => { try { c.kill(); } catch (e) {} });
        state.children.clear();
        if (wasRunning) {
            const status = reason === 'completed' ? 'completed' : reason === 'error' ? 'failed' : 'stopped';
            safeSend('ping-status', { runId: endedRunId, running: false, reason, status });
            if (!silent) {
                const msg = reason === 'completed'
                    ? '\n--- Ping 已完成指定次数 ---\n'
                    : reason === 'error'
                        ? '\n--- Ping 因错误已中止 ---\n'
                        : '\n--- Ping 已停止 ---\n';
                safeSend('ping-reply', msg);
            }
        }
    }

    function stopMulti(silent = false) {
        const wasRunning = multiState.running || multiState.timer !== null || multiState.children.size > 0;
        const endedRunId = multiState.runId;
        multiState.running = false;
        multiState.runId += 1;
        if (multiState.timer) { clearInterval(multiState.timer); multiState.timer = null; }
        multiState.children.forEach(c => { try { c.kill(); } catch (e) {} });
        multiState.children.clear();
        if (wasRunning && !silent) {
            safeSend('ping-multi-status', { runId: endedRunId, running: false, status: 'stopped' });
        }
    }

    function stopStability(silent = false) {
        const wasRunning = stabilityState.running || stabilityState.timer !== null || stabilityState.children.size > 0;
        const endedRunId = stabilityState.runId;
        stabilityState.running = false;
        stabilityState.runId += 1;
        if (stabilityState.timer) { clearInterval(stabilityState.timer); stabilityState.timer = null; }
        stabilityState.children.forEach(c => { try { c.kill(); } catch (e) {} });
        stabilityState.children.clear();
        if (wasRunning && !silent) {
            safeSend('stability-status', { runId: endedRunId, running: false, status: 'stopped' });
        }
    }

    /**
     * 执行单次 ICMP Ping，返回明确分类的状态：ok | timeout | unreachable | missing_cmd | cancelled | error
     */
    function probeOnce(target, bytes = 32, childrenSet = null, timeoutMs = 2500, opts = {}) {
        return new Promise((resolve) => {
            const signal = opts && opts.signal;
            if (signal && signal.aborted) {
                return resolve({ target, ok: false, status: 'cancelled', rtt: null, subMs: false, error: '已取消' });
            }
            let args;
            try { args = core.pingArgs(target, bytes, process.platform); }
            catch (e) { return resolve({ target, ok: false, status: 'error', rtt: null, subMs: false, error: e.message }); }

            let child;
            try {
                child = spawn('ping', args, { windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
            } catch (e) {
                const missing = e && e.code === 'ENOENT';
                return resolve({
                    target, ok: false,
                    status: missing ? 'missing_cmd' : 'error',
                    rtt: null, subMs: false,
                    error: missing ? '系统缺少 ping 命令 (请安装 iputils-ping)' : e.message
                });
            }

            const trackSet = childrenSet || standaloneChildren;
            trackSet.add(child);
            const outChunks = [];
            const errChunks = [];
            let settled = false;
            let timedOut = false;

            const cancelProbe = () => {
                try { child.kill(); } catch (e) {}
                finish({ target, ok: false, status: 'cancelled', rtt: null, subMs: false, error: '已取消' });
            };
            const regHandle = (!childrenSet && typeof registerTask === 'function')
                ? registerTask({ module: 'ping-probe', label: target, cancel: cancelProbe })
                : null;

            const onAbort = () => cancelProbe();
            if (signal) signal.addEventListener('abort', onAbort, { once: true });

            const finish = (res) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
                if (regHandle) regHandle.done();
                trackSet.delete(child);
                resolve(res);
            };

            const timer = setTimeout(() => {
                timedOut = true;
                try { child.kill(); } catch (e) {}
                finish({ target, ok: false, status: 'timeout', rtt: null, subMs: false, error: '请求超时' });
            }, timeoutMs);

            child.stdout.on('data', d => outChunks.push(d));
            child.stderr.on('data', d => errChunks.push(d));
            child.on('error', e => {
                const missing = e && e.code === 'ENOENT';
                finish({
                    target, ok: false,
                    status: missing ? 'missing_cmd' : 'error',
                    rtt: null, subMs: false,
                    error: missing ? '系统缺少 ping 命令 (请安装 iputils-ping)' : e.message
                });
            });
            child.on('close', () => {
                const output = decodeOutput(Buffer.concat(outChunks));
                const errText = decodeOutput(Buffer.concat(errChunks)).trim();
                const combined = `${output}\n${errText}`;
                if (/ttl=/i.test(output)) {
                    const { rtt, subMs } = core.parsePingRtt(output);
                    finish({ target, ok: true, status: 'ok', rtt: rtt !== null ? rtt : 0, subMs, error: null });
                } else if (/unreachable|无法访问目标主机|Network is unreachable|No route to host/i.test(combined)) {
                    finish({ target, ok: false, status: 'unreachable', rtt: null, subMs: false, error: '目标主机或网络不可达' });
                } else if (/could not find host|Name or service not known|unknown host|Temporary failure in name resolution|找不到主机/i.test(combined)) {
                    finish({ target, ok: false, status: 'unreachable', rtt: null, subMs: false, error: '域名无法解析' });
                } else if (timedOut || /timed out|超时|100% packet loss|100\.0% packet loss|0 received/i.test(combined)) {
                    finish({ target, ok: false, status: 'timeout', rtt: null, subMs: false, error: '请求超时' });
                } else if (/Operation not permitted|Permission denied/i.test(combined)) {
                    finish({ target, ok: false, status: 'error', rtt: null, subMs: false, error: 'ICMP 权限不足' });
                } else {
                    finish({ target, ok: false, status: 'error', rtt: null, subMs: false, error: errText.split(/\r?\n/)[0] || '无响应' });
                }
            });
        });
    }

    return {
        probeOnce,

        start(config) {
            stop(true);
            const { target, interval, size, count } = config || {};
            const intervalSec = core.clampNum(interval, 0.1, 3600, 1);
            const intervalMs = Math.max(100, Math.round(intervalSec * 1000));
            const bytes = core.clampInt(size, 1, 65500, 32);
            const maxCount = core.clampInt(count, 0, 10000, 0);

            try { core.pingArgs(target, bytes, process.platform); }
            catch (e) {
                safeSend('ping-reply', `❌ ${e.message}\n`);
                safeSend('ping-status', { runId: state.runId, running: false, reason: 'error', status: 'failed', error: e.message });
                return;
            }

            state.running = true;
            const currentRunId = ++state.runId;
            let sentCount = 0;
            let inFlight = false;
            safeSend('ping-status', { runId: currentRunId, running: true, status: 'running' });
            const countLabel = maxCount > 0 ? `，共 ${maxCount} 次` : '，持续测试';
            safeSend('ping-reply', `开始 Ping ${target} (包大小 ${bytes} 字节，间隔 ${intervalSec}s${countLabel})...\n`);

            const tick = () => {
                if (!state.running || state.runId !== currentRunId) return;
                if (inFlight) return;
                if (maxCount > 0 && sentCount >= maxCount) {
                    stop(false, 'completed');
                    return;
                }
                sentCount += 1;
                const seq = sentCount;
                inFlight = true;

                probeOnce(target, bytes, state.children, 3000).then((res) => {
                    inFlight = false;
                    if (!state.running || state.runId !== currentRunId) return;

                    const timestamp = new Date().toISOString();
                    safeSend('ping-sample', { runId: currentRunId, seq, timestamp, ...res });

                    if (res.status === 'missing_cmd') {
                        safeSend('ping-reply', `❌ ${res.error}\n`);
                        stop(false, 'error');
                        return;
                    }

                    if (res.status === 'ok') {
                        const timeStr = res.rtt !== null ? `时间${res.subMs ? '<' : '='}${res.rtt}ms` : '';
                        safeSend('ping-reply', `来自 ${target} 的回复: 字节=${bytes}${timeStr ? ' ' + timeStr : ''}\n`);
                    } else if (res.status === 'timeout') {
                        safeSend('ping-reply', '请求超时\n');
                    } else if (res.status === 'unreachable') {
                        safeSend('ping-reply', `⚠️ 不可达: ${res.error}\n`);
                    } else {
                        safeSend('ping-reply', `❌ ${res.error}\n`);
                    }

                    if (maxCount > 0 && sentCount >= maxCount) {
                        stop(false, 'completed');
                    }
                });
            };

            tick();
            state.timer = setInterval(tick, intervalMs);
        },

        startMulti(config) {
            stopMulti(true);
            const { targets, interval, size } = config || {};
            const rawList = Array.isArray(targets)
                ? targets
                : String(targets || '').split(/[,;\n\s]+/);
            const cleanTargets = Array.from(new Set(rawList.map(t => String(t).trim()).filter(Boolean))).slice(0, 10);
            const validTargets = cleanTargets.filter(t => core.isValidTarget(t));

            if (!validTargets.length) {
                safeSend('ping-multi-status', { running: false, error: '请输入至少一个有效的目标 IP 或域名' });
                return;
            }

            const intervalSec = core.clampNum(interval, 0.5, 3600, 1);
            const intervalMs = Math.max(500, Math.round(intervalSec * 1000));
            const bytes = core.clampInt(size, 1, 65500, 32);

            multiState.running = true;
            const currentRunId = ++multiState.runId;
            const inFlight = new Set();

            safeSend('ping-multi-status', { runId: currentRunId, running: true, status: 'running', targets: validTargets });

            const round = () => {
                if (!multiState.running || multiState.runId !== currentRunId) return;
                for (const host of validTargets) {
                    if (inFlight.has(host)) continue;
                    inFlight.add(host);
                    probeOnce(host, bytes, multiState.children, 2500).then(res => {
                        inFlight.delete(host);
                        if (!multiState.running || multiState.runId !== currentRunId) return;
                        if (res.status === 'missing_cmd') {
                            safeSend('ping-multi-status', { runId: currentRunId, running: false, status: 'failed', error: res.error });
                            stopMulti(true);
                            return;
                        }
                        safeSend('ping-multi-reply', { runId: currentRunId, ...res });
                    });
                }
            };

            round();
            multiState.timer = setInterval(round, intervalMs);
        },

        startStability(config) {
            stopStability(true);
            const { targets, interval = 2, latencyAlertMs = 150, failThreshold = 2 } = config || {};
            const rawList = Array.isArray(targets) ? targets : String(targets || '').split(/[,;\n\s]+/);
            const validTargets = Array.from(new Set(rawList.map(t => String(t).trim()).filter(t => core.isValidTarget(t)))).slice(0, 10);
            if (!validTargets.length) {
                safeSend('stability-status', { runId: stabilityState.runId, running: false, status: 'failed', error: '请输入至少一个有效的监控目标 IP 或域名' });
                return;
            }

            const intervalSec = core.clampNum(interval, 1, 3600, 2);
            const intervalMs = Math.round(intervalSec * 1000);
            const alertMs = core.clampInt(latencyAlertMs, 1, 10000, 150);
            const failCountThreshold = core.clampInt(failThreshold, 1, 20, 2);

            stabilityState.running = true;
            const currentRunId = ++stabilityState.runId;
            const inFlight = new Set();
            const hostState = new Map();
            validTargets.forEach(t => {
                hostState.set(t, { online: true, consecutiveFails: 0, outageStart: null });
            });

            safeSend('stability-status', {
                runId: currentRunId,
                running: true,
                status: 'running',
                targets: validTargets,
                intervalSec,
                latencyAlertMs: alertMs,
                failThreshold: failCountThreshold,
                startedAt: new Date().toISOString()
            });

            const round = () => {
                if (!stabilityState.running || stabilityState.runId !== currentRunId) return;
                for (const host of validTargets) {
                    if (inFlight.has(host)) continue;
                    inFlight.add(host);
                    probeOnce(host, 32, stabilityState.children, 2500).then(res => {
                        inFlight.delete(host);
                        if (!stabilityState.running || stabilityState.runId !== currentRunId) return;
                        if (res.status === 'missing_cmd') {
                            safeSend('stability-status', { runId: currentRunId, running: false, status: 'failed', error: res.error });
                            stopStability(true);
                            return;
                        }
                        const now = Date.now();
                        const ts = new Date(now).toISOString();
                        const hs = hostState.get(host);

                        if (res.ok) {
                            if (!hs.online) {
                                const downSec = hs.outageStart ? Number(((now - hs.outageStart) / 1000).toFixed(1)) : 0;
                                hs.online = true;
                                hs.outageStart = null;
                                safeSend('stability-event', {
                                    runId: currentRunId,
                                    type: 'recovery',
                                    target: host,
                                    timestamp: ts,
                                    durationSec: downSec,
                                    message: `${host} 已恢复在线（中断 ${downSec}s）`
                                });
                            }
                            hs.consecutiveFails = 0;
                            if (res.rtt !== null && res.rtt > alertMs) {
                                safeSend('stability-event', {
                                    runId: currentRunId,
                                    type: 'alert',
                                    target: host,
                                    timestamp: ts,
                                    rtt: res.rtt,
                                    message: `${host} 延迟超阈值: ${res.rtt.toFixed(1)} ms (> ${alertMs} ms)`
                                });
                            }
                        } else {
                            hs.consecutiveFails += 1;
                            if (hs.online && hs.consecutiveFails >= failCountThreshold) {
                                hs.online = false;
                                hs.outageStart = now;
                                safeSend('stability-event', {
                                    runId: currentRunId,
                                    type: 'outage',
                                    target: host,
                                    timestamp: ts,
                                    message: `${host} 连续 ${hs.consecutiveFails} 次探测失败 (${res.error || '超时'})，判定离线`
                                });
                            }
                        }

                        safeSend('stability-tick', {
                            runId: currentRunId,
                            ...res,
                            timestamp: ts,
                            online: hs.online
                        });
                    });
                }
            };

            round();
            stabilityState.timer = setInterval(round, intervalMs);
        },

        stop: () => stop(false, 'stopped'),
        stopMulti: () => stopMulti(false),
        stopStability: () => stopStability(false),
        cleanup() {
            stop(true, 'stopped');
            stopMulti(true);
            stopStability(true);
            standaloneChildren.forEach(c => { try { c.kill(); } catch (e) {} });
            standaloneChildren.clear();
        }
    };
}

module.exports = { createPingModule };
