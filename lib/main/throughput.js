'use strict';
const { spawn } = require('child_process');
const core = require('../core');

/**
 * 吞吐量测试模块（iPerf 2 高级模式）：
 * 支持服务端/客户端、多流 (-P)、绑定源网卡 (-B)、双向测试 (-d / -r)、
 * UDP 抖动与丢包解析、速率阶梯测试 (Rate Ladder) 与 TCP vs UDP 对比。
 */
function createThroughputModule(ctx) {
    const { safeSend, decodeOutput, getIperfPath, diagnoseIperf } = ctx;
    const state = {
        serverProcess: null,
        clientProcess: null,
        serverSession: null,
        clientSession: null,
        batchCancelled: false,
        batchRunning: false
    };

    function getDiag(version = 'iperf2') {
        if (typeof diagnoseIperf === 'function') return diagnoseIperf(version);
        const p = getIperfPath(version);
        return { ok: Boolean(p), path: p, source: p ? 'bundled' : 'missing', error: p ? null : `${version} 未找到`, hint: '' };
    }

    function stopServer(silent = false) {
        if (state.serverProcess) {
            if (state.serverSession) state.serverSession.manualStop = true;
            try { state.serverProcess.kill(); } catch (e) { console.warn('[Throughput] 停止服务端失败:', e.message); }
            state.serverProcess = null;
            safeSend('tp-server-status', { running: false });
            if (!silent) safeSend('tp-log', '🛑 服务端已手动停止');
        }
    }

    function stopClient(silent = false) {
        state.batchCancelled = true;
        if (state.clientProcess) {
            if (state.clientSession) state.clientSession.manualStop = true;
            try { state.clientProcess.kill(); } catch (e) { console.warn('[Throughput] 停止客户端失败:', e.message); }
            state.clientProcess = null;
            safeSend('tp-client-status', { running: false });
            if (!silent) safeSend('tp-log', '🛑 测试已手动停止');
        } else if (state.batchRunning) {
            state.batchRunning = false;
            safeSend('tp-client-status', { running: false });
            if (!silent) safeSend('tp-log', '🛑 批量测速已停止');
        }
    }

    function formatServerOutput(line) {
        const parsed = core.parseIperfLine(line);
        if (parsed.message === null) return null;
        const text = parsed.message;
        if (text.includes('Server listening')) {
            const m = text.match(/listening on (?:TCP|UDP)?\s*port\s*(\d+)|listening on (\d+)/i);
            const port = m ? (m[1] || m[2]) : 'unknown';
            return `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n🎯 服务器监听中 | 端口: ${port}\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
        }
        if (text.includes('Accepted connection')) {
            const m = text.match(/from ([0-9.]+), port (\d+)/);
            if (m) return `\n📥 客户端已连接\n   来源: ${m[1]}:${m[2]}\n   时间: ${new Date().toLocaleTimeString()}`;
        }
        if (parsed.speed !== null) safeSend('tp-data', parsed.speed.toFixed(2));
        if (parsed.jitterMs !== null || parsed.lossPct !== null) {
            safeSend('tp-metrics', {
                jitterMs: parsed.jitterMs,
                lostPackets: parsed.lostPackets,
                totalPackets: parsed.totalPackets,
                lossPct: parsed.lossPct
            });
        }
        return text;
    }

    function formatClientStart(config, title = '🚀 开始吞吐量测试') {
        const { ip, port, protocol, duration, bandwidth, version, parallel, bindAddress, bidirMode } = config;
        const streams = core.clampInt(parallel, 1, 16, 1);
        const bidirLabel = bidirMode === 'dual' ? ' | 双向并发 (-d)' : bidirMode === 'tradeoff' ? ' | 双向交替 (-r)' : '';
        const bindLabel = bindAddress ? ` | 源地址 ${bindAddress}` : '';
        const lines = [
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            title,
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            `   目标: ${ip}:${port}` + (version === 'iperf3' ? ' (iPerf3)' : ' (iPerf2)') + bindLabel,
            `   协议: ${String(protocol || 'tcp').toUpperCase()}` +
                (protocol === 'udp' ? ` | 目标带宽 ${bandwidth} Mbps` : '') +
                (streams > 1 ? ` | 并行流 ${streams}` : '') + bidirLabel,
            `   时长: ${duration} 秒 | 开始: ${new Date().toLocaleTimeString()}`
        ];
        return lines.join('\n');
    }

    function formatClientOutput(line, session) {
        const parsed = core.parseIperfLine(line);
        if (parsed.message === null) return { message: null, speed: null };
        const text = parsed.message;
        if (text.includes('Connecting to host')) {
            const m = text.match(/Connecting to host ([^,]+), port (\d+)/);
            if (m) return { message: `🔗 正在连接 ${m[1]}:${m[2]}…`, speed: null };
        }
        if (parsed.jitterMs !== null || parsed.lossPct !== null) {
            if (session) {
                session.jitterMs = parsed.jitterMs;
                session.lostPackets = parsed.lostPackets;
                session.totalPackets = parsed.totalPackets;
                session.lossPct = parsed.lossPct;
            }
            safeSend('tp-metrics', {
                jitterMs: parsed.jitterMs,
                lostPackets: parsed.lostPackets,
                totalPackets: parsed.totalPackets,
                lossPct: parsed.lossPct
            });
        }
        if (/sender|receiver/.test(text) && /\[\s*\d+\]/.test(text)) {
            const m = text.match(/\[\s*\d+\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.]+\s+\w+Bytes)\s+([\d.]+\s+\w+bits\/sec)\s+(sender|receiver)/);
            if (m) {
                const role = m[5];
                return {
                    message: `\n${'━'.repeat(60)}\n${role === 'sender' ? '📤 发送端' : '📥 接收端'}汇总 (${m[1]}-${m[2]}s)\n   总传输: ${m[3]}  平均: ${m[4]}\n${'━'.repeat(60)}`,
                    speed: null
                };
            }
        }
        const lossMatch = text.match(/([\d.]+)\s*\/\s*([\d.]+)\s*\(([\d.]+)%\)\s*$/);
        if (lossMatch && /datagrams|Jitter|Lost|ms/i.test(text)) {
            const loss = parseFloat(lossMatch[3]);
            const emoji = loss < 1 ? '✅' : loss < 5 ? '⚠️' : '❌';
            return { message: `${emoji} UDP 抖动/丢包: ${text}`, speed: null };
        }
        const useSpeed = parsed.speed !== null && (!session || session.parallel <= 1 || parsed.isSum);
        if (useSpeed && session) {
            session.count += 1;
            session.sum += parsed.speed;
            if (parsed.speed > session.max) session.max = parsed.speed;
        }
        return { message: text, speed: useSpeed ? parsed.speed.toFixed(2) : null };
    }

    function formatClientClose(code, session) {
        if (!session) return code === 0 ? '✅ 测试完成' : `⚠️ 测试异常退出 (代码: ${code})`;
        const duration = Math.max(0, Math.round((Date.now() - session.startTime) / 1000));
        const lines = ['━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', '📊 测试完成'];
        if (session.count > 0) {
            const avg = session.sum / session.count;
            let extra = '';
            if (session.jitterMs !== null) extra += `  抖动: ${session.jitterMs.toFixed(3)} ms`;
            if (session.lossPct !== null) extra += `  丢包: ${session.lossPct.toFixed(2)}%`;
            lines.push(`   总时长: ${duration}s  平均: ${avg.toFixed(2)} Mbps  峰值: ${session.max.toFixed(2)} Mbps${extra}`);
        } else {
            lines.push(`   总时长: ${duration}s  无有效速率数据`);
        }
        const statusStr = session.manualStop
            ? '🛑 已手动停止'
            : (code === 0 ? '✅ 正常完成' : `⚠️ 异常退出 (代码: ${code})`);
        lines.push(`   状态: ${statusStr}  结束: ${new Date().toLocaleTimeString()}`);
        lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        return lines.join('\n');
    }

    function formatServerClose(code, session) {
        const duration = session ? Math.max(0, Math.round((Date.now() - session.startTime) / 1000)) : 0;
        const statusStr = session && session.manualStop
            ? '🛑 已手动停止'
            : (code === 0 ? '✅ 正常关闭' : `⚠️ 异常退出 (代码: ${code})`);
        return [
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            '🛑 服务端已停止',
            `   运行时长: ${duration}s  状态: ${statusStr}  结束: ${new Date().toLocaleTimeString()}`
        ].join('\n');
    }

    /**
     * 运行单次 iPerf 客户端并返回结构化统计（供单次测试、速率阶梯、对比模式与自动化测试共用）。
     */
    function runClientOnce(config, opts = {}) {
        const emitUi = opts.emitUi !== false;
        const title = opts.title || '🚀 开始吞吐量测试';
        return new Promise((resolve) => {
            const { ip, port, protocol = 'tcp', duration = 5, version = 'iperf2' } = config || {};
            const diag = getDiag(version);
            if (!diag.ok || !diag.path) {
                const msg = `❌ ${diag.error}${diag.hint ? ` — ${diag.hint}` : ''}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { running: false, error: msg });
                }
                return resolve({ ok: false, error: msg, avgMbps: 0, peakMbps: 0, jitterMs: null, lossPct: null });
            }

            let args;
            try { args = core.iperfClientArgs({ ...config, protocol, duration, version }); }
            catch (e) {
                const msg = `❌ 错误: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { running: false, error: msg });
                }
                return resolve({ ok: false, error: msg, avgMbps: 0, peakMbps: 0, jitterMs: null, lossPct: null });
            }

            const session = {
                role: 'client',
                protocol: protocol.toUpperCase(),
                version,
                target: `${ip}:${port}`,
                duration,
                parallel: core.clampInt(config.parallel, 1, 16, 1),
                startTime: Date.now(),
                count: 0,
                sum: 0,
                max: 0,
                jitterMs: null,
                lostPackets: null,
                totalPackets: null,
                lossPct: null,
                manualStop: false
            };

            let child;
            try {
                child = spawn(diag.path, args, { windowsHide: true });
            } catch (e) {
                const msg = `❌ 无法启动 ${version}: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { running: false, error: msg });
                }
                return resolve({ ok: false, error: msg, avgMbps: 0, peakMbps: 0, jitterMs: null, lossPct: null });
            }

            if (emitUi) {
                state.clientProcess = child;
                state.clientSession = session;
                safeSend('tp-client-status', { running: true });
                safeSend('tp-log', formatClientStart({ ...config, protocol, duration, version }, title));
            }

            let outputBuffer = '';
            let lastErr = '';
            let settled = false;
            const done = (res) => {
                if (settled) return;
                settled = true;
                resolve(res);
            };

            child.stdout.on('data', data => {
                const text = decodeOutput(data);
                outputBuffer += text;
                const lines = outputBuffer.split(/\r?\n/);
                outputBuffer = lines.pop() || '';
                lines.forEach(line => {
                    const f = formatClientOutput(line, session);
                    if (emitUi && f.message) safeSend('tp-log', f.message);
                    if (emitUi && f.speed !== null) safeSend('tp-data', f.speed);
                });
            });
            child.stderr.on('data', data => {
                const msg = core.formatIperfError(decodeOutput(data));
                if (msg) {
                    lastErr = msg;
                    if (emitUi) safeSend('tp-log', msg);
                }
            });
            child.on('error', e => {
                const msg = `❌ 无法启动 ${version}: ${e.message}`;
                if (emitUi) safeSend('tp-log', msg);
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                if (emitUi && !opts.partOfBatch) safeSend('tp-client-status', { running: false, error: msg });
                done({ ok: false, error: msg, avgMbps: 0, peakMbps: 0, jitterMs: null, lossPct: null });
            });
            child.on('close', code => {
                if (outputBuffer.trim()) {
                    const f = formatClientOutput(outputBuffer, session);
                    if (emitUi && f.message) safeSend('tp-log', f.message);
                    if (emitUi && f.speed !== null) safeSend('tp-data', f.speed);
                    outputBuffer = '';
                }
                if (emitUi) safeSend('tp-log', formatClientClose(code, session));
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                const avgMbps = session.count > 0 ? Number((session.sum / session.count).toFixed(2)) : 0;
                const peakMbps = Number(session.max.toFixed(2));
                const ok = code === 0 && !session.manualStop && session.count > 0;
                const summary = {
                    ok,
                    code,
                    manualStop: session.manualStop,
                    protocol: session.protocol,
                    target: session.target,
                    targetBandwidth: config.bandwidth || null,
                    avgMbps,
                    peakMbps,
                    jitterMs: session.jitterMs,
                    lostPackets: session.lostPackets,
                    totalPackets: session.totalPackets,
                    lossPct: session.lossPct,
                    durationSec: Math.max(0, Math.round((Date.now() - session.startTime) / 1000)),
                    error: ok ? null : (lastErr || (session.manualStop ? '已手动停止' : `退出码 ${code}`))
                };
                if (emitUi && !opts.partOfBatch) {
                    safeSend('tp-client-status', { running: false, code, summary });
                }
                done(summary);
            });
        });
    }

    return {
        runClientOnce,
        getDiagnostics: () => getDiag('iperf2'),

        startServer(config) {
            return new Promise((resolve) => {
                stopServer(true);
                const { port, protocol, version = 'iperf2', bindAddress } = config || {};
                const diag = getDiag(version);
                if (!diag.ok || !diag.path) {
                    safeSend('tp-server-status', { running: false });
                    return resolve(`❌ ${diag.error}${diag.hint ? ` — ${diag.hint}` : ''}`);
                }
                let args;
                try { args = core.iperfServerArgs(port, protocol, version, { bindAddress }); }
                catch (e) {
                    safeSend('tp-server-status', { running: false });
                    return resolve(`❌ 错误: ${e.message}`);
                }

                let child;
                try {
                    child = spawn(diag.path, args, { windowsHide: true });
                } catch (e) {
                    safeSend('tp-server-status', { running: false });
                    return resolve(`❌ 无法启动 ${version}: ${e.message}`);
                }

                const session = { role: 'server', startTime: Date.now(), version, manualStop: false };
                state.serverProcess = child;
                state.serverSession = session;

                let settled = false;
                let lastErrMsg = '';
                const finishStart = (ok, message) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(startupTimer);
                    safeSend('tp-server-status', { running: ok });
                    resolve(message);
                };

                const startupTimer = setTimeout(() => {
                    const bindNote = bindAddress ? ` · 绑定 ${bindAddress}` : '';
                    finishStart(true, `✅ ${version === 'iperf3' ? 'iPerf3' : 'iPerf2'} 服务端已启动 · 端口 ${port} · ${protocol.toUpperCase()}${bindNote} · 等待客户端…`);
                }, 180);

                let outputBuffer = '';
                child.stdout.on('data', data => {
                    const text = decodeOutput(data);
                    outputBuffer += text;
                    const lines = outputBuffer.split(/\r?\n/);
                    outputBuffer = lines.pop() || '';
                    lines.forEach(line => {
                        const f = formatServerOutput(line);
                        if (f) safeSend('tp-log', f);
                    });
                });
                child.stderr.on('data', data => {
                    const msg = core.formatIperfError(decodeOutput(data));
                    if (msg) {
                        lastErrMsg = msg;
                        safeSend('tp-log', msg);
                    }
                });
                child.on('error', e => {
                    const errText = `❌ 无法启动 ${version}: ${e.message}`;
                    safeSend('tp-log', errText);
                    if (state.serverProcess === child) {
                        state.serverProcess = null;
                        state.serverSession = null;
                    }
                    finishStart(false, errText);
                });
                child.on('close', code => {
                    if (outputBuffer.trim()) {
                        const f = formatServerOutput(outputBuffer);
                        if (f) safeSend('tp-log', f);
                        outputBuffer = '';
                    }
                    if (!settled) {
                        finishStart(false, lastErrMsg || `❌ 服务端启动失败 (退出码: ${code})`);
                    } else {
                        safeSend('tp-log', formatServerClose(code, session));
                        safeSend('tp-server-status', { running: false });
                    }
                    if (state.serverProcess === child) {
                        state.serverProcess = null;
                        state.serverSession = null;
                    }
                });
            });
        },

        stopServer: () => stopServer(false),

        startClient(config) {
            stopClient(true);
            state.batchCancelled = false;
            runClientOnce(config, { emitUi: true, partOfBatch: false });
        },

        /**
         * P2 速率阶梯测试：按用户给定的带宽列表（如 [10, 50, 100, 200] Mbps）顺序执行 UDP 测速。
         */
        async startRateLadder(config) {
            stopClient(true);
            const rawSteps = Array.isArray(config?.steps)
                ? config.steps
                : String(config?.steps || '10,50,100,200').split(/[,;\s]+/);
            const steps = rawSteps.map(s => core.clampInt(s, 1, 100000, 0)).filter(n => n > 0).slice(0, 10);
            if (!steps.length) {
                safeSend('tp-log', '❌ 请填写至少一个有效的阶梯速率 (Mbps)');
                safeSend('tp-client-status', { running: false });
                return;
            }
            const stepDuration = core.clampInt(config?.stepDuration, 1, 60, 3);
            state.batchCancelled = false;
            state.batchRunning = true;
            safeSend('tp-client-status', { running: true });
            safeSend('tp-log', `🪜 开始 UDP 速率阶梯测试: [${steps.join(' → ')}] Mbps，每档 ${stepDuration}s`);

            const results = [];
            try {
                for (let i = 0; i < steps.length; i++) {
                    if (state.batchCancelled) break;
                    const bw = steps[i];
                    const res = await runClientOnce({
                        ...config,
                        protocol: 'udp',
                        bandwidth: bw,
                        duration: stepDuration,
                        version: 'iperf2'
                    }, {
                        emitUi: true,
                        partOfBatch: true,
                        title: `🪜 阶梯档位 (${i + 1}/${steps.length}): 目标 ${bw} Mbps`
                    });
                    const row = { label: `${bw} Mbps`, targetBandwidth: bw, ...res };
                    results.push(row);
                    safeSend('tp-batch-result', { mode: 'ladder', results });
                    if (i + 1 < steps.length && !state.batchCancelled) {
                        await new Promise(r => setTimeout(r, 400));
                    }
                }
            } finally {
                state.batchRunning = false;
                safeSend('tp-client-status', { running: false, batchMode: 'ladder', results });
            }
        },

        /**
         * P2 TCP / UDP 对比测试：先后测 TCP 极限吞吐与 UDP 指定带宽的抖动/丢包，并输出横向对比。
         */
        async startCompare(config) {
            stopClient(true);
            const duration = core.clampInt(config?.duration, 1, 60, 5);
            const udpBw = core.clampInt(config?.bandwidth, 1, 100000, 100);
            state.batchCancelled = false;
            state.batchRunning = true;
            safeSend('tp-client-status', { running: true });
            safeSend('tp-log', `⚖️ 开始 TCP vs UDP 对比测试 (各 ${duration}s，UDP 目标 ${udpBw} Mbps，请确保对端同时开启 TCP/UDP 服务或同端口服务端)`);

            const results = [];
            try {
                const tcpRes = await runClientOnce({
                    ...config, protocol: 'tcp', duration, version: 'iperf2'
                }, { emitUi: true, partOfBatch: true, title: '⚖️ 对比 1/2: TCP 吞吐量' });
                results.push({ label: 'TCP', ...tcpRes });
                safeSend('tp-batch-result', { mode: 'compare', results });

                if (!state.batchCancelled) {
                    await new Promise(r => setTimeout(r, 500));
                    const udpRes = await runClientOnce({
                        ...config, protocol: 'udp', bandwidth: udpBw, duration, version: 'iperf2'
                    }, { emitUi: true, partOfBatch: true, title: `⚖️ 对比 2/2: UDP (${udpBw} Mbps)` });
                    results.push({ label: `UDP (${udpBw}M)`, ...udpRes });
                    safeSend('tp-batch-result', { mode: 'compare', results });
                }
            } finally {
                state.batchRunning = false;
                safeSend('tp-client-status', { running: false, batchMode: 'compare', results });
            }
        },

        stopClient: () => stopClient(false),
        cleanup() { stopClient(true); stopServer(true); }
    };
}

module.exports = { createThroughputModule };
