'use strict';
const { spawn } = require('child_process');
const core = require('../core');

function createPingModule(ctx) {
    const { safeSend, decodeOutput } = ctx;
    const state = { timer: null, children: new Set(), running: false, runId: 0 };

    function stop(silent = false, reason = 'stopped') {
        const wasRunning = state.running || state.timer !== null || state.children.size > 0;
        state.running = false;
        state.runId += 1;
        if (state.timer) { clearInterval(state.timer); state.timer = null; }
        state.children.forEach(c => {
            try { c.kill(); } catch (e) {}
        });
        state.children.clear();
        if (wasRunning) {
            safeSend('ping-status', { running: false, reason });
            if (!silent) {
                safeSend('ping-reply', reason === 'completed' ? '\n--- Ping 已完成指定次数 ---\n' : '\n--- Ping 已停止 ---\n');
            }
        }
    }

    return {
        start(config) {
            stop(true);
            const { target, interval, size, count } = config || {};
            const intervalSec = core.clampNum(interval, 0.1, 3600, 1);
            const intervalMs = Math.max(100, Math.round(intervalSec * 1000));
            const bytes = core.clampInt(size, 1, 65500, 32);
            const maxCount = core.clampInt(count, 0, 10000, 0); // 0 表示持续
            let args;
            try { args = core.pingArgs(target, bytes, process.platform); }
            catch (e) {
                safeSend('ping-reply', `❌ ${e.message}\n`);
                safeSend('ping-status', { running: false, reason: 'error' });
                return;
            }

            state.running = true;
            const currentRunId = state.runId;
            let sentCount = 0;
            safeSend('ping-status', { running: true });
            const countLabel = maxCount > 0 ? `，共 ${maxCount} 次` : '，持续测试';
            safeSend('ping-reply', `开始 Ping ${target} (包大小 ${bytes} 字节，间隔 ${intervalSec}s${countLabel})...\n`);

            const tick = () => {
                if (!state.running || state.runId !== currentRunId) return;
                if (state.children.size > 0) return;
                if (maxCount > 0 && sentCount >= maxCount) {
                    stop(false, 'completed');
                    return;
                }
                sentCount += 1;

                let child;
                try { child = spawn('ping', args, { windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }); }
                catch (e) {
                    safeSend('ping-reply', `❌ 无法启动 ping: ${e.message}\n`);
                    stop(true, 'error');
                    return;
                }
                state.children.add(child);
                const outChunks = [];
                const errChunks = [];
                let timedOut = false;
                const timer = setTimeout(() => {
                    timedOut = true;
                    try { child.kill(); } catch (e) {}
                }, 3000);

                child.stdout.on('data', d => outChunks.push(d));
                child.stderr.on('data', d => errChunks.push(d));
                child.on('error', e => {
                    if (state.runId !== currentRunId) return;
                    safeSend('ping-reply', `❌ ${e.message}\n`);
                });
                child.on('close', () => {
                    clearTimeout(timer);
                    state.children.delete(child);
                    if (!state.running || state.runId !== currentRunId) return;

                    const output = decodeOutput(Buffer.concat(outChunks));
                    const errText = decodeOutput(Buffer.concat(errChunks)).trim();
                    let reply;
                    if (/ttl=/i.test(output)) {
                        const { rtt, subMs } = core.parsePingRtt(output);
                        const timeStr = rtt !== null ? `时间${subMs ? '<' : '='}${rtt}ms` : '';
                        reply = `来自 ${target} 的回复: 字节=${bytes}${timeStr ? ' ' + timeStr : ''}`;
                    } else if (timedOut || /timed out|超时|100% packet loss|100\.0% packet loss/i.test(output)) {
                        reply = '请求超时';
                    } else if (errText) {
                        reply = `❌ ${errText.split(/\r?\n/)[0]}`;
                    } else {
                        reply = output.trim().split(/\r?\n/)[0] || '无响应';
                    }
                    safeSend('ping-reply', `${reply}\n`);

                    if (maxCount > 0 && sentCount >= maxCount) {
                        stop(false, 'completed');
                    }
                });
            };

            tick();
            state.timer = setInterval(tick, intervalMs);
        },

        stop: () => stop(false, 'stopped'),
        cleanup: () => stop(true, 'stopped')
    };
}

module.exports = { createPingModule };
