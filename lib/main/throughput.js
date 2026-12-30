'use strict';
const { spawn } = require('child_process');
const core = require('../core');

function killChildWithFallback(child) {
    if (!child) return;
    try { child.kill(); } catch (e) {}
    if (process.platform !== 'win32') {
        const t = setTimeout(() => {
            try {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch (e) {}
        }, 250);
        if (typeof t.unref === 'function') t.unref();
    }
}

function meanRounded(arr) {
    if (!Array.isArray(arr) || !arr.length) return null;
    const sum = arr.reduce((a, b) => a + b, 0);
    return Number((sum / arr.length).toFixed(2));
}

function maxRounded(arr) {
    if (!Array.isArray(arr) || !arr.length) return null;
    return Number(Math.max(...arr).toFixed(2));
}

/**
 * 吞吐量测试模块（iPerf 2 高级模式）：
 * - P1-2：所有客户端子进程（无论 emitUi: true / false，含自动化后台任务）全部纳入统一清理集合与全局任务注册表；
 * - 测量口径准确：严格区分每秒周期样本与最终汇总，按 TX（发送）/ RX（接收）/ SUM（并行汇总）分别统计，绝不混合平均；
 * - 统一任务生命周期（running / completed / stopped / cancelled / failed）与 runId 隔离。
 */
function createThroughputModule(ctx) {
    const { safeSend, decodeOutput, getIperfPath, diagnoseIperf, registerTask } = ctx;
    const state = {
        serverProcess: null,
        serverSession: null,
        serverRunId: 0,
        clientProcess: null,
        clientSession: null,
        clientRunId: 0,
        activeClientCancels: new Set(), // 涵盖所有 UI 与后台 emitUi:false 的 iPerf 进程取消钩子
        batchCancelled: false,
        batchRunning: false,
        batchRunId: 0
    };

    function getDiag(version = 'iperf2') {
        if (typeof diagnoseIperf === 'function') return diagnoseIperf(version);
        const p = getIperfPath(version);
        return { ok: Boolean(p), path: p, source: p ? 'bundled' : 'missing', error: p ? null : `${version} 未找到`, hint: '' };
    }

    function stopServer(silent = false) {
        if (state.serverProcess) {
            const endedRunId = state.serverRunId;
            if (state.serverSession) state.serverSession.manualStop = true;
            killChildWithFallback(state.serverProcess);
            state.serverProcess = null;
            state.serverRunId += 1;
            safeSend('tp-server-status', { runId: endedRunId, running: false, status: 'stopped' });
            if (!silent) safeSend('tp-log', '🛑 服务端已手动停止');
        }
    }

    function stopClient(silent = false, options = {}) {
        const includeBackground = Boolean(options.includeBackground);
        const endedRunId = state.clientRunId;
        state.batchCancelled = true;
        state.batchRunId += 1;
        state.clientRunId += 1;

        let stoppedUi = false;
        if (state.clientProcess) {
            stoppedUi = true;
            if (state.clientSession) {
                state.clientSession.manualStop = true;
                state.clientSession.cancelled = true;
            }
            killChildWithFallback(state.clientProcess);
            state.clientProcess = null;
            state.clientSession = null;
        }

        if (includeBackground) {
            for (const cancelFn of Array.from(state.activeClientCancels)) {
                try { cancelFn(); } catch (e) {}
            }
            state.activeClientCancels.clear();
        }

        if (stoppedUi) {
            safeSend('tp-client-status', { runId: endedRunId, running: false, status: 'stopped' });
            if (!silent) safeSend('tp-log', '🛑 测试已手动停止');
        } else if (state.batchRunning) {
            state.batchRunning = false;
            safeSend('tp-client-status', { runId: endedRunId, running: false, status: 'stopped' });
            if (!silent) safeSend('tp-log', '🛑 批量测速已停止');
        }
    }

    function formatServerOutput(line, session) {
        const parsed = core.parseIperfLine(line, { intervalSec: 1 });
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
        if (parsed.isInterval && parsed.speed !== null) {
            safeSend('tp-data', { runId: session ? session.runId : 0, speed: parsed.speed.toFixed(2), direction: 'rx', isInterval: true });
        }
        if (parsed.jitterMs !== null || parsed.lossPct !== null) {
            safeSend('tp-metrics', {
                runId: session ? session.runId : 0,
                direction: 'rx',
                isFinal: parsed.isFinalSummary,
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

    function formatClientOutput(line, session, emitUi = true) {
        const conn = core.parseIperfConnectionLine(line);
        if (conn && session) {
            if (conn.kind === 'listen') {
                session.reverseListenPort = conn.port;
            } else if (conn.kind === 'connected') {
                if (session.reverseListenPort && conn.localPort === session.reverseListenPort) {
                    session.rxStreamIds.add(conn.streamId);
                } else if (conn.peerPort === session.targetPort) {
                    session.txStreamIds.add(conn.streamId);
                }
            }
        }

        const parsed = core.parseIperfLine(line, session ? {
            inServerReport: session.inServerReport,
            seenNonZeroInterval: session.seenNonZeroInterval,
            intervalSec: session.intervalSec,
            txStreamIds: session.txStreamIds,
            rxStreamIds: session.rxStreamIds
        } : {});

        if (parsed.message === null) return { message: null, chartPoint: null };
        const text = parsed.message;

        if (parsed.isServerReportHeader) {
            if (session) session.inServerReport = true;
            return { message: text, chartPoint: null };
        }
        if (session && parsed.intervalStart !== null && parsed.intervalStart > 0) {
            session.seenNonZeroInterval = true;
        }
        if (text.includes('Connecting to host')) {
            const m = text.match(/Connecting to host ([^,]+), port (\d+)/);
            if (m) return { message: `🔗 正在连接 ${m[1]}:${m[2]}…`, chartPoint: null };
        }

        if (parsed.jitterMs !== null || parsed.lossPct !== null) {
            if (session) {
                session.jitterMs = parsed.jitterMs;
                session.lostPackets = parsed.lostPackets;
                session.totalPackets = parsed.totalPackets;
                session.lossPct = parsed.lossPct;
            }
            if (emitUi) {
                safeSend('tp-metrics', {
                    runId: session ? session.runId : 0,
                    direction: parsed.direction || 'rx',
                    isFinal: parsed.isFinalSummary,
                    jitterMs: parsed.jitterMs,
                    lostPackets: parsed.lostPackets,
                    totalPackets: parsed.totalPackets,
                    lossPct: parsed.lossPct
                });
            }
        }

        if (/sender|receiver/.test(text) && /\[\s*\d+\]/.test(text)) {
            const m = text.match(/\[\s*\d+\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.]+\s+\w+Bytes)\s+([\d.]+\s+\w+bits\/sec)\s+(sender|receiver)/);
            if (m) {
                const role = m[5];
                const speedVal = core.bandwidthToMbps(m[4]);
                if (session && speedVal !== null) {
                    if (role === 'sender') session.txFinalMbps = speedVal;
                    else session.rxFinalMbps = speedVal;
                }
                return {
                    message: `\n${'━'.repeat(60)}\n${role === 'sender' ? '📤 发送端 (TX)' : '📥 接收端 (RX)'} 最终汇总 (${m[1]}-${m[2]}s)\n   总传输: ${m[3]}  平均: ${m[4]}\n${'━'.repeat(60)}`,
                    chartPoint: null
                };
            }
        }

        let chartPoint = null;
        if (parsed.speed !== null && session) {
            const dir = parsed.direction !== 'unknown'
                ? parsed.direction
                : (!parsed.isSum && session.bidirMode === 'none' ? 'tx' : 'unknown');

            if (parsed.isFinalSummary) {
                // 最终总汇总行：严禁混入每秒周期样本，单独记录各方向最终汇总速率
                if (parsed.isSum) {
                    session.sumFinalMbps = parsed.speed;
                } else if (dir === 'rx') {
                    session.rxFinalMbps = parsed.speed;
                } else if (dir === 'tx') {
                    session.txFinalMbps = parsed.speed;
                } else {
                    session.finalMbps = parsed.speed;
                }
                if (emitUi) {
                    safeSend('tp-metrics', {
                        runId: session.runId,
                        isFinal: true,
                        direction: parsed.isSum ? 'sum' : dir,
                        finalMbps: parsed.speed,
                        txFinalMbps: session.txFinalMbps,
                        rxFinalMbps: session.rxFinalMbps,
                        sumFinalMbps: session.sumFinalMbps
                    });
                }
            } else if (parsed.isInterval) {
                // 周期样本行：严格按方向与 SUM 拆分累计
                if (parsed.isSum) {
                    session.sumIntervals.push(parsed.speed);
                    if (session.parallel > 1 || session.bidirMode === 'dual') {
                        session.intervals.push(parsed.speed);
                        if (parsed.speed > session.max) session.max = parsed.speed;
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'sum', isInterval: true };
                    }
                } else if (dir === 'rx') {
                    session.rxIntervals.push(parsed.speed);
                    if (parsed.speed > session.rxMax) session.rxMax = parsed.speed;
                    if (session.parallel <= 1 && session.bidirMode === 'tradeoff') {
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'rx', isInterval: true };
                    }
                } else {
                    session.txIntervals.push(parsed.speed);
                    if (parsed.speed > session.txMax) session.txMax = parsed.speed;
                    if (session.parallel <= 1 && session.bidirMode !== 'dual') {
                        session.intervals.push(parsed.speed);
                        if (parsed.speed > session.max) session.max = parsed.speed;
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'tx', isInterval: true };
                    }
                }
                if (emitUi && (session.bidirMode === 'dual' || session.bidirMode === 'tradeoff')) {
                    safeSend('tp-metrics', {
                        runId: session.runId,
                        isFinal: false,
                        txAvgMbps: meanRounded(session.txIntervals),
                        rxAvgMbps: meanRounded(session.rxIntervals)
                    });
                }
            }
        }

        const lossMatch = text.match(/([\d.]+)\s*\/\s*([\d.]+)\s*\(([\d.]+)%\)\s*$/);
        if (lossMatch && /datagrams|Jitter|Lost|ms/i.test(text)) {
            const loss = parseFloat(lossMatch[3]);
            const emoji = loss < 1 ? '✅' : loss < 5 ? '⚠️' : '❌';
            return { message: `${emoji} UDP 服务端接收汇总 (RX): ${text}`, chartPoint: null };
        }
        return { message: text, chartPoint };
    }

    function summarizeSession(session) {
        const txAvg = session.txFinalMbps !== null ? Number(session.txFinalMbps.toFixed(2)) : meanRounded(session.txIntervals);
        const rxAvg = session.rxFinalMbps !== null ? Number(session.rxFinalMbps.toFixed(2)) : meanRounded(session.rxIntervals);
        const sumAvg = session.sumFinalMbps !== null ? Number(session.sumFinalMbps.toFixed(2)) : meanRounded(session.sumIntervals);
        const txPeak = maxRounded(session.txIntervals) ?? txAvg ?? 0;
        const rxPeak = maxRounded(session.rxIntervals) ?? rxAvg ?? 0;

        let primaryAvg = 0;
        let primaryPeak = 0;
        let source = 'none';

        if (session.parallel > 1) {
            primaryAvg = sumAvg ?? txAvg ?? 0;
            primaryPeak = maxRounded(session.sumIntervals) ?? primaryAvg;
            source = session.sumFinalMbps !== null ? 'summary' : (session.sumIntervals.length ? 'intervals' : 'none');
        } else if (session.bidirMode === 'dual') {
            primaryAvg = sumAvg ?? ((txAvg || 0) + (rxAvg || 0));
            primaryPeak = maxRounded(session.sumIntervals) ?? Math.max(txPeak, rxPeak, primaryAvg);
            source = session.sumFinalMbps !== null ? 'summary' : 'intervals';
        } else {
            if (session.txFinalMbps !== null) {
                primaryAvg = Number(session.txFinalMbps.toFixed(2));
                source = 'summary';
            } else if (session.finalMbps !== null) {
                primaryAvg = Number(session.finalMbps.toFixed(2));
                source = 'summary';
            } else if (session.intervals.length > 0) {
                primaryAvg = meanRounded(session.intervals);
                source = 'intervals';
            } else if (txAvg !== null) {
                primaryAvg = txAvg;
                source = 'intervals';
            } else if (rxAvg !== null) {
                primaryAvg = rxAvg;
                source = session.rxFinalMbps !== null ? 'summary' : 'intervals';
            }
            primaryPeak = maxRounded(session.intervals) ?? maxRounded(session.txIntervals) ?? primaryAvg;
        }

        const sampleCount = session.intervals.length || session.sumIntervals.length || session.txIntervals.length || session.rxIntervals.length;
        const hasData = sampleCount > 0 || session.txFinalMbps !== null || session.rxFinalMbps !== null || session.sumFinalMbps !== null || session.finalMbps !== null;

        return {
            hasData,
            source,
            sampleCount,
            avgMbps: Number((primaryAvg || 0).toFixed(2)),
            peakMbps: Number((primaryPeak || 0).toFixed(2)),
            txAvgMbps: txAvg,
            txPeakMbps: txAvg !== null ? txPeak : null,
            rxAvgMbps: rxAvg,
            rxPeakMbps: rxAvg !== null ? rxPeak : null,
            sumAvgMbps: sumAvg,
            intervalSamples: session.intervals.slice()
        };
    }

    function formatClientClose(code, session, metrics) {
        if (!session) return code === 0 ? '✅ 测试完成' : `⚠️ 测试异常退出 (代码: ${code})`;
        const duration = Math.max(0, Math.round((Date.now() - session.startTime) / 1000));
        const lines = ['━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', '📊 测试完成'];
        if (metrics && metrics.hasData) {
            let extra = '';
            if (session.jitterMs !== null) extra += `  抖动: ${session.jitterMs.toFixed(3)} ms`;
            if (session.lossPct !== null) extra += `  丢包: ${session.lossPct.toFixed(2)}%`;
            const sourceTag = metrics.source === 'summary' ? '官方汇总' : '周期均值';
            if (metrics.txAvgMbps !== null && metrics.rxAvgMbps !== null) {
                lines.push(`   总时长: ${duration}s  发送(TX): ${metrics.txAvgMbps.toFixed(2)} Mbps (峰值 ${metrics.txPeakMbps.toFixed(2)})  |  接收(RX): ${metrics.rxAvgMbps.toFixed(2)} Mbps (峰值 ${metrics.rxPeakMbps.toFixed(2)})${extra}`);
                if (metrics.sumAvgMbps !== null) {
                    lines.push(`   双向合计 (${sourceTag}): ${metrics.sumAvgMbps.toFixed(2)} Mbps`);
                }
            } else {
                lines.push(`   总时长: ${duration}s  平均 (${sourceTag}): ${metrics.avgMbps.toFixed(2)} Mbps  周期峰值: ${metrics.peakMbps.toFixed(2)} Mbps${extra}`);
            }
        } else {
            lines.push(`   总时长: ${duration}s  无有效速率数据`);
        }
        const statusStr = session.cancelled
            ? '🛑 已取消'
            : session.manualStop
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
     * P1-2：无论 emitUi 为 true 还是 false，所有子进程全部注册到 activeClientCancels 与全局 taskRegistry。
     */
    function runClientOnce(config, opts = {}) {
        const emitUi = opts.emitUi !== false;
        const title = opts.title || '🚀 开始吞吐量测试';
        const signal = opts.signal || null;
        const runId = opts.runId || (emitUi ? ++state.clientRunId : ++state.clientRunId);

        return new Promise((resolve) => {
            if (signal && signal.aborted) {
                return resolve({
                    ok: false, status: 'cancelled', cancelled: true, manualStop: true,
                    error: '测试已取消', avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null
                });
            }

            const { ip, port, protocol = 'tcp', duration = 5, version = 'iperf2', bidirMode = 'none' } = config || {};
            const diag = getDiag(version);
            if (!diag.ok || !diag.path) {
                const msg = `❌ ${diag.error}${diag.hint ? ` — ${diag.hint}` : ''}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            let args;
            try { args = core.iperfClientArgs({ ...config, protocol, duration, version }); }
            catch (e) {
                const msg = `❌ 错误: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            const session = {
                role: 'client',
                runId,
                protocol: protocol.toUpperCase(),
                version,
                target: `${ip}:${port}`,
                targetPort: core.clampInt(port, 1, 65535, 5201),
                reverseListenPort: null,
                txStreamIds: new Set(),
                rxStreamIds: new Set(),
                inServerReport: false,
                seenNonZeroInterval: false,
                intervalSec: 1,
                duration,
                parallel: core.clampInt(config.parallel, 1, 16, 1),
                bidirMode,
                startTime: Date.now(),
                intervals: [],
                txIntervals: [],
                rxIntervals: [],
                sumIntervals: [],
                finalMbps: null,
                txFinalMbps: null,
                rxFinalMbps: null,
                sumFinalMbps: null,
                max: 0,
                txMax: 0,
                rxMax: 0,
                jitterMs: null,
                lostPackets: null,
                totalPackets: null,
                lossPct: null,
                manualStop: false,
                cancelled: false
            };

            let child;
            try {
                child = spawn(diag.path, args, { windowsHide: true });
            } catch (e) {
                const msg = `❌ 无法启动 ${version}: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            let outputBuffer = '';
            let lastErr = '';
            let settled = false;

            const cancelThisRun = () => {
                session.cancelled = true;
                session.manualStop = true;
                killChildWithFallback(child);
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                done({
                    ok: false,
                    status: 'cancelled',
                    cancelled: true,
                    manualStop: true,
                    code: null,
                    protocol: session.protocol,
                    target: session.target,
                    targetBandwidth: config.bandwidth || null,
                    avgMbps: 0,
                    peakMbps: 0,
                    txAvgMbps: null,
                    rxAvgMbps: null,
                    jitterMs: session.jitterMs,
                    lostPackets: session.lostPackets,
                    totalPackets: session.totalPackets,
                    lossPct: session.lossPct,
                    durationSec: Number(((Date.now() - session.startTime) / 1000).toFixed(2)),
                    error: '测试已取消'
                });
            };

            state.activeClientCancels.add(cancelThisRun);
            const regHandle = typeof registerTask === 'function'
                ? registerTask({
                    module: emitUi ? 'throughput' : 'throughput-bg',
                    label: `${session.protocol} ${session.target}`,
                    cancel: cancelThisRun
                })
                : null;

            const onAbort = () => cancelThisRun();
            if (signal) signal.addEventListener('abort', onAbort, { once: true });

            const done = (res) => {
                if (settled) return;
                settled = true;
                state.activeClientCancels.delete(cancelThisRun);
                if (regHandle) regHandle.done();
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve(res);
            };

            if (emitUi) {
                state.clientProcess = child;
                state.clientSession = session;
                safeSend('tp-client-status', { runId, running: true, status: 'running' });
                safeSend('tp-log', formatClientStart({ ...config, protocol, duration, version }, title));
            }

            child.stdout.on('data', data => {
                if (settled) return;
                const text = decodeOutput(data);
                outputBuffer += text;
                const lines = outputBuffer.split(/\r?\n/);
                outputBuffer = lines.pop() || '';
                lines.forEach(line => {
                    const f = formatClientOutput(line, session, emitUi);
                    if (emitUi && f.message) safeSend('tp-log', f.message);
                    if (emitUi && f.chartPoint) safeSend('tp-data', { runId, ...f.chartPoint });
                });
            });
            child.stderr.on('data', data => {
                if (settled) return;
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
                if (emitUi && !opts.partOfBatch && state.clientRunId === runId) {
                    safeSend('tp-client-status', { runId, running: false, status: 'failed', error: msg });
                }
                done({ ok: false, status: 'failed', error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            });
            child.on('close', code => {
                if (outputBuffer.trim() && !settled) {
                    const f = formatClientOutput(outputBuffer, session, emitUi);
                    if (emitUi && f.message) safeSend('tp-log', f.message);
                    if (emitUi && f.chartPoint) safeSend('tp-data', { runId, ...f.chartPoint });
                    outputBuffer = '';
                }
                const metrics = summarizeSession(session);
                if (emitUi) safeSend('tp-log', formatClientClose(code, session, metrics));
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                const ok = code === 0 && !session.manualStop && !session.cancelled && metrics.hasData;
                const status = session.cancelled
                    ? 'cancelled'
                    : (session.manualStop ? 'stopped' : (ok ? 'completed' : 'failed'));
                const summary = {
                    ok,
                    status,
                    cancelled: session.cancelled,
                    code,
                    manualStop: session.manualStop,
                    protocol: session.protocol,
                    target: session.target,
                    targetBandwidth: config.bandwidth || null,
                    avgMbps: metrics.avgMbps,
                    peakMbps: metrics.peakMbps,
                    txAvgMbps: metrics.txAvgMbps,
                    txPeakMbps: metrics.txPeakMbps,
                    rxAvgMbps: metrics.rxAvgMbps,
                    rxPeakMbps: metrics.rxPeakMbps,
                    sumAvgMbps: metrics.sumAvgMbps,
                    metricSource: metrics.source,
                    sampleCount: metrics.sampleCount,
                    jitterMs: session.jitterMs,
                    lostPackets: session.lostPackets,
                    totalPackets: session.totalPackets,
                    lossPct: session.lossPct,
                    durationSec: Math.max(0, Math.round((Date.now() - session.startTime) / 1000)),
                    error: ok ? null : (lastErr || (session.cancelled ? '测试已取消' : session.manualStop ? '已手动停止' : `退出码 ${code}`))
                };
                if (emitUi && !opts.partOfBatch && state.clientRunId === runId) {
                    safeSend('tp-client-status', { runId, running: false, status, code, summary });
                }
                done(summary);
            });
        });
    }

    return {
        runClientOnce,
        getDiagnostics: () => getDiag('iperf2'),
        // 供测试观察活跃后台任务数
        getActiveClientCount: () => state.activeClientCancels.size,

        startServer(config) {
            return new Promise((resolve) => {
                stopServer(true);
                const { port, protocol, version = 'iperf2', bindAddress } = config || {};
                const diag = getDiag(version);
                if (!diag.ok || !diag.path) {
                    safeSend('tp-server-status', { runId: state.serverRunId, running: false, status: 'failed' });
                    return resolve(`❌ ${diag.error}${diag.hint ? ` — ${diag.hint}` : ''}`);
                }
                let args;
                try { args = core.iperfServerArgs(port, protocol, version, { bindAddress }); }
                catch (e) {
                    safeSend('tp-server-status', { runId: state.serverRunId, running: false, status: 'failed' });
                    return resolve(`❌ 错误: ${e.message}`);
                }

                let child;
                try {
                    child = spawn(diag.path, args, { windowsHide: true });
                } catch (e) {
                    safeSend('tp-server-status', { runId: state.serverRunId, running: false, status: 'failed' });
                    return resolve(`❌ 无法启动 ${version}: ${e.message}`);
                }

                const runId = ++state.serverRunId;
                const session = { role: 'server', runId, startTime: Date.now(), version, manualStop: false };
                state.serverProcess = child;
                state.serverSession = session;

                let settled = false;
                let lastErrMsg = '';
                const finishStart = (ok, message) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(startupTimer);
                    safeSend('tp-server-status', { runId, running: ok, status: ok ? 'running' : 'failed' });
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
                        const f = formatServerOutput(line, session);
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
                        const f = formatServerOutput(outputBuffer, session);
                        if (f) safeSend('tp-log', f);
                        outputBuffer = '';
                    }
                    if (!settled) {
                        finishStart(false, lastErrMsg || `❌ 服务端启动失败 (退出码: ${code})`);
                    } else if (state.serverRunId === runId) {
                        safeSend('tp-log', formatServerClose(code, session));
                        safeSend('tp-server-status', { runId, running: false, status: session.manualStop ? 'stopped' : (code === 0 ? 'completed' : 'failed') });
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
            stopClient(true, { includeBackground: false });
            state.batchCancelled = false;
            runClientOnce(config, { emitUi: true, partOfBatch: false });
        },

        /**
         * P2 速率阶梯测试：按用户给定的带宽列表（如 [10, 50, 100, 200] Mbps）顺序执行 UDP 测速。
         */
        async startRateLadder(config) {
            stopClient(true, { includeBackground: false });
            const rawSteps = Array.isArray(config?.steps)
                ? config.steps
                : String(config?.steps || '10,50,100,200').split(/[,;\s]+/);
            const steps = rawSteps.map(s => core.clampInt(s, 1, 100000, 0)).filter(n => n > 0).slice(0, 10);
            if (!steps.length) {
                safeSend('tp-log', '❌ 请填写至少一个有效的阶梯速率 (Mbps)');
                safeSend('tp-client-status', { runId: state.clientRunId, running: false, status: 'failed' });
                return;
            }
            const stepDuration = core.clampInt(config?.stepDuration, 1, 60, 3);
            const batchRunId = ++state.batchRunId;
            const uiRunId = ++state.clientRunId;
            state.batchCancelled = false;
            state.batchRunning = true;
            safeSend('tp-client-status', { runId: uiRunId, running: true, status: 'running' });
            safeSend('tp-log', `🪜 开始 UDP 速率阶梯测试: [${steps.join(' → ')}] Mbps，每档 ${stepDuration}s`);

            const results = [];
            try {
                for (let i = 0; i < steps.length; i++) {
                    if (state.batchCancelled || state.batchRunId !== batchRunId) break;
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
                        runId: uiRunId,
                        title: `🪜 阶梯档位 (${i + 1}/${steps.length}): 目标 ${bw} Mbps`
                    });
                    if (state.batchRunId !== batchRunId) return;
                    const row = { label: `${bw} Mbps`, targetBandwidth: bw, ...res };
                    results.push(row);
                    safeSend('tp-batch-result', { runId: uiRunId, mode: 'ladder', results });
                    if (i + 1 < steps.length && !state.batchCancelled && state.batchRunId === batchRunId) {
                        await new Promise(r => setTimeout(r, 400));
                    }
                }
            } finally {
                if (state.batchRunId === batchRunId) {
                    state.batchRunning = false;
                    safeSend('tp-client-status', {
                        runId: uiRunId,
                        running: false,
                        status: state.batchCancelled ? 'stopped' : 'completed',
                        batchMode: 'ladder',
                        results
                    });
                }
            }
        },

        /**
         * P2 TCP / UDP 对比测试：先后测 TCP 极限吞吐与 UDP 指定带宽的抖动/丢包，并输出横向对比。
         */
        async startCompare(config) {
            stopClient(true, { includeBackground: false });
            const duration = core.clampInt(config?.duration, 1, 60, 5);
            const udpBw = core.clampInt(config?.bandwidth, 1, 100000, 100);
            const batchRunId = ++state.batchRunId;
            const uiRunId = ++state.clientRunId;
            state.batchCancelled = false;
            state.batchRunning = true;
            safeSend('tp-client-status', { runId: uiRunId, running: true, status: 'running' });
            safeSend('tp-log', `⚖️ 开始 TCP vs UDP 对比测试 (各 ${duration}s，UDP 目标 ${udpBw} Mbps，请确保对端同时开启 TCP/UDP 服务或同端口服务端)`);

            const results = [];
            try {
                const tcpRes = await runClientOnce({
                    ...config, protocol: 'tcp', duration, version: 'iperf2'
                }, { emitUi: true, partOfBatch: true, runId: uiRunId, title: '⚖️ 对比 1/2: TCP 吞吐量' });
                if (state.batchRunId !== batchRunId) return;
                results.push({ label: 'TCP', ...tcpRes });
                safeSend('tp-batch-result', { runId: uiRunId, mode: 'compare', results });

                if (!state.batchCancelled && state.batchRunId === batchRunId) {
                    await new Promise(r => setTimeout(r, 500));
                    if (state.batchCancelled || state.batchRunId !== batchRunId) return;
                    const udpRes = await runClientOnce({
                        ...config, protocol: 'udp', bandwidth: udpBw, duration, version: 'iperf2'
                    }, { emitUi: true, partOfBatch: true, runId: uiRunId, title: `⚖️ 对比 2/2: UDP (${udpBw} Mbps)` });
                    if (state.batchRunId !== batchRunId) return;
                    results.push({ label: `UDP (${udpBw}M)`, ...udpRes });
                    safeSend('tp-batch-result', { runId: uiRunId, mode: 'compare', results });
                }
            } finally {
                if (state.batchRunId === batchRunId) {
                    state.batchRunning = false;
                    safeSend('tp-client-status', {
                        runId: uiRunId,
                        running: false,
                        status: state.batchCancelled ? 'stopped' : 'completed',
                        batchMode: 'compare',
                        results
                    });
                }
            }
        },

        stopClient: () => stopClient(false, { includeBackground: false }),
        cleanup() {
            stopClient(true, { includeBackground: true });
            stopServer(true);
        }
    };
}

module.exports = { createThroughputModule };
