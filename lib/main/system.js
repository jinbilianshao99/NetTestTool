'use strict';
const os = require('os');
const fs = require('fs');
const dns = require('dns');
const https = require('https');
const { spawn } = require('child_process');
const core = require('../core');

function runTool(cmd, args, decodeOutput, timeoutMs = 4000) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
        } catch (e) {
            return resolve({ ok: false, output: '', error: e.message });
        }
        const chunks = [];
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
        };
        const timer = setTimeout(() => {
            try { child.kill(); } catch (e) {}
            finish({ ok: false, output: '', error: 'timeout' });
        }, timeoutMs);
        child.stdout.on('data', d => chunks.push(d));
        child.on('error', e => finish({ ok: false, output: '', error: e.message }));
        child.on('close', code => finish({ ok: code === 0, output: decodeOutput(Buffer.concat(chunks)), error: null }));
    });
}

function fetchJsonText(url, timeoutMs = 4500) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'NetTestTool-Pro' } }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode}`));
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => {
                if (body.length < 4096) body += chunk;
            });
            res.on('end', () => resolve(body.trim()));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('请求超时')));
    });
}

function readLinuxSysFile(ifaceName, attr) {
    try {
        return fs.readFileSync(`/sys/class/net/${ifaceName}/${attr}`, 'utf8').trim();
    } catch (e) {
        return '';
    }
}

function createSystemModule(ctx) {
    const decodeOutput = (ctx && ctx.decodeOutput) ? ctx.decodeOutput : (b => b.toString('utf8'));
    const safeSend = (ctx && ctx.safeSend) ? ctx.safeSend : (() => {});
    const nicMonitorState = { timer: null, prevSnapshot: null, prevTime: 0 };

    function getInterfaces() {
        const results = [];
        const interfaces = os.networkInterfaces();
        for (const [name, list] of Object.entries(interfaces)) {
            if (!list) continue;
            const ipv6Entry = list.find(i => i.family === 'IPv6' && !i.internal);
            for (const iface of list) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    const virt = core.detectVirtualInterface(name, iface.mac);
                    let mtu = null;
                    let operstate = 'up';
                    let speedMbps = null;
                    if (process.platform === 'linux') {
                        const mtuRaw = parseInt(readLinuxSysFile(name, 'mtu'), 10);
                        if (Number.isFinite(mtuRaw)) mtu = mtuRaw;
                        const st = readLinuxSysFile(name, 'operstate');
                        if (st) operstate = st;
                        const sp = parseInt(readLinuxSysFile(name, 'speed'), 10);
                        if (Number.isFinite(sp) && sp > 0) speedMbps = sp;
                    }
                    results.push({
                        name,
                        ip: iface.address,
                        netmask: iface.netmask,
                        cidr: iface.cidr || `${iface.address}/24`,
                        mac: iface.mac,
                        ipv6: ipv6Entry ? ipv6Entry.address : '',
                        isVirtual: virt.isVirtual,
                        virtualType: virt.virtualType,
                        mtu,
                        operstate,
                        speedMbps
                    });
                }
            }
        }
        return results;
    }

    async function readRawNicCounters() {
        if (process.platform === 'linux') {
            try {
                const raw = fs.readFileSync('/proc/net/dev', 'utf8');
                return core.parseNicStats(raw, 'linux');
            } catch (e) {
                return {};
            }
        }
        if (process.platform === 'darwin') {
            const res = await runTool('netstat', ['-ibn'], decodeOutput, 2500);
            return res.output ? core.parseNicStats(res.output, 'darwin') : {};
        }
        if (process.platform === 'win32') {
            const psCmd = 'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes,ReceivedUnicastPackets,SentUnicastPackets | ConvertTo-Json -Compress';
            const res = await runTool('powershell', ['-NoProfile', '-Command', psCmd], decodeOutput, 3000);
            if (res.ok && res.output.trim()) {
                try {
                    const parsed = JSON.parse(res.output.trim());
                    const arr = Array.isArray(parsed) ? parsed : [parsed];
                    const map = {};
                    arr.forEach(item => {
                        if (item && item.Name) {
                            map[item.Name] = {
                                rxBytes: Number(item.ReceivedBytes) || 0,
                                txBytes: Number(item.SentBytes) || 0,
                                rxPackets: Number(item.ReceivedUnicastPackets) || 0,
                                txPackets: Number(item.SentUnicastPackets) || 0,
                                rxErrors: 0,
                                txErrors: 0
                            };
                        }
                    });
                    return map;
                } catch (e) {}
            }
            return {};
        }
        return {};
    }

    async function sampleNicTraffic() {
        const now = Date.now();
        const rawStats = await readRawNicCounters();
        const ifaces = getInterfaces();
        const prev = nicMonitorState.prevSnapshot;
        const dtSec = nicMonitorState.prevTime > 0 ? Math.max(0.1, (now - nicMonitorState.prevTime) / 1000) : 0;

        const items = ifaces.map(iface => {
            const cur = rawStats[iface.name] || { rxBytes: 0, txBytes: 0, rxPackets: 0, txPackets: 0, rxErrors: 0, txErrors: 0 };
            const old = prev && prev[iface.name];
            const rxBps = (old && dtSec > 0 && cur.rxBytes >= old.rxBytes) ? (cur.rxBytes - old.rxBytes) / dtSec : 0;
            const txBps = (old && dtSec > 0 && cur.txBytes >= old.txBytes) ? (cur.txBytes - old.txBytes) / dtSec : 0;
            return {
                name: iface.name,
                ip: iface.ip,
                mtu: cur.mtu || iface.mtu,
                operstate: iface.operstate,
                speedMbps: iface.speedMbps,
                isVirtual: iface.isVirtual,
                virtualType: iface.virtualType,
                rxBytes: cur.rxBytes,
                txBytes: cur.txBytes,
                rxBps,
                txBps,
                rxErrors: cur.rxErrors || 0,
                txErrors: cur.txErrors || 0
            };
        });

        nicMonitorState.prevSnapshot = rawStats;
        nicMonitorState.prevTime = now;
        return { timestamp: now, interfaces: items };
    }

    function startNicMonitor(intervalMs = 1500) {
        stopNicMonitor();
        const step = core.clampInt(intervalMs, 800, 10000, 1500);
        const tick = async () => {
            try {
                const snap = await sampleNicTraffic();
                safeSend('nic-traffic-update', snap);
            } catch (e) {}
        };
        tick();
        nicMonitorState.timer = setInterval(tick, step);
        return { running: true };
    }

    function stopNicMonitor() {
        if (nicMonitorState.timer) {
            clearInterval(nicMonitorState.timer);
            nicMonitorState.timer = null;
        }
        return { running: false };
    }

    async function getRoutingTable() {
        const candidates = process.platform === 'win32'
            ? [['route', ['print', '-4']]]
            : process.platform === 'darwin'
                ? [['netstat', ['-rn', '-f', 'inet']]]
                : [['ip', ['route', 'show']], ['route', ['-n']]];

        for (const [cmd, args] of candidates) {
            const res = await runTool(cmd, args, decodeOutput, 3500);
            if (res.output && res.output.trim()) {
                const routes = core.parseRouteTable(res.output);
                if (routes.length || res.ok) {
                    return { routes, defaultGateway: core.extractDefaultGateway(routes) };
                }
            }
        }
        return { routes: [], defaultGateway: null };
    }

    return {
        getInterfaces,

        getHostInfo: async () => {
            let dnsServers = [];
            try { dnsServers = dns.getServers() || []; } catch (e) {}
            const rt = await getRoutingTable();
            return {
                hostname: os.hostname(),
                platform: process.platform,
                release: os.release(),
                arch: os.arch(),
                dnsServers,
                defaultGateway: rt.defaultGateway
            };
        },

        getRoutingTable,
        sampleNicTraffic,
        startNicMonitor,
        stopNicMonitor,

        getListeningPorts: async () => {
            const candidates = process.platform === 'win32'
                ? [['netstat', ['-ano']]]
                : process.platform === 'darwin'
                    ? [['lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']], ['netstat', ['-anp', 'tcp']]]
                    : [['ss', ['-tulnp']], ['netstat', ['-tulnp']]];

            for (const [cmd, args] of candidates) {
                const res = await runTool(cmd, args, decodeOutput, 4000);
                if (res.output && res.output.trim()) {
                    const parsed = core.parseListeningPorts(res.output);
                    if (parsed.length || res.ok) return parsed;
                }
            }
            return [];
        },

        getPublicIp: async () => {
            const endpoints = [
                { url: 'https://api.ipify.org?format=json', parse: (s) => JSON.parse(s).ip },
                { url: 'https://ifconfig.me/ip', parse: (s) => s.trim() }
            ];
            let lastErr = '无法连接公网探测服务';
            for (const ep of endpoints) {
                try {
                    const start = Date.now();
                    const text = await fetchJsonText(ep.url, 4500);
                    const ip = ep.parse(text);
                    if (ip) return { ok: true, ip, latencyMs: Date.now() - start };
                } catch (e) {
                    lastErr = e.message;
                }
            }
            return { ok: false, ip: '', error: lastErr };
        },

        cleanup() {
            stopNicMonitor();
        }
    };
}

module.exports = { createSystemModule };
