'use strict';
const path = require('path');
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
        clientRunId: 0, // 仅由前台 UI 测速递增，严禁后台 emitUi:false 任务修改
        bgTaskId: 0,    // 后台自动化/静默测速独立递增 ID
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

    function isBidirectionalMode(bidirMode) {
        return bidirMode === 'dual' || bidirMode === 'tradeoff';
    }

    function upsertStreamEntry(streamMap, streamId, direction) {
        const key = String(streamId || '0');
        let entry = streamMap.get(key);
        if (!entry) {
            entry = { streamId: key, direction, intervals: [], finalMbps: null };
            streamMap.set(key, entry);
        }
        return entry;
    }

    function computeDirectionalStats(session, dir) {
        const isBidir = isBidirectionalMode(session.bidirMode);
        const streamMap = dir === 'rx' ? session.rxStreams : session.txStreams;
        const streams = Array.from(streamMap.values());
        const officialDirSum = dir === 'tx' ? session.sumTxFinalMbps : session.sumRxFinalMbps;
        const canUseUnidirSum = !isBidir && dir === 'tx' && session.rxStreamIds.size === 0 && session.rxStreams.size === 0;

        let avg = null;
        let hasSummary = false;

        // 1. 优先使用对应方向的官方 SUM（含单向多流官方 [SUM] 与 iPerf3 分方向 [SUM]）
        if (officialDirSum !== null) {
            avg = Number(officialDirSum.toFixed(2));
            hasSummary = true;
        } else if (canUseUnidirSum && session.sumFinalMbps !== null) {
            avg = Number(session.sumFinalMbps.toFixed(2));
            hasSummary = true;
        } else if (streams.length > 0) {
            // 2. 按 streamId 分别计算单流速率并求和，绝不用最后一条流覆盖总值
            let total = 0;
            let validCount = 0;
            let allHaveFinal = true;
            for (const s of streams) {
                if (s.finalMbps !== null) {
                    total += s.finalMbps;
                    validCount += 1;
                } else {
                    allHaveFinal = false;
                    const m = meanRounded(s.intervals.map(iv => iv.speed));
                    if (m !== null) {
                        total += m;
                        validCount += 1;
                    }
                }
            }
            if (validCount > 0) {
                avg = Number(total.toFixed(2));
                hasSummary = allHaveFinal;
            } else if (canUseUnidirSum && session.sumIntervals.length > 0) {
                avg = meanRounded(session.sumIntervals.map(iv => iv.speed));
            }
        } else if (canUseUnidirSum && session.sumIntervals.length > 0) {
            avg = meanRounded(session.sumIntervals.map(iv => iv.speed));
        } else if (dir === 'rx' && session.udpServerReportRxMbps !== null) {
            avg = Number(session.udpServerReportRxMbps.toFixed(2));
            hasSummary = true;
        }

        // 峰值计算：单向多流优先用官方 [SUM] 周期峰值，否则按时间桶聚合该方向全部并行流后取峰值
        let peak = null;
        if (canUseUnidirSum && session.sumIntervals.length > 0) {
            peak = maxRounded(session.sumIntervals.map(iv => iv.speed));
        } else if (streams.length > 0) {
            const buckets = new Map();
            for (const s of streams) {
                s.intervals.forEach((iv, idx) => {
                    const key = (iv.start !== null && iv.start !== undefined)
                        ? `t:${Math.round(iv.start * 10)}`
                        : `i:${idx}`;
                    buckets.set(key, (buckets.get(key) || 0) + iv.speed);
                });
            }
            if (buckets.size > 0) {
                peak = maxRounded(Array.from(buckets.values()));
            }
        }
        if (peak === null && avg !== null) peak = avg;

        return { avg, peak, hasSummary, streamCount: streams.length };
    }

    function formatClientOutput(line, session, emitUi = true) {
        const conn = core.parseIperfConnectionLine(line);
        if (conn && session) {
            if (conn.kind === 'listen') {
                session.reverseListenPort = conn.port;
            } else if (conn.kind === 'connected') {
                if (session.reverseListenPort && conn.localPort === session.reverseListenPort) {
                    session.rxStreamIds.add(conn.streamId);
                    upsertStreamEntry(session.rxStreams, conn.streamId, 'rx');
                } else if (conn.peerPort === session.targetPort) {
                    session.txStreamIds.add(conn.streamId);
                    upsertStreamEntry(session.txStreams, conn.streamId, 'tx');
                }
            }
        }

        const parsed = core.parseIperfLine(line, session ? {
            inServerReport: session.inServerReport,
            seenNonZeroStreamIds: session.seenNonZeroStreamIds,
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
        if (session && parsed.streamId && parsed.intervalStart !== null && parsed.intervalStart > 0) {
            session.seenNonZeroStreamIds.add(parsed.streamId);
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

        if (/sender|receiver/.test(text) && /\[\s*(?:SUM|\d+)\s*\]/i.test(text)) {
            const m = text.match(/\[\s*(SUM|\d+)\s*\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.]+\s+\w+Bytes)\s+([\d.]+\s+\w+bits\/sec)\s+(sender|receiver)/i);
            if (m) {
                const rawId = m[1].toUpperCase();
                const role = m[6].toLowerCase();
                const speedVal = core.bandwidthToMbps(m[5]);
                if (session && speedVal !== null) {
                    if (rawId === 'SUM') {
                        if (role === 'sender') session.sumTxFinalMbps = speedVal;
                        else session.sumRxFinalMbps = speedVal;
                    } else if (role === 'sender') {
                        const entry = upsertStreamEntry(session.txStreams, rawId, 'tx');
                        entry.finalMbps = speedVal;
                    } else {
                        const entry = upsertStreamEntry(session.rxStreams, rawId, 'rx');
                        entry.finalMbps = speedVal;
                    }
                }
                return {
                    message: `\n${'━'.repeat(60)}\n${role === 'sender' ? '📤 发送端 (TX)' : '📥 接收端 (RX)'} 最终汇总 (${m[2]}-${m[3]}s)\n   总传输: ${m[4]}  平均: ${m[5]}\n${'━'.repeat(60)}`,
                    chartPoint: null
                };
            }
        }

        let chartPoint = null;
        if (parsed.speed !== null && session) {
            const isBidir = isBidirectionalMode(session.bidirMode);
            const dir = parsed.direction !== 'unknown'
                ? parsed.direction
                : (!parsed.isSum && !isBidir ? 'tx' : 'unknown');

            if (parsed.isFinalSummary) {
                // 最终总汇总行：严禁混入每秒周期样本；按 streamId / 方向分别记录，禁止单流覆盖多流总值
                if (parsed.isSum) {
                    session.sumFinalMbps = parsed.speed;
                    if (dir === 'tx') session.sumTxFinalMbps = parsed.speed;
                    else if (dir === 'rx') session.sumRxFinalMbps = parsed.speed;
                } else if (session.inServerReport) {
                    session.udpServerReportRxMbps = parsed.speed;
                } else if (dir === 'rx') {
                    const entry = upsertStreamEntry(session.rxStreams, parsed.streamId, 'rx');
                    entry.finalMbps = parsed.speed;
                } else if (dir === 'tx') {
                    const entry = upsertStreamEntry(session.txStreams, parsed.streamId, 'tx');
                    entry.finalMbps = parsed.speed;
                } else {
                    session.finalMbps = parsed.speed;
                }
                if (emitUi) {
                    const live = summarizeSession(session);
                    safeSend('tp-metrics', {
                        runId: session.runId,
                        isFinal: true,
                        direction: parsed.isSum ? 'sum' : dir,
                        finalMbps: live.avgMbps,
                        txFinalMbps: live.txAvgMbps,
                        rxFinalMbps: live.rxAvgMbps,
                        sumFinalMbps: live.sumAvgMbps
                    });
                }
            } else if (parsed.isInterval) {
                const sample = { start: parsed.intervalStart, end: parsed.intervalEnd, speed: parsed.speed };
                if (parsed.isSum) {
                    session.sumIntervals.push(sample);
                    if (session.parallel > 1 || session.bidirMode === 'dual') {
                        session.intervals.push(parsed.speed);
                        if (parsed.speed > session.max) session.max = parsed.speed;
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'sum', isInterval: true };
                    }
                } else if (dir === 'rx') {
                    const entry = upsertStreamEntry(session.rxStreams, parsed.streamId, 'rx');
                    entry.intervals.push(sample);
                    if (session.parallel <= 1 && session.bidirMode === 'tradeoff') {
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'rx', isInterval: true };
                    }
                } else if (dir === 'tx') {
                    const entry = upsertStreamEntry(session.txStreams, parsed.streamId, 'tx');
                    entry.intervals.push(sample);
                    if (session.parallel <= 1 && session.bidirMode !== 'dual') {
                        session.intervals.push(parsed.speed);
                        if (parsed.speed > session.max) session.max = parsed.speed;
                        chartPoint = { speed: parsed.speed.toFixed(2), direction: 'tx', isInterval: true };
                    }
                } else {
                    session.intervals.push(parsed.speed);
                    if (parsed.speed > session.max) session.max = parsed.speed;
                    chartPoint = { speed: parsed.speed.toFixed(2), direction: 'unknown', isInterval: true };
                }
                if (emitUi && isBidir) {
                    const live = summarizeSession(session);
                    safeSend('tp-metrics', {
                        runId: session.runId,
                        isFinal: false,
                        txAvgMbps: live.txAvgMbps,
                        rxAvgMbps: live.rxAvgMbps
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
        const isBidir = isBidirectionalMode(session.bidirMode);
        const txStats = computeDirectionalStats(session, 'tx');
        const rxStats = computeDirectionalStats(session, 'rx');
        const txAvg = txStats.avg;
        const rxAvg = rxStats.avg;
        const txPeak = txStats.peak;
        const rxPeak = rxStats.peak;

        const sumIntervalSpeeds = session.sumIntervals.map(iv => iv.speed);
        const sumAvg = session.sumFinalMbps !== null
            ? Number(session.sumFinalMbps.toFixed(2))
            : meanRounded(sumIntervalSpeeds);

        let primaryAvg = 0;
        let primaryPeak = 0;
        let source = 'none';

        if (session.bidirMode === 'dual') {
            if (sumAvg !== null) {
                primaryAvg = sumAvg;
                source = session.sumFinalMbps !== null ? 'summary' : 'intervals';
            } else if (txAvg !== null || rxAvg !== null) {
                primaryAvg = Number(((txAvg || 0) + (rxAvg || 0)).toFixed(2));
                source = (txStats.hasSummary && rxStats.hasSummary) ? 'summary' : 'intervals';
            }
            primaryPeak = maxRounded(sumIntervalSpeeds) ?? Math.max(txPeak || 0, rxPeak || 0, primaryAvg);
        } else if (session.bidirMode === 'tradeoff') {
            if (txAvg !== null && rxAvg !== null) {
                primaryAvg = Number(((txAvg + rxAvg) / 2).toFixed(2));
                source = (txStats.hasSummary && rxStats.hasSummary) ? 'summary' : 'intervals';
            } else if (txAvg !== null || rxAvg !== null) {
                primaryAvg = txAvg ?? rxAvg;
                source = (txStats.hasSummary || rxStats.hasSummary) ? 'summary' : 'intervals';
            }
            primaryPeak = Math.max(txPeak || 0, rxPeak || 0, primaryAvg);
        } else if (session.parallel > 1) {
            primaryAvg = sumAvg ?? txAvg ?? 0;
            primaryPeak = maxRounded(sumIntervalSpeeds) ?? txPeak ?? primaryAvg;
            source = session.sumFinalMbps !== null ? 'summary' : (txStats.hasSummary ? 'summary' : (primaryAvg > 0 ? 'intervals' : 'none'));
        } else {
            if (txAvg !== null) {
                primaryAvg = txAvg;
                source = txStats.hasSummary ? 'summary' : 'intervals';
            } else if (session.finalMbps !== null) {
                primaryAvg = Number(session.finalMbps.toFixed(2));
                source = 'summary';
            } else if (rxAvg !== null) {
                primaryAvg = rxAvg;
                source = rxStats.hasSummary ? 'summary' : 'intervals';
            } else if (session.intervals.length > 0) {
                primaryAvg = meanRounded(session.intervals);
                source = 'intervals';
            }
            primaryPeak = txPeak ?? rxPeak ?? maxRounded(session.intervals) ?? primaryAvg;
        }

        const missingDirections = [];
        if (isBidir) {
            if (txAvg === null) missingDirections.push('TX');
            if (rxAvg === null) missingDirections.push('RX');
        }

        const txSampleCount = Array.from(session.txStreams.values()).reduce((acc, s) => acc + s.intervals.length, 0);
        const rxSampleCount = Array.from(session.rxStreams.values()).reduce((acc, s) => acc + s.intervals.length, 0);
        const sampleCount = session.intervals.length || sumIntervalSpeeds.length || txSampleCount || rxSampleCount;
        const hasData = sampleCount > 0 || txAvg !== null || rxAvg !== null || sumAvg !== null || session.finalMbps !== null;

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
            txStreamCount: txStats.streamCount,
            rxStreamCount: rxStats.streamCount,
            missingDirections,
            intervalSamples: session.intervals.slice()
        };
    }

    function formatClientClose(code, session, metrics, ok, errorMsg) {
        if (!session) return code === 0 ? '✅ 测试完成' : `⚠️ 测试异常退出 (代码: ${code})`;
        const duration = Math.max(0, Math.round((Date.now() - session.startTime) / 1000));
        const lines = ['━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', ok ? '📊 测试完成' : '📊 测试结束'];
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
                : (ok ? '✅ 正常完成' : `❌ 失败${errorMsg ? ` (${errorMsg})` : ` (代码: ${code})`}`);
        lines.push(`   状态: ${statusStr}  结束: ${new Date().toLocaleTimeString()}`);
        lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        return lines.join('\n');
    }

    function formatServerClose(code, session) {
        const duration = session ? Math.max(0, Math.round((Date.now() - session.startTime) / 1000)) : 0;
        const statusStr = session && session.manualStop
            ? '🛑 已手动停止'
            : (code === 0 ? '✅ 正常关闭' : `⚠️ 异常退出 (${core.formatNativeExitCode(code) || `代码: ${code}`})`);
        return [
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            '🛑 服务端已停止',
            `   运行时长: ${duration}s  状态: ${statusStr}  结束: ${new Date().toLocaleTimeString()}`
        ].join('\n');
    }

    /**
     * 运行单次 iPerf 客户端并返回结构化统计（供单次测试、速率阶梯、对比模式与自动化测试共用）。
     * - P1-1：前台 UI runId 与后台任务 taskId 彻底隔离，后台测速绝不修改 state.clientRunId；
     * - P1-2：无论 emitUi 为 true 还是 false，所有子进程全部注册到 activeClientCancels 与全局 taskRegistry；
     * - P0-1：双向模式 (-d / -r) 必须同时具备有效 TX 与 RX 数据且无反向监听失败，否则判为 FAIL。
     */
    function runClientOnce(config, opts = {}) {
        const emitUi = opts.emitUi !== false;
        const title = opts.title || '🚀 开始吞吐量测试';
        const signal = opts.signal || null;
        const uiRunId = emitUi ? (opts.runId || ++state.clientRunId) : null;
        const taskId = emitUi ? `ui-${uiRunId}` : `bg-${++state.bgTaskId}`;

        return new Promise((resolve) => {
            if (signal && signal.aborted) {
                return resolve({
                    ok: false, status: 'cancelled', cancelled: true, manualStop: true, taskId,
                    error: '测试已取消', avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null
                });
            }

            const { ip, port, protocol = 'tcp', duration = 5, version = 'iperf2', bidirMode = 'none' } = config || {};
            const diag = getDiag(version);
            if (!diag.ok || !diag.path) {
                const msg = `❌ ${diag.error}${diag.hint ? ` — ${diag.hint}` : ''}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', taskId, error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            let args;
            try { args = core.iperfClientArgs({ ...config, protocol, duration, version }); }
            catch (e) {
                const msg = `❌ 错误: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', taskId, error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            const session = {
                role: 'client',
                runId: uiRunId || 0,
                taskId,
                protocol: protocol.toUpperCase(),
                version,
                target: `${ip}:${port}`,
                targetPort: core.clampInt(port, 1, 65535, 5201),
                reverseListenPort: null,
                txStreamIds: new Set(),
                rxStreamIds: new Set(),
                txStreams: new Map(),
                rxStreams: new Map(),
                seenNonZeroStreamIds: new Set(),
                inServerReport: false,
                intervalSec: 1,
                duration,
                parallel: core.clampInt(config.parallel, 1, 16, 1),
                bidirMode,
                startTime: Date.now(),
                intervals: [],
                sumIntervals: [],
                finalMbps: null,
                sumFinalMbps: null,
                sumTxFinalMbps: null,
                sumRxFinalMbps: null,
                udpServerReportRxMbps: null,
                stderrFatal: null,
                max: 0,
                jitterMs: null,
                lostPackets: null,
                totalPackets: null,
                lossPct: null,
                manualStop: false,
                cancelled: false
            };

            let child;
            try {
                child = spawn(diag.path, args, { windowsHide: true, cwd: path.dirname(diag.path) });
            } catch (e) {
                const msg = `❌ 无法启动 ${version}: ${e.message}`;
                if (emitUi) {
                    safeSend('tp-log', msg);
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status: 'failed', error: msg });
                }
                return resolve({ ok: false, status: 'failed', taskId, error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            }

            let outputBuffer = '';
            let lastErr = '';
            let settled = false;

            const cancelThisRun = () => {
                session.cancelled = true;
                session.manualStop = true;
                killChildWithFallback(child);
                if (emitUi && state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                if (emitUi && !opts.partOfBatch && state.clientRunId === uiRunId) {
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status: 'cancelled' });
                }
                done({
                    ok: false,
                    status: 'cancelled',
                    cancelled: true,
                    manualStop: true,
                    taskId,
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
                safeSend('tp-client-status', { runId: uiRunId, running: true, status: 'running' });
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
                    if (emitUi && f.chartPoint) safeSend('tp-data', { runId: uiRunId, ...f.chartPoint });
                });
            });
            let stderrBuffer = '';
            const handleClientStderrLine = (rawLine) => {
                const msg = core.formatIperfError(rawLine);
                if (msg) {
                    lastErr = msg;
                    if (/listener bind failed|bind failed|address already in use|unable to start listener|connect failed|connection refused|expected reverse connect did not occur|cannot assign requested address|failed:/i.test(rawLine)) {
                        session.stderrFatal = msg;
                    }
                    if (emitUi) safeSend('tp-log', msg);
                }
            };
            child.stderr.on('data', data => {
                if (settled) return;
                stderrBuffer += decodeOutput(data);
                const lines = stderrBuffer.split(/\r?\n/);
                stderrBuffer = lines.pop() || '';
                lines.forEach(line => {
                    if (line.trim()) handleClientStderrLine(line);
                });
            });
            child.on('error', e => {
                const msg = `❌ 无法启动 ${version}: ${e.message}`;
                if (emitUi) safeSend('tp-log', msg);
                if (emitUi && state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                if (emitUi && !opts.partOfBatch && state.clientRunId === uiRunId) {
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status: 'failed', error: msg });
                }
                done({ ok: false, status: 'failed', taskId, error: msg, avgMbps: 0, peakMbps: 0, txAvgMbps: null, rxAvgMbps: null, jitterMs: null, lossPct: null });
            });
            child.on('close', code => {
                if (outputBuffer.trim() && !settled) {
                    const f = formatClientOutput(outputBuffer, session, emitUi);
                    if (emitUi && f.message) safeSend('tp-log', f.message);
                    if (emitUi && f.chartPoint) safeSend('tp-data', { runId: uiRunId, ...f.chartPoint });
                    outputBuffer = '';
                }
                if (stderrBuffer.trim() && !settled) {
                    handleClientStderrLine(stderrBuffer);
                    stderrBuffer = '';
                }
                const metrics = summarizeSession(session);
                if (emitUi && state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                const isBidir = isBidirectionalMode(session.bidirMode);
                const bidirIncomplete = isBidir && (
                    metrics.txAvgMbps === null ||
                    metrics.rxAvgMbps === null ||
                    Boolean(session.stderrFatal)
                );
                const ok = code === 0 && !session.manualStop && !session.cancelled && metrics.hasData && !bidirIncomplete;
                const status = session.cancelled
                    ? 'cancelled'
                    : (session.manualStop ? 'stopped' : (ok ? 'completed' : 'failed'));

                let errorMsg = null;
                if (!ok) {
                    if (session.cancelled) errorMsg = '测试已取消';
                    else if (session.manualStop) errorMsg = '已手动停止';
                    else if (bidirIncomplete) {
                        const missingLabel = metrics.missingDirections.length
                            ? `缺少 ${metrics.missingDirections.join('/')} 方向数据`
                            : '反向连接异常';
                        errorMsg = `双向测试失败（${missingLabel}）${lastErr ? `：${lastErr}` : ''}`;
                    } else {
                        const exitDesc = core.formatNativeExitCode(code);
                        errorMsg = lastErr || (exitDesc && code !== 0 ? exitDesc : (metrics.hasData ? `退出码 ${code}` : '未采集到有效速率数据'));
                    }
                }

                if (emitUi) safeSend('tp-log', formatClientClose(code, session, metrics, ok, errorMsg));

                const summary = {
                    ok,
                    status,
                    cancelled: session.cancelled,
                    taskId,
                    code,
                    manualStop: session.manualStop,
                    protocol: session.protocol,
                    bidirMode: session.bidirMode,
                    target: session.target,
                    targetBandwidth: config.bandwidth || null,
                    avgMbps: metrics.avgMbps,
                    peakMbps: metrics.peakMbps,
                    txAvgMbps: metrics.txAvgMbps,
                    txPeakMbps: metrics.txPeakMbps,
                    rxAvgMbps: metrics.rxAvgMbps,
                    rxPeakMbps: metrics.rxPeakMbps,
                    sumAvgMbps: metrics.sumAvgMbps,
                    txStreamCount: metrics.txStreamCount,
                    rxStreamCount: metrics.rxStreamCount,
                    missingDirections: metrics.missingDirections,
                    metricSource: metrics.source,
                    sampleCount: metrics.sampleCount,
                    jitterMs: session.jitterMs,
                    lostPackets: session.lostPackets,
                    totalPackets: session.totalPackets,
                    lossPct: session.lossPct,
                    durationSec: Math.max(0, Math.round((Date.now() - session.startTime) / 1000)),
                    error: errorMsg
                };
                if (emitUi && !opts.partOfBatch && state.clientRunId === uiRunId) {
                    safeSend('tp-client-status', { runId: uiRunId, running: false, status, code, summary });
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
                    child = spawn(diag.path, args, { windowsHide: true, cwd: path.dirname(diag.path) });
                } catch (e) {
                    safeSend('tp-server-status', { runId: state.serverRunId, running: false, status: 'failed' });
                    return resolve(`❌ 无法启动 ${version}: ${e.message}`);
                }

                const runId = ++state.serverRunId;
                const session = { role: 'server', runId, startTime: Date.now(), version, manualStop: false };
                state.serverProcess = child;
                state.serverSession = session;

                const bindNote = bindAddress ? ` · 绑定 ${bindAddress}` : '';
                const serverReadyMsg = `✅ ${version === 'iperf3' ? 'iPerf3' : 'iPerf2'} 服务端已启动 · 端口 ${port} · ${String(protocol || 'tcp').toUpperCase()}${bindNote} · 等待客户端…`;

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
                    if (!settled && !lastErrMsg && !stderrBuffer.trim() && child.exitCode === null && child.signalCode === null) {
                        finishStart(true, serverReadyMsg);
                    }
                }, 450);

                let outputBuffer = '';
                let stderrBuffer = '';
                const handleServerStderrLine = (rawLine) => {
                    const msg = core.formatIperfError(rawLine);
                    if (!msg) return;
                    lastErrMsg = msg;
                    safeSend('tp-log', msg);
                    if (!settled && /listener bind failed|bind failed|address already in use|permission denied|cannot assign requested address|unable to start listener|socket\(\) failed|failed:/i.test(rawLine)) {
                        session.startupFailed = true;
                        killChildWithFallback(child);
                        if (state.serverProcess === child) {
                            state.serverProcess = null;
                            state.serverSession = null;
                        }
                        const failText = msg.startsWith('❌') ? msg : `❌ 服务端启动失败: ${msg.replace(/^⚠️\s*/, '')}`;
                        finishStart(false, failText);
                    }
                };
                child.stdout.on('data', data => {
                    const text = decodeOutput(data);
                    outputBuffer += text;
                    const lines = outputBuffer.split(/\r?\n/);
                    outputBuffer = lines.pop() || '';
                    lines.forEach(line => {
                        const f = formatServerOutput(line, session);
                        if (f) safeSend('tp-log', f);
                        if (!settled && !session.startupFailed && /Server listening/i.test(line)) {
                            finishStart(true, serverReadyMsg);
                        }
                    });
                });
                child.stderr.on('data', data => {
                    stderrBuffer += decodeOutput(data);
                    const lines = stderrBuffer.split(/\r?\n/);
                    stderrBuffer = lines.pop() || '';
                    lines.forEach(line => {
                        if (line.trim()) handleServerStderrLine(line);
                    });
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
                    if (stderrBuffer.trim()) {
                        handleServerStderrLine(stderrBuffer);
                        stderrBuffer = '';
                    }
                    if (!settled) {
                        const exitDesc = core.formatNativeExitCode(code) || `退出码: ${code}`;
                        const errText = lastErrMsg
                            ? (lastErrMsg.startsWith('❌') ? lastErrMsg : `❌ 服务端启动失败: ${lastErrMsg.replace(/^⚠️\s*/, '')}`)
                            : `❌ 服务端启动失败 (${exitDesc})`;
                        if (!lastErrMsg) safeSend('tp-log', errText);
                        finishStart(false, errText);
                    } else if (!session.startupFailed && state.serverRunId === runId) {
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
