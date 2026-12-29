'use strict';
const net = require('net');
const dns = require('dns');
const { spawn, spawnSync } = require('child_process');
const core = require('../core');

/**
 * 网络诊断模块：TCP 端口探测、DNS 解析查询、路由追踪 (Traceroute)。
 */
function createDiagnosticsModule(ctx) {
    const { safeSend, decodeOutput, runWithConcurrency } = ctx;

    const portState = {
        running: false,
        runId: 0,
        sockets: new Set()
    };

    const traceState = {
        running: false,
        runId: 0,
        child: null
    };

    function stopPortScan(silent = false) {
        const wasRunning = portState.running;
        portState.running = false;
        portState.runId += 1;
        for (const s of Array.from(portState.sockets)) {
            try { s.destroy(); } catch (e) {}
        }
        portState.sockets.clear();
        if (wasRunning && !silent) {
            safeSend('diag:port-status', { status: 'stopped', message: '端口探测已停止' });
        }
    }

    function probeTcpPort(host, port, timeoutMs, runId) {
        return new Promise((resolve) => {
            if (!portState.running || portState.runId !== runId) {
                return resolve({ port, status: 'cancelled', latencyMs: null });
            }
            const startNs = process.hrtime.bigint();
            const socket = new net.Socket();
            portState.sockets.add(socket);

            let settled = false;
            const done = (status) => {
                if (settled) return;
                settled = true;
                portState.sockets.delete(socket);
                try { socket.destroy(); } catch (e) {}
                const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
                resolve({
                    port,
                    service: core.lookupPortService(port),
                    status,
                    latencyMs: status === 'open' ? Number(latencyMs.toFixed(1)) : null
                });
            };

            socket.setTimeout(timeoutMs);
            socket.once('connect', () => done('open'));
            socket.once('timeout', () => done('timeout'));
            socket.once('error', (err) => {
                if (err && err.code === 'ECONNREFUSED') done('closed');
                else done('filtered');
            });
            try {
                socket.connect(port, host);
            } catch (e) {
                done('filtered');
            }
        });
    }

    async function startPortScan(config) {
        stopPortScan(true);
        const { target, ports: portSpec, timeout } = config || {};
        if (!core.isValidTarget(target)) {
            safeSend('diag:port-status', { status: 'error', message: '无效的目标地址' });
            return;
        }
        let ports;
        try {
            ports = core.parsePortSpec(portSpec, 1024);
        } catch (e) {
            safeSend('diag:port-status', { status: 'error', message: e.message });
            return;
        }

        const timeoutMs = core.clampInt(timeout, 100, 10000, 1200);
        const runId = ++portState.runId;
        portState.running = true;

        const total = ports.length;
        let completed = 0;
        let openCount = 0;
        let lastEmit = 0;

        const emitProgress = (force) => {
            const now = Date.now();
            if (!force && now - lastEmit < 80 && completed !== total) return;
            lastEmit = now;
            const percent = Math.round((completed / total) * 100);
            safeSend('diag:port-status', {
                status: 'scanning',
                total, completed, openCount, percent,
                message: `正在探测 ${target} (${completed}/${total}) · 开放 ${openCount} 个`
            });
        };

        safeSend('diag:port-status', {
            status: 'scanning',
            total, completed: 0, openCount: 0, percent: 0,
            message: `开始探测 ${target} 的 ${total} 个 TCP 端口...`
        });

        try {
            await runWithConcurrency(ports.map(p => async () => {
                if (!portState.running || portState.runId !== runId) return;
                const res = await probeTcpPort(target, p, timeoutMs, runId);
                if (!portState.running || portState.runId !== runId) return;
                completed++;
                if (res.status === 'open') openCount++;
                safeSend('diag:port-result', res);
                emitProgress(false);
            }), 32);

            if (portState.running && portState.runId === runId) {
                safeSend('diag:port-status', {
                    status: 'completed',
                    total, completed: total, openCount, percent: 100,
                    message: `探测完成 · 共 ${total} 个端口，发现 ${openCount} 个开放`
                });
            }
        } catch (e) {
            if (portState.runId === runId) {
                safeSend('diag:port-status', { status: 'error', message: `探测出错: ${e.message}` });
            }
        } finally {
            if (portState.runId === runId) portState.running = false;
        }
    }

    async function querySingleRecord(resolver, host, type) {
        const records = [];
        try {
            if (type === 'A') {
                const list = await resolver.resolve4(host, { ttl: true });
                list.forEach(r => records.push({ type: 'A', value: r.address, ttl: r.ttl }));
            } else if (type === 'AAAA') {
                const list = await resolver.resolve6(host, { ttl: true });
                list.forEach(r => records.push({ type: 'AAAA', value: r.address, ttl: r.ttl }));
            } else if (type === 'CNAME') {
                const list = await resolver.resolveCname(host);
                list.forEach(v => records.push({ type: 'CNAME', value: v }));
            } else if (type === 'MX') {
                const list = await resolver.resolveMx(host);
                list.sort((a, b) => a.priority - b.priority)
                    .forEach(r => records.push({ type: 'MX', value: r.exchange, extra: `优先级 ${r.priority}` }));
            } else if (type === 'TXT') {
                const list = await resolver.resolveTxt(host);
                list.forEach(parts => records.push({ type: 'TXT', value: parts.join('') }));
            } else if (type === 'NS') {
                const list = await resolver.resolveNs(host);
                list.forEach(v => records.push({ type: 'NS', value: v }));
            } else if (type === 'PTR') {
                const list = await resolver.reverse(host);
                list.forEach(v => records.push({ type: 'PTR', value: v }));
            }
            return { records, error: null };
        } catch (err) {
            return { records: [], error: err && err.code ? `${err.code}: ${err.message}` : String(err) };
        }
    }

    async function dnsLookup(config) {
        const { host, type = 'ALL', server } = config || {};
        if (!core.isValidTarget(host)) {
            return { ok: false, error: '无效的域名或 IP 地址', records: [] };
        }
        const recordType = String(type || 'ALL').toUpperCase();
        if (!core.isValidDnsRecordType(recordType)) {
            return { ok: false, error: `不支持的 DNS 记录类型: ${recordType}`, records: [] };
        }

        const resolver = new dns.promises.Resolver({ timeout: 4000, tries: 1 });
        let usedServer = '系统默认';
        if (server && server !== 'system') {
            if (!core.isValidIPv4(server)) {
                return { ok: false, error: '无效的自定义 DNS 服务器 IP', records: [] };
            }
            resolver.setServers([server]);
            usedServer = server;
        }

        const startNs = process.hrtime.bigint();
        let typesToQuery;
        if (recordType === 'ALL') {
            typesToQuery = core.isValidIPv4(host) ? ['PTR'] : ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT'];
        } else {
            typesToQuery = [recordType];
        }

        const results = await Promise.all(typesToQuery.map(t => querySingleRecord(resolver, host, t)));
        const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(1));
        const allRecords = results.flatMap(r => r.records);
        const firstErr = results.find(r => r.error)?.error || null;

        if (!allRecords.length && firstErr) {
            return { ok: false, host, type: recordType, server: usedServer, durationMs, records: [], error: firstErr };
        }
        return { ok: true, host, type: recordType, server: usedServer, durationMs, records: allRecords, error: null };
    }

    function detectUnixTraceTool() {
        for (const tool of ['traceroute', 'tracepath']) {
            try {
                const res = spawnSync('which', [tool], { encoding: 'utf8', timeout: 1500 });
                if (res.status === 0 && res.stdout.trim()) return tool;
            } catch (e) {}
        }
        return 'traceroute';
    }

    function stopTraceroute(silent = false) {
        const wasRunning = traceState.running;
        traceState.running = false;
        traceState.runId += 1;
        if (traceState.child) {
            try { traceState.child.kill(); } catch (e) {}
            traceState.child = null;
        }
        if (wasRunning && !silent) {
            safeSend('diag:trace-status', { status: 'stopped', message: '路由追踪已停止' });
        }
    }

    function startTraceroute(config) {
        stopTraceroute(true);
        const { target, maxHops } = config || {};
        if (!core.isValidTarget(target)) {
            safeSend('diag:trace-status', { status: 'error', message: '无效的路由追踪目标地址' });
            return;
        }

        const tool = process.platform === 'win32' ? 'tracert' : detectUnixTraceTool();
        let spec;
        try {
            spec = core.tracerouteArgs(target, maxHops, process.platform, tool);
        } catch (e) {
            safeSend('diag:trace-status', { status: 'error', message: e.message });
            return;
        }

        const runId = ++traceState.runId;
        traceState.running = true;

        let child;
        try {
            child = spawn(spec.cmd, spec.args, { windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
        } catch (e) {
            traceState.running = false;
            safeSend('diag:trace-status', { status: 'error', message: `无法启动 ${spec.cmd}: ${e.message}` });
            return;
        }
        traceState.child = child;
        safeSend('diag:trace-status', {
            status: 'running',
            message: `正在追踪到 ${target} 的路由 (${spec.cmd})...`
        });

        let buffer = '';
        let hopCount = 0;

        const handleLine = (rawLine) => {
            const hop = core.parseTracerouteLine(rawLine);
            if (hop) {
                hopCount += 1;
                safeSend('diag:trace-hop', hop);
            }
        };

        child.stdout.on('data', (chunk) => {
            if (traceState.runId !== runId) return;
            buffer += decodeOutput(chunk);
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            lines.forEach(handleLine);
        });

        child.stderr.on('data', (chunk) => {
            if (traceState.runId !== runId) return;
            const errText = decodeOutput(chunk).trim();
            if (errText && /not found|permission|cannot/i.test(errText)) {
                safeSend('diag:trace-status', { status: 'error', message: errText });
            }
        });

        child.on('error', (err) => {
            if (traceState.runId !== runId) return;
            traceState.running = false;
            traceState.child = null;
            safeSend('diag:trace-status', {
                status: 'error',
                message: `未找到系统命令 ${spec.cmd} (${err.message})`
            });
        });

        child.on('close', (code) => {
            if (traceState.runId !== runId) return;
            if (buffer.trim()) {
                handleLine(buffer);
                buffer = '';
            }
            traceState.running = false;
            traceState.child = null;
            safeSend('diag:trace-status', {
                status: 'completed',
                code,
                hopCount,
                message: hopCount > 0 ? `追踪完成 · 共经过 ${hopCount} 跳` : `追踪结束 (退出码 ${code})`
            });
        });
    }

    return {
        startPortScan,
        stopPortScan: () => stopPortScan(false),
        dnsLookup,
        startTraceroute,
        stopTraceroute: () => stopTraceroute(false),
        cleanup() {
            stopPortScan(true);
            stopTraceroute(true);
        }
    };
}

module.exports = { createDiagnosticsModule };
