'use strict';
const core = require('../core');

/**
 * P2 自动化测试方案执行引擎：
 * 顺序执行多步骤组合方案（Ping / TCP 端口 / DNS / HTTP / iPerf 吞吐量），
 * 支持重复次数、每步验收阈值校验，并将最终报告持久化到本地历史库。
 */
function createAutomationModule(ctx) {
    const { safeSend, pingModule, diagnosticsModule, throughputModule, storage } = ctx;
    const state = { running: false, cancelled: false, runId: 0 };

    function stop() {
        if (!state.running) return;
        state.cancelled = true;
        state.runId += 1;
        state.running = false;
        safeSend('auto:status', { running: false, status: 'stopped', message: '自动化测试已手动停止' });
    }

    async function runStep(step) {
        const type = String(step.type || 'ping').toLowerCase();
        const startTime = Date.now();

        if (type === 'ping') {
            const target = String(step.target || '').trim();
            const count = core.clampInt(step.count, 1, 20, 4);
            const maxAvgMs = Number(step.maxAvgMs) > 0 ? Number(step.maxAvgMs) : 200;
            const maxLossPct = Number.isFinite(Number(step.maxLossPct)) ? Number(step.maxLossPct) : 0;
            let okCount = 0;
            let sumMs = 0;
            for (let i = 0; i < count; i++) {
                if (state.cancelled) break;
                const r = await pingModule.probeOnce(target, 32, null, 2500);
                if (r.ok && r.rtt !== null) {
                    okCount += 1;
                    sumMs += r.rtt;
                }
            }
            const lossPct = Number((((count - okCount) / count) * 100).toFixed(1));
            const avgMs = okCount > 0 ? Number((sumMs / okCount).toFixed(1)) : null;
            const passed = okCount > 0 && lossPct <= maxLossPct && (avgMs !== null && avgMs <= maxAvgMs);
            return {
                type: 'ping',
                name: step.name || `Ping ${target}`,
                target,
                passed,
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
            const res = await diagnosticsModule.probeTcpPortOnce(target, port, timeoutMs);
            const isOpen = res.status === 'open';
            const passed = expectOpen ? isOpen : !isOpen;
            return {
                type: 'port',
                name: step.name || `端口 ${target}:${port}`,
                target: `${target}:${port}`,
                passed,
                durationMs: Date.now() - startTime,
                summary: `实际: ${res.status}${res.latencyMs !== null ? ` (${res.latencyMs} ms)` : ''} · 期望: ${expectOpen ? '开放' : '关闭'}`
            };
        }

        if (type === 'dns') {
            const target = String(step.target || '').trim();
            const recordType = step.recordType || 'A';
            const server = step.server || 'system';
            const res = await diagnosticsModule.dnsLookup({ host: target, type: recordType, server });
            const passed = Boolean(res && res.ok && res.records && res.records.length > 0);
            return {
                type: 'dns',
                name: step.name || `DNS ${target}`,
                target: `${target} (${recordType})`,
                passed,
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
                ignoreCert: Boolean(step.ignoreCert)
            });
            const passed = Boolean(res && res.ok && res.statusCode === expectStatus && (res.timings?.totalMs || 0) <= maxTotalMs);
            return {
                type: 'http',
                name: step.name || `HTTP ${url}`,
                target: url,
                passed,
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
            const res = await throughputModule.runClientOnce({
                ip: target,
                port,
                protocol,
                duration,
                bandwidth: step.bandwidth || 100,
                parallel: step.parallel || 1,
                version: 'iperf2'
            }, { emitUi: false });
            const passed = Boolean(res && res.ok && res.avgMbps >= minMbps);
            return {
                type: 'iperf',
                name: step.name || `iPerf ${target}:${port}`,
                target: `${target}:${port} (${protocol.toUpperCase()})`,
                passed,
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
            durationMs: 0,
            summary: `不支持的步骤类型: ${type}`
        };
    }

    async function runSuite(suite) {
        if (state.running) return { ok: false, error: '当前已有自动化测试正在运行' };
        const steps = Array.isArray(suite?.steps) ? suite.steps : [];
        if (!steps.length) return { ok: false, error: '测试方案至少需要包含 1 个步骤' };

        const repeat = core.clampInt(suite.repeat, 1, 20, 1);
        const totalTasks = steps.length * repeat;
        const runId = ++state.runId;
        state.running = true;
        state.cancelled = false;

        const allStepResults = [];
        let completed = 0;
        const startedAt = Date.now();

        safeSend('auto:status', {
            running: true,
            status: 'running',
            percent: 0,
            message: `开始执行「${suite.name || '测试方案'}」（共 ${repeat} 轮 × ${steps.length} 步）`
        });

        try {
            for (let round = 1; round <= repeat; round++) {
                if (state.cancelled || state.runId !== runId) break;
                for (let idx = 0; idx < steps.length; idx++) {
                    if (state.cancelled || state.runId !== runId) break;
                    const step = steps[idx];
                    safeSend('auto:status', {
                        running: true,
                        status: 'running',
                        percent: Math.round((completed / totalTasks) * 100),
                        message: `第 ${round}/${repeat} 轮 · 执行步骤 ${idx + 1}/${steps.length}: ${step.name || step.type}`
                    });

                    const res = await runStep(step);
                    res.round = round;
                    allStepResults.push(res);
                    completed += 1;
                    safeSend('auto:step-result', res);
                }
            }

            const passedCount = allStepResults.filter(s => s.passed).length;
            const totalCount = allStepResults.length;
            const overallPassed = !state.cancelled && totalCount > 0 && passedCount === totalCount;
            const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));

            const report = {
                category: '自动化验收',
                title: `${suite.name || '测试方案'} (${passedCount}/${totalCount} 通过)`,
                timestamp: new Date().toISOString(),
                passed: overallPassed,
                summary: `${passedCount}/${totalCount} 项通过 · 耗时 ${durationSec}s${state.cancelled ? ' (已中止)' : ''}`,
                params: {
                    方案名称: suite.name || '未命名',
                    重复轮数: repeat,
                    总步骤数: totalCount
                },
                metrics: {
                    通过项: `${passedCount} / ${totalCount}`,
                    通过率: totalCount ? `${((passedCount / totalCount) * 100).toFixed(1)}%` : '0%',
                    总耗时: `${durationSec} s`,
                    最终结论: overallPassed ? 'PASS' : 'FAIL'
                },
                steps: allStepResults
            };

            let saved = report;
            if (storage && typeof storage.appendTestHistory === 'function') {
                saved = storage.appendTestHistory(report);
            }

            safeSend('auto:status', {
                running: false,
                status: state.cancelled ? 'stopped' : 'completed',
                percent: 100,
                report: saved,
                message: state.cancelled
                    ? `已中止 · 已完成 ${completed}/${totalTasks} 步`
                    : `执行完成 · ${passedCount}/${totalCount} 通过 (${overallPassed ? '验收通过' : '存在未通过项'})`
            });
            return { ok: true, report: saved };
        } finally {
            if (state.runId === runId) state.running = false;
        }
    }

    return {
        runSuite,
        stop,
        cleanup: stop
    };
}

module.exports = { createAutomationModule };
