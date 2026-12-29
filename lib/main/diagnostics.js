'use strict';
const net = require('net');
const dns = require('dns');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const { spawn, spawnSync } = require('child_process');
const core = require('../core');

/**
 * 网络诊断模块：
 * TCP 端口探测、DNS 查询、路由追踪、一键分层诊断、HTTP/HTTPS 调试与 TLS 证书检测、Wake-on-LAN。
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

    function probeTcpPortOnce(host, port, timeoutMs = 1200) {
        return new Promise((resolve) => {
            const startNs = process.hrtime.bigint();
            const socket = new net.Socket();
            let settled = false;
            const done = (status) => {
                if (settled) return;
                settled = true;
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
            try { socket.connect(port, host); }
            catch (e) { done('filtered'); }
        });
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
        return null;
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

        let tool = 'tracert';
        if (process.platform !== 'win32') {
            tool = detectUnixTraceTool();
            if (!tool) {
                const installHint = process.platform === 'linux'
                    ? '系统未安装 traceroute 或 tracepath。请先安装：Debian/Ubuntu 运行 sudo apt install traceroute（或 iputils-tracepath）；Arch 运行 sudo pacman -S traceroute；RHEL/Fedora 运行 sudo dnf install traceroute'
                    : '未找到 traceroute 命令，请检查系统 PATH';
                safeSend('diag:trace-status', { status: 'error', missingTool: true, message: installHint });
                return;
            }
        }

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
        let terminalEmitted = false;
        let lastStdErr = '';

        const emitTerminal = (payload) => {
            if (terminalEmitted || traceState.runId !== runId) return;
            terminalEmitted = true;
            traceState.running = false;
            traceState.child = null;
            safeSend('diag:trace-status', payload);
        };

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
            if (errText) lastStdErr = errText;
        });

        child.on('error', (err) => {
            const missingHint = err && err.code === 'ENOENT' && process.platform === 'linux'
                ? '（请运行 sudo apt install traceroute 或 iputils-tracepath 安装）'
                : '';
            emitTerminal({
                status: 'error',
                missingTool: Boolean(err && err.code === 'ENOENT'),
                message: `无法启动系统命令 ${spec.cmd}: ${err.message}${missingHint}`
            });
        });

        child.on('close', (code) => {
            if (traceState.runId !== runId) return;
            if (buffer.trim()) {
                handleLine(buffer);
                buffer = '';
            }
            // 终态去重：若已由 error 结束，绝不重复发送 completed
            if (terminalEmitted) return;
            if (code !== 0 && hopCount === 0 && lastStdErr) {
                emitTerminal({ status: 'error', code, message: lastStdErr });
                return;
            }
            emitTerminal({
                status: 'completed',
                code,
                hopCount,
                message: hopCount > 0 ? `追踪完成 · 共经过 ${hopCount} 跳` : `追踪结束 (退出码 ${code})`
            });
        });
    }

    /**
     * P1 一键分层网络诊断：依次定位 网卡/网关 -> 网关连通 -> DNS 解析 -> 目标 ICMP/TCP 连通性。
     */
    async function runLayeredDiagnosis(config, deps = {}) {
        const { target = 'example.com', port = 443 } = config || {};
        const cleanTarget = String(target || '').trim();
        if (!core.isValidTarget(cleanTarget)) {
            return { ok: false, error: '请输入有效的目标 IP 或域名', steps: [] };
        }
        const checkPort = core.isValidPort(port) ? Number(port) : null;
        const steps = [];
        let brokenLayer = null;

        // Layer 1: 本地网卡与默认网关
        const ifaces = deps.systemModule ? deps.systemModule.getInterfaces() : [];
        const routeInfo = deps.systemModule ? await deps.systemModule.getRoutingTable() : { routes: [], defaultGateway: null };
        const gw = routeInfo.defaultGateway;
        const l1Ok = ifaces.length > 0;
        steps.push({
            layer: 'L1 / L2 本机网卡与路由',
            passed: l1Ok,
            detail: l1Ok
                ? `活跃网卡 ${ifaces.length} 个 (${ifaces[0].name}: ${ifaces[0].ip}) · 默认网关 ${gw ? `${gw.gateway} (${gw.iface})` : '未检测到'}`
                : '未检测到活跃的非回环 IPv4 网卡'
        });
        if (!l1Ok && !brokenLayer) brokenLayer = '本机网络接口未就绪，请检查网线/Wi-Fi 连接';

        // Layer 2: 默认网关 ICMP 连通性
        if (gw && gw.gateway && deps.pingModule) {
            const gwPing = await deps.pingModule.probeOnce(gw.gateway, 32, null, 2000);
            steps.push({
                layer: 'L3 局域网默认网关',
                passed: gwPing.ok,
                detail: gwPing.ok
                    ? `网关 ${gw.gateway} 可达 · RTT ${gwPing.rtt !== null ? gwPing.rtt.toFixed(1) : '<1'} ms`
                    : `网关 ${gw.gateway} 无响应 (${gwPing.error || '超时'})`
            });
            if (!gwPing.ok && !brokenLayer) brokenLayer = `无法连通默认网关 ${gw.gateway}，故障位于局域网链路或路由器侧`;
        } else {
            steps.push({
                layer: 'L3 局域网默认网关',
                passed: Boolean(gw),
                detail: gw ? `网关 ${gw.gateway}` : '未发现默认 IPv4 网关（可能处于离线或纯内网模式）'
            });
        }

        // Layer 3: DNS 解析（若目标为域名）
        let resolvedIp = core.isValidIPv4(cleanTarget) ? cleanTarget : '';
        if (!resolvedIp) {
            const dnsRes = await dnsLookup({ host: cleanTarget, type: 'A', server: 'system' });
            const firstA = dnsRes.ok && dnsRes.records.length ? dnsRes.records[0].value : '';
            resolvedIp = firstA;
            steps.push({
                layer: 'L7 DNS 域名解析',
                passed: Boolean(firstA),
                detail: firstA
                    ? `${cleanTarget} → ${firstA} (${dnsRes.durationMs} ms)`
                    : `DNS 解析失败: ${dnsRes.error || '无 A 记录'}`
            });
            if (!firstA && !brokenLayer) brokenLayer = `DNS 解析 ${cleanTarget} 失败，请检查系统 DNS 配置或外网连通性`;
        } else {
            steps.push({
                layer: 'L7 DNS 域名解析',
                passed: true,
                detail: `目标本身为 IPv4 (${cleanTarget})，无需域名解析`
            });
        }

        // Layer 4: 目标 ICMP + TCP 端口连通
        const pingTarget = resolvedIp || cleanTarget;
        if (deps.pingModule) {
            const icmp = await deps.pingModule.probeOnce(pingTarget, 32, null, 2500);
            steps.push({
                layer: 'L3 目标主机 ICMP',
                passed: icmp.ok,
                detail: icmp.ok
                    ? `${pingTarget} ICMP 回复正常 · RTT ${icmp.rtt !== null ? icmp.rtt.toFixed(1) : '<1'} ms`
                    : `${pingTarget} ICMP 无响应 (${icmp.error || '可能禁 Ping 或路由不通'})`
            });
            if (!icmp.ok && !brokenLayer && !checkPort) {
                brokenLayer = `目标 ${pingTarget} ICMP 不可达（可能被防火墙禁 Ping 或中间链路丢弃）`;
            }
        }

        if (checkPort && pingTarget) {
            const tcp = await probeTcpPortOnce(pingTarget, checkPort, 2500);
            const tcpOk = tcp.status === 'open';
            steps.push({
                layer: `L4 目标 TCP 端口 (${checkPort})`,
                passed: tcpOk,
                detail: tcpOk
                    ? `${pingTarget}:${checkPort} (${tcp.service}) 握手成功 · ${tcp.latencyMs} ms`
                    : `${pingTarget}:${checkPort} 未开放 (${tcp.status})`
            });
            if (!tcpOk && !brokenLayer) {
                brokenLayer = `网络可达但目标端口 ${pingTarget}:${checkPort} 不可连接 (${tcp.status})，请检查目标服务或防火墙`;
            }
        }

        const verdict = brokenLayer || `全链路正常：本地网卡、网关、解析及目标 ${cleanTarget} 均连通正常`;
        return { ok: true, target: cleanTarget, resolvedIp, passed: !brokenLayer, verdict, steps };
    }

    function parseCustomHeaders(rawHeaders) {
        const out = {};
        if (!rawHeaders) return out;
        if (typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
            for (const [k, v] of Object.entries(rawHeaders)) {
                const key = String(k || '').trim();
                if (key && !/[\r\n]/.test(key) && !/[\r\n]/.test(String(v ?? ''))) {
                    out[key] = String(v ?? '');
                }
            }
            return out;
        }
        const text = String(rawHeaders || '').trim();
        if (!text) return out;
        if (text.startsWith('{')) {
            try { return parseCustomHeaders(JSON.parse(text)); } catch (e) {}
        }
        for (const line of text.split(/\r?\n/)) {
            const idx = line.indexOf(':');
            if (idx > 0) {
                const k = line.slice(0, idx).trim();
                const v = line.slice(idx + 1).trim();
                if (k && !/[\r\n]/.test(k)) out[k] = v;
            }
        }
        return out;
    }

    function singleHttpProbe(targetUrl, method, timeoutMs, rejectUnauthorized, customHeaders, requestBody) {
        return new Promise((resolve, reject) => {
            const parsed = new URL(targetUrl);
            const isHttps = parsed.protocol === 'https:';
            const lib = isHttps ? https : http;

            const tStart = process.hrtime.bigint();
            const marks = { dnsEnd: null, tcpEnd: null, tlsEnd: null, firstByte: null, end: null };
            let certInfo = null;
            let tlsProtocol = null;
            let tlsCipher = null;
            let remoteAddress = '';

            const headers = {
                'User-Agent': 'NetTestTool-Pro/1.6',
                'Accept': '*/*',
                'Accept-Encoding': 'identity',
                ...customHeaders
            };
            const bodyBuf = (requestBody && method !== 'GET' && method !== 'HEAD')
                ? Buffer.from(String(requestBody), 'utf8')
                : null;
            if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
                headers['Content-Length'] = String(bodyBuf.length);
            }

            const options = { method, timeout: timeoutMs, headers, agent: false };
            if (isHttps) {
                options.rejectUnauthorized = rejectUnauthorized;
                options.servername = net.isIP(parsed.hostname) ? undefined : parsed.hostname;
            }

            const req = lib.request(parsed, options, (res) => {
                marks.firstByte = process.hrtime.bigint();
                const sock = res.socket;
                if (sock) {
                    remoteAddress = sock.remoteAddress || remoteAddress;
                    if (isHttps && typeof sock.getPeerCertificate === 'function') {
                        try {
                            const cert = sock.getPeerCertificate(false);
                            if (cert && Object.keys(cert).length) {
                                const validToMs = cert.valid_to ? Date.parse(cert.valid_to) : NaN;
                                const daysRemaining = Number.isFinite(validToMs)
                                    ? Math.floor((validToMs - Date.now()) / 86400000)
                                    : null;
                                certInfo = {
                                    subject: cert.subject?.CN || '',
                                    issuer: cert.issuer?.O || cert.issuer?.CN || '',
                                    altNames: cert.subjectaltname || '',
                                    validFrom: cert.valid_from || '',
                                    validTo: cert.valid_to || '',
                                    daysRemaining,
                                    authorized: Boolean(sock.authorized),
                                    authError: sock.authorizationError || null
                                };
                            }
                            if (typeof sock.getProtocol === 'function') tlsProtocol = sock.getProtocol();
                            if (typeof sock.getCipher === 'function') {
                                const c = sock.getCipher();
                                tlsCipher = c && c.name ? c.name : null;
                            }
                        } catch (e) {}
                    }
                }

                let bodyBytes = 0;
                const MAX_COUNT_BYTES = 2 * 1024 * 1024;
                const MAX_PREVIEW_BYTES = 64 * 1024;
                const previewChunks = [];
                let previewLen = 0;

                res.on('data', chunk => {
                    bodyBytes += chunk.length;
                    if (previewLen < MAX_PREVIEW_BYTES) {
                        const slice = chunk.subarray(0, MAX_PREVIEW_BYTES - previewLen);
                        previewChunks.push(slice);
                        previewLen += slice.length;
                    }
                    if (bodyBytes > MAX_COUNT_BYTES) {
                        res.destroy();
                    }
                });
                res.on('end', () => {
                    marks.end = process.hrtime.bigint();
                    const ms = (a, b) => (a && b && b >= a) ? Number((Number(b - a) / 1e6).toFixed(1)) : 0;
                    const dnsEnd = marks.dnsEnd || marks.tcpEnd || marks.firstByte || marks.end;
                    const tcpEnd = marks.tcpEnd || dnsEnd;
                    const tlsEnd = isHttps ? (marks.tlsEnd || tcpEnd) : tcpEnd;
                    const firstByte = marks.firstByte || tlsEnd;

                    const allHeaders = {};
                    Object.entries(res.headers || {}).forEach(([k, v]) => {
                        allHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
                    });

                    const bodyPreview = previewChunks.length
                        ? Buffer.concat(previewChunks).toString('utf8')
                        : '';

                    resolve({
                        url: targetUrl,
                        method,
                        statusCode: res.statusCode || 0,
                        statusMessage: res.statusMessage || '',
                        httpVersion: res.httpVersion || '',
                        remoteAddress,
                        bodyBytes,
                        bodyPreview,
                        bodyTruncated: bodyBytes > MAX_PREVIEW_BYTES,
                        headers: allHeaders,
                        timings: {
                            dnsMs: ms(tStart, dnsEnd),
                            tcpMs: ms(dnsEnd, tcpEnd),
                            tlsMs: isHttps ? ms(tcpEnd, tlsEnd) : 0,
                            ttfbMs: ms(tlsEnd, firstByte),
                            downloadMs: ms(firstByte, marks.end),
                            totalMs: ms(tStart, marks.end)
                        },
                        tls: isHttps ? { protocol: tlsProtocol, cipher: tlsCipher, cert: certInfo } : null
                    });
                });
            });

            req.on('socket', (sock) => {
                sock.once('lookup', () => { marks.dnsEnd = process.hrtime.bigint(); });
                sock.once('connect', () => {
                    marks.tcpEnd = process.hrtime.bigint();
                    remoteAddress = sock.remoteAddress || '';
                });
                if (isHttps) {
                    sock.once('secureConnect', () => { marks.tlsEnd = process.hrtime.bigint(); });
                }
            });

            req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs} ms)`)));
            req.on('error', (err) => reject(err));
            if (bodyBuf) req.write(bodyBuf);
            req.end();
        });
    }

    async function httpCheck(config) {
        const {
            url, method = 'GET', timeout = 8000,
            followRedirects = true, ignoreCert = false,
            headers: rawHeaders, body: requestBody
        } = config || {};
        let normalized = String(url || '').trim();
        if (normalized && !/^https?:\/\//i.test(normalized)) {
            normalized = 'https://' + normalized;
        }
        if (!core.isValidHttpUrl(normalized)) {
            return { ok: false, error: '请输入有效的 HTTP 或 HTTPS 地址 (如 https://example.com)' };
        }
        const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'];
        const upperMethod = String(method || 'GET').toUpperCase();
        const safeMethod = allowedMethods.includes(upperMethod) ? upperMethod : 'GET';
        const timeoutMs = core.clampInt(timeout, 500, 30000, 8000);
        const customHeaders = parseCustomHeaders(rawHeaders);

        const redirects = [];
        let currentUrl = normalized;
        let currentMethod = safeMethod;
        let currentBody = requestBody;
        try {
            for (let hop = 0; hop <= 5; hop++) {
                const res = await singleHttpProbe(currentUrl, currentMethod, timeoutMs, !ignoreCert, customHeaders, currentBody);
                if (followRedirects && [301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hop < 5) {
                    const nextUrl = new URL(res.headers.location, currentUrl).toString();
                    if (!core.isValidHttpUrl(nextUrl)) {
                        return { ok: true, ...res, redirects };
                    }
                    redirects.push({ from: currentUrl, statusCode: res.statusCode, to: nextUrl });
                    currentUrl = nextUrl;
                    if (res.statusCode === 303) {
                        currentMethod = 'GET';
                        currentBody = null;
                    }
                    continue;
                }
                return { ok: true, ...res, redirects };
            }
            return { ok: false, error: '重定向次数超过上限 (5 次)' };
        } catch (err) {
            return {
                ok: false,
                url: currentUrl,
                redirects,
                error: err && err.code ? `${err.code}: ${err.message}` : (err ? err.message : '请求失败')
            };
        }
    }

    function sendWol(config) {
        return new Promise((resolve) => {
            const { mac, broadcast = '255.255.255.255', port = 9 } = config || {};
            let packet;
            try {
                packet = core.buildWolPacket(mac);
            } catch (e) {
                return resolve({ ok: false, error: e.message });
            }
            const targetIp = core.isValidIPv4(broadcast) ? broadcast : '255.255.255.255';
            const targetPort = core.clampInt(port, 1, 65535, 9);

            const socket = dgram.createSocket('udp4');
            socket.once('error', (err) => {
                try { socket.close(); } catch (e) {}
                resolve({ ok: false, error: `发送失败: ${err.message}` });
            });
            socket.bind(() => {
                try {
                    socket.setBroadcast(true);
                    socket.send(packet, 0, packet.length, targetPort, targetIp, (err) => {
                        try { socket.close(); } catch (e) {}
                        if (err) return resolve({ ok: false, error: `发送失败: ${err.message}` });
                        resolve({
                            ok: true,
                            mac: core.normalizeMac(mac),
                            broadcast: targetIp,
                            port: targetPort,
                            message: `已向 ${core.normalizeMac(mac)} 发送 Wake-on-LAN 魔术包 (${targetIp}:${targetPort})`
                        });
                    });
                } catch (e) {
                    try { socket.close(); } catch (_) {}
                    resolve({ ok: false, error: e.message });
                }
            });
        });
    }

    return {
        probeTcpPortOnce,
        startPortScan,
        stopPortScan: () => stopPortScan(false),
        dnsLookup,
        startTraceroute,
        stopTraceroute: () => stopTraceroute(false),
        runLayeredDiagnosis,
        httpCheck,
        sendWol,
        cleanup() {
            stopPortScan(true);
            stopTraceroute(true);
        }
    };
}

module.exports = { createDiagnosticsModule };
