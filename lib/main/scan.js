'use strict';
const { spawn } = require('child_process');
const dns = require('dns');
const core = require('../core');

function reverseLookupFast(ip, timeoutMs = 350) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(val);
        };
        const timer = setTimeout(() => finish(''), timeoutMs);
        dns.promises.reverse(ip)
            .then(names => finish(names && names[0] ? names[0] : ''))
            .catch(() => finish(''));
    });
}

function runCommandCapture(cmd, args, decodeOutput, timeoutMs = 4000, childrenSet = null) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
        } catch (e) {
            return resolve({ ok: false, output: '', error: e.message });
        }
        if (childrenSet) childrenSet.add(child);
        const chunks = [];
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (childrenSet) childrenSet.delete(child);
            resolve(res);
        };
        const timer = setTimeout(() => {
            try { child.kill(); } catch (e) {}
            finish({ ok: false, output: decodeOutput(Buffer.concat(chunks)), error: 'timeout' });
        }, timeoutMs);

        child.stdout.on('data', d => chunks.push(d));
        child.on('error', e => finish({ ok: false, output: '', error: e.message }));
        child.on('close', code => finish({ ok: code === 0, output: decodeOutput(Buffer.concat(chunks)), error: null }));
    });
}

function createArpModule(ctx) {
    const { decodeOutput } = ctx;

    async function getTable() {
        const arpRes = await runCommandCapture('arp', ['-a'], decodeOutput, 4000);
        if (arpRes.ok && arpRes.output.trim()) return arpRes.output;
        if (process.platform === 'linux') {
            const neighRes = await runCommandCapture('ip', ['neigh', 'show'], decodeOutput, 4000);
            if (neighRes.ok && neighRes.output.trim()) return neighRes.output;
        }
        return arpRes.error ? `Error: ${arpRes.error}` : arpRes.output;
    }

    async function getEntries() {
        const raw = await getTable();
        return core.parseArpOutput(raw);
    }

    return { getTable, getEntries };
}

function createScanModule(ctx) {
    const { safeSend, decodeOutput, runWithConcurrency, registerTask } = ctx;
    const state = { inProgress: false, children: new Set(), runId: 0 };

    function stop(silent = false) {
        const wasRunning = state.inProgress;
        const endedRunId = state.runId;
        state.inProgress = false;
        state.runId += 1;
        state.children.forEach(c => {
            try { c.kill(); } catch (e) {}
        });
        state.children.clear();
        if (wasRunning && !silent) {
            safeSend('scan-status', { runId: endedRunId, status: 'stopped', message: '扫描已停止', percent: 0 });
        }
    }

    const arpSnapshot = { map: new Map(), updatedAt: 0, inflight: null };

    async function refreshArpSnapshot(force = false) {
        const now = Date.now();
        if (!force && arpSnapshot.updatedAt > 0 && (now - arpSnapshot.updatedAt) < 400) {
            return arpSnapshot.map;
        }
        if (arpSnapshot.inflight) return arpSnapshot.inflight;
        arpSnapshot.inflight = (async () => {
            try {
                let raw = '';
                if (process.platform === 'linux') {
                    const neigh = await runCommandCapture('ip', ['neigh', 'show'], decodeOutput, 1800, state.children);
                    if (neigh.output && neigh.output.trim()) raw = neigh.output;
                }
                if (!raw) {
                    const arp = await runCommandCapture('arp', ['-a'], decodeOutput, 1800, state.children);
                    if (arp.output && arp.output.trim()) raw = arp.output;
                }
                const nextMap = new Map();
                for (const entry of core.parseArpOutput(raw)) {
                    if (entry.ip && entry.mac) nextMap.set(entry.ip, entry.mac);
                }
                arpSnapshot.map = nextMap;
                arpSnapshot.updatedAt = Date.now();
                return nextMap;
            } finally {
                arpSnapshot.inflight = null;
            }
        })();
        return arpSnapshot.inflight;
    }

    async function resolveMac(targetIp) {
        const extractMac = (text) => {
            const m = text.match(/([0-9A-Fa-f]{1,2}[:-]){5}([0-9A-Fa-f]{1,2})/);
            if (!m) return null;
            return m[0].split(/[:-]/).map(s => s.padStart(2, '0')).join(':').toUpperCase();
        };

        // 优先命中短 TTL 批量 ARP 快照，把 N 次子进程缩减为 1 次
        const snap = await refreshArpSnapshot(false);
        if (snap.has(targetIp)) return snap.get(targetIp);

        if (process.platform === 'linux') {
            const neigh = await runCommandCapture('ip', ['neigh', 'show', targetIp], decodeOutput, 1200, state.children);
            const mac = neigh.output ? extractMac(neigh.output) : null;
            if (mac) {
                arpSnapshot.map.set(targetIp, mac);
                return mac;
            }
        }
        const arp = await runCommandCapture('arp', ['-a', targetIp], decodeOutput, 1200, state.children);
        const mac = arp.output ? extractMac(arp.output) : null;
        if (mac) arpSnapshot.map.set(targetIp, mac);
        return mac || 'Unknown';
    }

    return {
        async start(config) {
            if (state.inProgress) return;
            const { ip, timeout, netmask } = config || {};
            if (!core.isValidIPv4(ip)) {
                safeSend('scan-status', { runId: state.runId, status: 'failed', error: '无效的 IP 地址', message: '扫描出错: 无效的 IP 地址' });
                return;
            }
            state.inProgress = true;
            const currentRunId = ++state.runId;
            const clampedTimeout = core.clampInt(timeout, 50, 10000, 500);

            let rangeInfo;
            try { rangeInfo = core.describeScanRange(ip, netmask); }
            catch (e) {
                safeSend('scan-status', { runId: currentRunId, status: 'failed', error: e.message, message: `扫描出错: ${e.message}` });
                state.inProgress = false;
                return;
            }
            const ips = rangeInfo.ips;
            const totalIps = ips.length;
            let scannedCount = 0;
            let foundCount = 0;
            let lastEmit = 0;

            const regHandle = typeof registerTask === 'function'
                ? registerTask({ module: 'scan', label: rangeInfo.scanCidr, cancel: () => stop(false) })
                : null;

            const emit = (force) => {
                const now = Date.now();
                if (!force && now - lastEmit < 100 && scannedCount !== totalIps) return;
                lastEmit = now;
                const percent = Math.round((scannedCount / totalIps) * 100);
                safeSend('scan-status', {
                    runId: currentRunId,
                    status: 'scanning',
                    message: `扫描 ${rangeInfo.scanCidr} (${rangeInfo.firstIp} – ${rangeInfo.lastIp}) · ${percent}% (${scannedCount}/${totalIps})`,
                    total: totalIps, current: scannedCount, found: foundCount, percent,
                    range: rangeInfo
                });
            };

            const clampNote = rangeInfo.clamped ? `（原始 ${rangeInfo.cidr} 已收敛至当前 /24）` : '';
            safeSend('scan-status', {
                runId: currentRunId,
                status: 'scanning',
                message: `开始扫描 ${rangeInfo.scanCidr} 共 ${totalIps} 个地址 (${rangeInfo.firstIp} – ${rangeInfo.lastIp})${clampNote}`,
                total: totalIps, current: 0, found: 0, percent: 0,
                range: rangeInfo
            });

            const scanTask = async (targetIp) => {
                if (!state.inProgress || state.runId !== currentRunId) return;
                let args;
                try { args = core.scanPingArgs(targetIp, clampedTimeout, process.platform); } catch (e) { return; }

                const res = await runCommandCapture('ping', args, decodeOutput, clampedTimeout + 1000, state.children);
                if (!state.inProgress || state.runId !== currentRunId) return;

                scannedCount++;
                emit(false);

                if (/ttl=/i.test(res.output)) {
                    foundCount++;
                    const { rtt, subMs } = core.parsePingRtt(res.output);
                    const timeLabel = rtt !== null
                        ? `${subMs ? '<' : ''}${rtt < 1 ? rtt.toFixed(2) : rtt.toFixed(1)} ms`
                        : `<${clampedTimeout} ms`;
                    const [mac, hostname] = await Promise.all([
                        resolveMac(targetIp),
                        reverseLookupFast(targetIp, 350)
                    ]);
                    if (!state.inProgress || state.runId !== currentRunId) return;
                    safeSend('scan-device-found', {
                        runId: currentRunId,
                        ip: targetIp,
                        hostname: hostname || '',
                        mac,
                        vendor: core.lookupVendor(mac),
                        time: timeLabel,
                        rttMs: rtt
                    });
                }
            };

            try {
                await runWithConcurrency(ips.map(t => () => scanTask(t)), 24);
                if (state.inProgress && state.runId === currentRunId) {
                    scannedCount = totalIps;
                    safeSend('scan-status', {
                        runId: currentRunId,
                        status: 'completed',
                        message: `扫描完成 - 发现 ${foundCount} 台设备`,
                        total: totalIps, current: totalIps, found: foundCount, percent: 100
                    });
                }
            } catch (e) {
                if (state.runId === currentRunId) {
                    safeSend('scan-status', { runId: currentRunId, status: 'failed', error: e.message, message: `扫描出错: ${e.message}` });
                }
            } finally {
                if (regHandle) regHandle.done();
                if (state.runId === currentRunId) {
                    state.inProgress = false;
                }
            }
        },

        stop: () => stop(false),
        cleanup: () => stop(true)
    };
}

module.exports = { createArpModule, createScanModule };
