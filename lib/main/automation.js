'use strict';
const core = require('../core');

/**
 * P2 自动化测试方案执行引擎：
 * - 为每次运行建立独立的 runCtx（runId + cancelled + AbortController），彻底隔离并发/快速重启；
 * - 取消动作会立即中止当前进行中的底层步骤（Ping / 端口 / DNS / HTTP / iPerf），绝不延迟污染新任务；
 * - 取消必须返回 CANCELLED（passed=false），仅当计划的所有轮次与步骤 100% 完成且全部通过时才判定 PASS；
 * - 统一接入全局任务注册表，确保「全部停止」能够即刻终止后台自动化任务。
 */
function createAutomationModule(ctx) {
    const { safeSend, pingModule, diagnosticsModule, throughputModule, storage, registerTask } = ctx;
    const state = {
        seq: 0,
        activeRun: null,
        activeRunId: 0
    };

    function isAbortLike(runCtx) {
        return Boolean(runCtx && (runCtx.cancelled || (runCtx.abortController && runCtx.abortController.signal.aborted)));
    }

    function cancelRun(runCtx, reason = '自动化测试已取消', emitUi = true) {
        if (!runCtx || runCtx.cancelled) return false;
        runCtx.cancelled = true;
        runCtx.status = 'cancelled';
        try { runCtx.abortController.abort(); } catch (e) {}
        if (state.activeRun === runCtx) {
            state.activeRun = null;
        }
        if (emitUi && state.activeRunId === runCtx.runId) {
            safeSend('auto:status', {
                runId: runCtx.runId,
                running: false,
                status: 'cancelled',
                message: reason
            });
        }
        return true;
    }

    function stop() {
        if (!state.activeRun) return;
        cancelRun(state.activeRun, '自动化测试已手动取消', true);
    }

    async function runStep(step, runCtx) {
        const type = String(step.type || 'ping').toLowerCase();
        const startTime = Date.now();
        const signal = runCtx.abortController.signal;

        if (isAbortLike(runCtx)) {
            return {
                type,
                name: step.name || type,
                target: String(step.target || step.url || ''),
                passed: false,
                cancelled: true,
                status: 'cancelled',
                durationMs: 0,
                summary: '已取消'
            };
        }

        if (type === 'ping') {
            const target = String(step.target || '').trim();
            if (!core.isValidTarget(target)) {
                return {
                    type: 'ping',
                    name: step.name || `Ping ${target || '未知目标'}`,
                    target,
                    passed: false,
                    status: 'failed',
                    verdict: 'FAIL',
                    durationMs: 0,
                    summary: `目标地址非法: "${target || '(空)'}"`
                };
            }
            const count = core.clampInt(step.count, 1, 20, 4);
            const maxAvgMs = Number(step.maxAvgMs) > 0 ? Number(step.maxAvgMs) : 200;
            const maxLossPct = Number.isFinite(Number(step.maxLossPct)) ? Number(step.maxLossPct) : 0;
            let okCount = 0;
            let sumMs = 0;
            for (let i = 0; i < count; i++) {
                if (isAbortLike(runCtx)) break;
                const r = await pingModule.probeOnce(target, 32, null, 2500, { signal });
                if (isAbortLike(runCtx) || r.status === 'cancelled') break;
                if (r.ok && r.rtt !== null) {
                    okCount += 1;
                    sumMs += r.rtt;
                }
            }
            if (isAbortLike(runCtx)) {
                return {
                    type: 'ping',
                    name: step.name || `Ping ${target}`,
                    target,
                    passed: false,
                    cancelled: true,
                    status: 'cancelled',
                    verdict: 'CANCELLED',
                    durationMs: Date.now() - startTime,
                    summary: '步骤已取消'
                };
            }
            const lossPct = Number((((count - okCount) / count) * 100).toFixed(1));
            const avgMs = okCount > 0 ? Number((sumMs / okCount).toFixed(1)) : null;
            const passed = okCount > 0 && lossPct <= maxLossPct && (avgMs !== null && avgMs <= maxAvgMs);
            return {
                type: 'ping',
                name: step.name || `Ping ${target}`,
                target,
                passed,
                status: passed ? 'completed' : 'failed',
                verdict: passed ? 'PASS' : 'FAIL',
                durationMs: Date.now() - startTime,
                summary: okCount > 0
                    ? `平均 ${avgMs} ms (≤${maxAvgMs}) · 丢包 ${lossPct}% (≤${maxLossPct}%)`
                    : `全部超时 (丢包 100%)`
            };
        }

        if (type === 'port') {
            const target = String(step.target || '').trim();
            const port = core.clampInt(step.port, 1, 65535, 80);
            const timeoutMs = core.clampInt(step.timeoutMs, 100, 10000, 1500);
            const expectOpen = step.expectOpen !== false;
            // P0-2 修复：先校验目标地址合法性，非法主机名绝不能被当成“端口关闭”而误判通过
            if (!core.isValidTarget(target)) {
                return {
                    type: 'port',
                    name: step.name || `端口 ${target || '未知目标'}:${port}`,
                    target: `${target}:${port}`,
                    passed: false,
                    status: 'failed',
                    verdict: 'FAIL',
                    actualStatus: 'invalid_target',
                    durationMs: 0,
                    summary: `目标地址非法: "${target || '(空)'}" · 期望: ${expectOpen ? '开放' : '关闭'}`
                };
            }
            const res = await diagnosticsModule.probeTcpPortOnce(target, port, timeoutMs, { signal });
            if (isAbortLike(runCtx) || res.status === 'cancelled') {
                return {
                    type: 'port',
                    name: step.name || `端口 ${target}:${port}`,
                    target: `${target}:${port}`,
                    passed: false,
                    cancelled: true,
                    status: 'cancelled',
                    verdict: 'CANCELLED',
                    durationMs: Date.now() - startTime,
                    summary: '步骤已取消'
                };
            }
            // P0-2 修复：期望关闭时仅允许明确的 TCP closed (ECONNREFUSED) 通过；
            // DNS 失败、超时、过滤、不可达均视为不确定 (UNKNOWN)，非法目标视为 FAIL，绝不假通过
            const actualStatus = res.status || 'unknown';
            let passed = false;
            let stepStatus = 'failed';
            let verdict = 'FAIL';
            let reasonNote = '';

            if (expectOpen) {
                passed = actualStatus === 'open';
                stepStatus = passed ? 'completed' : 'failed';
                verdict = passed ? 'PASS' : 'FAIL';
            } else if (actualStatus === 'closed') {
                passed = true;
                stepStatus = 'completed';
                verdict = 'PASS';
            } else if (actualStatus === 'open') {
                passed = false;
                stepStatus = 'failed';
                verdict = 'FAIL';
            } else if (actualStatus === 'invalid_target') {
                passed = false;
                stepStatus = 'failed';
                verdict = 'FAIL';
                reasonNote = '（目标地址非法）';
            } else {
                passed = false;
                stepStatus = 'unknown';
                verdict = 'UNKNOWN';
                reasonNote = '（非 ECONNREFUSED，无法确认端口真实关闭）';
            }

            return {
                type: 'port',
                name: step.name || `端口 ${target}:${port}`,
                target: `${target}:${port}`,
                passed,
                status: stepStatus,
                verdict,
                actualStatus,
                durationMs: Date.now() - startTime,
                summary: `实际: ${actualStatus}${res.latencyMs !== null && res.latencyMs !== undefined ? ` (${res.latencyMs} ms)` : ''}${reasonNote} · 期望: ${expectOpen ? '开放' : '关闭'}`
            };
        }

        if (type === 'dns') {
            const target = String(step.target || '').trim();
            const recordType = step.recordType || 'A';
            const server = step.server || 'system';
            const res = await diagnosticsModule.dnsLookup({ host: target, type: recordType, server, signal });
            if (isAbortLike(runCtx) || (res && res.cancelled)) {
                return {
                    type: 'dns',
                    name: step.name || `DNS ${target}`,
                    target: `${target} (${recordType})`,
                    passed: false,
                    cancelled: true,
                    status: 'cancelled',
                    verdict: 'CANCELLED',
                    durationMs: Date.now() - startTime,
                    summary: '步骤已取消'
                };
            }
            const passed = Boolean(res && res.ok && res.records && res.records.length > 0);
            return {
                type: 'dns',
                name: step.name || `DNS ${target}`,
                target: `${target} (${recordType})`,
                passed,
                status: passed ? 'completed' : 'failed',
                verdict: passed ? 'PASS' : 'FAIL',
                durationMs: Date.now() - startTime,
                summary: passed
                    ? `解析到 ${res.records.length} 条 (${res.records[0].value}) · ${res.durationMs} ms`
                    : `解析失败: ${res?.error || '无记录'}`
            };
        }

        if (type === 'http') {
            const url = String(step.target || step.url || '').trim();
            const expectStatus = core.clampInt(step.expectStatus, 100, 599, 200);
            const maxTotalMs = Number(step.maxTotalMs) > 0 ? Number(step.maxTotalMs) : 3000;
            const res = await diagnosticsModule.httpCheck({
                url,
                method: step.method || 'GET',
                followRedirects: true,
                ignoreCert: Boolean(step.ignoreCert),
                signal
            });
            if (isAbortLike(runCtx) || (res && res.cancelled)) {
                return {
                    type: 'http',
                    name: step.name || `HTTP ${url}`,
                    target: url,
                    passed: false,
                    cancelled: true,
                    status: 'cancelled',
                    verdict: 'CANCELLED',
                    durationMs: Date.now() - startTime,
                    summary: '步骤已取消'
                };
            }
            const passed = Boolean(res && res.ok && res.statusCode === expectStatus && (res.timings?.totalMs || 0) <= maxTotalMs);
            return {
                type: 'http',
                name: step.name || `HTTP ${url}`,
                target: url,
                passed,
                status: passed ? 'completed' : 'failed',
                verdict: passed ? 'PASS' : 'FAIL',
                durationMs: Date.now() - startTime,
                summary: res && res.ok
                    ? `HTTP ${res.statusCode} (期望 ${expectStatus}) · ${res.timings.totalMs} ms (≤${maxTotalMs} ms)`
                    : `请求失败: ${res?.error || '未知错误'}`
            };
        }

        if (type === 'iperf') {
            const target = String(step.target || '').trim();
            const port = core.clampInt(step.port, 1, 65535, 5201);
            const duration = core.clampInt(step.duration, 1, 60, 3);
            const minMbps = Number(step.minMbps) > 0 ? Number(step.minMbps) : 10;
            const protocol = step.protocol === 'udp' ? 'udp' : 'tcp';
            if (!core.isValidTarget(target)) {
                return {
                    type: 'iperf',
                    name: step.name || `iPerf ${target || '未知目标'}:${port}`,
                    target: `${target}:${port} (${protocol.toUpperCase()})`,
                    passed: false,
                    status: 'failed',
                    verdict: 'FAIL',
                    durationMs: 0,
                    summary: `目标地址非法: "${target || '(空)'}"`
                };
            }
            const res = await throughputModule.runClientOnce({
                ip: target,
                port,
                protocol,
                duration,
                bandwidth: step.bandwidth || 100,
                parallel: step.parallel || 1,
                bidirMode: step.bidirMode || 'none',
                listenPort: step.listenPort,
                version: 'iperf2'
            }, { emitUi: false, signal });
            if (isAbortLike(runCtx) || (res && (res.cancelled || res.manualStop))) {
                return {
                    type: 'iperf',
                    name: step.name || `iPerf ${target}:${port}`,
                    target: `${target}:${port} (${protocol.toUpperCase()})`,
                    passed: false,
                    cancelled: true,
                    status: 'cancelled',
                    verdict: 'CANCELLED',
                    durationMs: Date.now() - startTime,
                    summary: '步骤已取消'
                };
            }
            const passed = Boolean(res && res.ok && res.avgMbps >= minMbps);
            return {
                type: 'iperf',
                name: step.name || `iPerf ${target}:${port}`,
                target: `${target}:${port} (${protocol.toUpperCase()})`,
                passed,
                status: passed ? 'completed' : 'failed',
                verdict: passed ? 'PASS' : 'FAIL',
                durationMs: Date.now() - startTime,
                summary: res && res.ok
                    ? `平均 ${res.avgMbps} Mbps (≥${minMbps} Mbps) · 峰值 ${res.peakMbps} Mbps`
                    : `测速失败: ${res?.error || '无有效速率'}`
            };
        }

        return {
            type,
            name: step.name || type,
            target: String(step.target || ''),
            passed: false,
            status: 'failed',
            durationMs: 0,
            summary: `不支持的步骤类型: ${type}`
        };
    }

    async function runSuite(suite) {
        if (state.activeRun) return { ok: false, status: 'failed', error: '当前已有自动化测试正在运行' };
        const steps = Array.isArray(suite?.steps) ? suite.steps : [];
        if (!steps.length) return { ok: false, status: 'failed', error: '测试方案至少需要包含 1 个步骤' };

        const repeat = core.clampInt(suite.repeat, 1, 20, 1);
        const plannedTotal = steps.length * repeat;
        const runId = ++state.seq;
        const runCtx = {
            runId,
            cancelled: false,
            status: 'running',
            abortController: new AbortController()
        };
        state.activeRun = runCtx;
        state.activeRunId = runId;

        const regHandle = typeof registerTask === 'function'
            ? registerTask({
                module: 'automation',
                label: suite.name || '自动化方案',
                cancel: () => cancelRun(runCtx, '已通过全部停止取消自动化测试', true)
            })
            : null;

        const emitIfCurrent = (channel, payload) => {
            if (state.activeRunId === runId) {
                safeSend(channel, { ...payload, runId });
            }
        };

        const allStepResults = [];
        let completed = 0;
        const startedAt = Date.now();

        emitIfCurrent('auto:status', {
            running: true,
            status: 'running',
            percent: 0,
            message: `开始执行「${suite.name || '测试方案'}」（共 ${repeat} 轮 × ${steps.length} 步）`
        });

        try {
            outer:
            for (let round = 1; round <= repeat; round++) {
                if (isAbortLike(runCtx)) break;
                for (let idx = 0; idx < steps.length; idx++) {
                    if (isAbortLike(runCtx)) break outer;
                    const step = steps[idx];
                    emitIfCurrent('auto:status', {
                        running: true,
                        status: 'running',
                        percent: Math.round((completed / plannedTotal) * 100),
                        message: `第 ${round}/${repeat} 轮 · 执行步骤 ${idx + 1}/${steps.length}: ${step.name || step.type}`
                    });

                    const res = await runStep(step, runCtx);
                    res.round = round;
                    res.runId = runId;
                    if (isAbortLike(runCtx) || res.cancelled) {
                        // P0-2：运行中被取消，绝不把被中断的步骤计为通过，也绝不向已启动的新任务发送旧事件
                        res.passed = false;
                        res.cancelled = true;
                        res.status = 'cancelled';
                        allStepResults.push(res);
                        emitIfCurrent('auto:step-result', res);
                        break outer;
                    }
                    allStepResults.push(res);
                    completed += 1;
                    emitIfCurrent('auto:step-result', res);
                }
            }

            const wasCancelled = isAbortLike(runCtx);
            const passedCount = allStepResults.filter(s => s.passed && !s.cancelled).length;
            const executedCount = allStepResults.length;
            // P0-2 严格验收口径：必须满足未取消 + 计划的所有轮次与步骤 100% 完成 + 全部通过，才判定 PASS
            const overallPassed = !wasCancelled && plannedTotal > 0 && completed === plannedTotal && passedCount === plannedTotal;
            const finalStatus = wasCancelled ? 'cancelled' : (overallPassed ? 'completed' : 'failed');
            const verdict = wasCancelled ? 'CANCELLED' : (overallPassed ? 'PASS' : 'FAIL');
            const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));

            const report = {
                runId,
                category: '自动化验收',
                title: wasCancelled
                    ? `${suite.name || '测试方案'} (已取消 ${completed}/${plannedTotal})`
                    : `${suite.name || '测试方案'} (${passedCount}/${plannedTotal} 通过)`,
                timestamp: new Date().toISOString(),
                passed: overallPassed,
                cancelled: wasCancelled,
                status: finalStatus,
                verdict,
                plannedTotal,
                executedTotal: executedCount,
                completedTotal: completed,
                summary: wasCancelled
                    ? `已取消 · 完成 ${completed}/${plannedTotal} 步 · 耗时 ${durationSec}s`
                    : `${passedCount}/${plannedTotal} 项通过 · 耗时 ${durationSec}s`,
                params: {
                    方案名称: suite.name || '未命名',
                    重复轮数: repeat,
                    计划步骤数: plannedTotal
                },
                metrics: {
                    通过项: `${passedCount} / ${plannedTotal}`,
                    完成进度: `${completed} / ${plannedTotal}`,
                    通过率: plannedTotal ? `${((passedCount / plannedTotal) * 100).toFixed(1)}%` : '0%',
                    总耗时: `${durationSec} s`,
                    最终结论: verdict
                },
                steps: allStepResults
            };

            let saved = report;
            if (storage && typeof storage.appendTestHistory === 'function') {
                saved = storage.appendTestHistory(report);
            }

            // 仅当本次运行仍是当前活跃 runId（未被新启动的方案取代）时，才向 UI 发送终态事件
            emitIfCurrent('auto:status', {
                running: false,
                status: finalStatus,
                percent: wasCancelled ? Math.round((completed / plannedTotal) * 100) : 100,
                report: saved,
                message: wasCancelled
                    ? `已取消 · 已完成 ${completed}/${plannedTotal} 步`
                    : `执行完成 · ${passedCount}/${plannedTotal} 通过 (${overallPassed ? '验收通过' : '存在未通过项'})`
            });

            return {
                ok: !wasCancelled,
                cancelled: wasCancelled,
                status: finalStatus,
                runId,
                report: saved
            };
        } finally {
            if (regHandle) regHandle.done();
            if (state.activeRun === runCtx) {
                state.activeRun = null;
            }
        }
    }

    return {
        runSuite,
        stop,
        cleanup: () => {
            if (state.activeRun) cancelRun(state.activeRun, '自动化测试已取消', false);
        }
    };
}

module.exports = { createAutomationModule };
