'use strict';
const net = require('net');
const dgram = require('dgram');
const core = require('../core');

/**
 * P1 TCP / UDP 调试助手后端模块：
 * - TCP Client：连接、断连、文本(UTF-8/ASCII)/HEX 发送与接收、收发计数
 * - TCP Server：多客户端并发连接列表、指定客户端单发或全员广播、断开指定客户端
 * - UDP：单播 / 广播 (setBroadcast) / 组播 (addMembership)，支持绑定本地网卡地址
 */
function createSocketDebugModule(ctx) {
    const { safeSend } = ctx;

    const state = {
        mode: null, // 'tcp-client' | 'tcp-server' | 'udp'
        running: false,
        tcpClient: null,
        tcpServer: null,
        clients: new Map(), // clientId -> { id, socket, remoteAddress, remotePort, connectedAt }
        clientSeq: 0,
        udpSocket: null,
        udpMulticastGroup: null,
        stats: { txBytes: 0, rxBytes: 0, txPackets: 0, rxPackets: 0 }
    };

    function statsPayload() {
        const isUdp = state.mode === 'udp';
        return {
            ...state.stats,
            unitType: isUdp ? 'datagram' : 'chunk',
            txWrites: state.stats.txPackets,
            rxChunks: state.stats.rxPackets
        };
    }

    function resetStats() {
        state.stats = { txBytes: 0, rxBytes: 0, txPackets: 0, rxPackets: 0 };
        safeSend('sock:stats', statsPayload());
    }

    function emitClients() {
        const list = Array.from(state.clients.values()).map(c => ({
            id: c.id,
            addr: `${c.remoteAddress}:${c.remotePort}`,
            connectedAt: c.connectedAt
        }));
        safeSend('sock:clients', list);
    }

    function emitData(direction, peer, buf) {
        const hex = core.bufferToHex(buf, ' ');
        const utf8 = buf.toString('utf8');
        let ascii = '';
        for (let i = 0; i < buf.length; i++) {
            const b = buf[i];
            ascii += (b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13 ? String.fromCharCode(b) : '.';
        }
        if (direction === 'rx') {
            state.stats.rxBytes += buf.length;
            state.stats.rxPackets += 1;
        } else {
            state.stats.txBytes += buf.length;
            state.stats.txPackets += 1;
        }
        safeSend('sock:stats', statsPayload());
        safeSend('sock:data', {
            direction,
            peer,
            bytes: buf.length,
            unitType: state.mode === 'udp' ? 'datagram' : 'chunk',
            hex,
            utf8,
            ascii,
            timestamp: new Date().toLocaleTimeString()
        });
    }

    function encodePayload(payload, format, appendNewline) {
        let buf;
        const fmt = String(format || 'utf8').toLowerCase();
        if (fmt === 'hex') {
            buf = core.parseHexString(payload);
        } else if (fmt === 'ascii') {
            buf = Buffer.from(String(payload ?? ''), 'latin1');
        } else {
            buf = Buffer.from(String(payload ?? ''), 'utf8');
        }
        if (appendNewline === 'crlf') buf = Buffer.concat([buf, Buffer.from('\r\n')]);
        else if (appendNewline === 'lf') buf = Buffer.concat([buf, Buffer.from('\n')]);
        return buf;
    }

    function stop(silent = false) {
        const wasRunning = state.running;
        state.running = false;
        state.mode = null;

        if (state.tcpClient) {
            try { state.tcpClient.destroy(); } catch (e) {}
            state.tcpClient = null;
        }
        for (const c of Array.from(state.clients.values())) {
            try { c.socket.destroy(); } catch (e) {}
        }
        state.clients.clear();
        if (state.tcpServer) {
            try { state.tcpServer.close(); } catch (e) {}
            state.tcpServer = null;
        }
        if (state.udpSocket) {
            if (state.udpMulticastGroup) {
                try { state.udpSocket.dropMembership(state.udpMulticastGroup); } catch (e) {}
                state.udpMulticastGroup = null;
            }
            try { state.udpSocket.close(); } catch (e) {}
            state.udpSocket = null;
        }
        emitClients();
        if (wasRunning && !silent) {
            safeSend('sock:status', { running: false, mode: null, message: '连接 / 服务已关闭' });
        }
    }

    return {
        start(config) {
            stop(true);
            const {
                mode = 'tcp-client',
                host = '127.0.0.1',
                port = 8080,
                localAddress = '',
                localPort = 0,
                udpBroadcast = false,
                multicastGroup = ''
            } = config || {};

            const safeBind = localAddress && core.isValidIPv4(localAddress) ? localAddress : undefined;

            if (mode === 'tcp-client') {
                if (!core.isValidTarget(host)) return Promise.resolve({ ok: false, error: '无效的目标地址' });
                if (!core.isValidPort(port)) return Promise.resolve({ ok: false, error: '无效的目标端口' });

                return new Promise((resolve) => {
                    const sock = new net.Socket();
                    state.tcpClient = sock;
                    let settled = false;
                    const done = (res) => { if (!settled) { settled = true; resolve(res); } };

                    sock.setTimeout(8000);
                    sock.once('connect', () => {
                        sock.setTimeout(0);
                        state.running = true;
                        state.mode = 'tcp-client';
                        const peer = `${sock.remoteAddress || host}:${sock.remotePort || port}`;
                        safeSend('sock:status', { running: true, mode: 'tcp-client', message: `已连接到 TCP ${peer}` });
                        done({ ok: true, message: `已连接到 ${peer}` });
                    });
                    sock.on('data', chunk => {
                        emitData('rx', `${host}:${port}`, chunk);
                    });
                    sock.once('timeout', () => {
                        sock.destroy(new Error('TCP 连接超时'));
                    });
                    sock.on('error', err => {
                        const msg = `TCP 客户端错误: ${err.message}`;
                        if (!settled) {
                            state.tcpClient = null;
                            safeSend('sock:status', { running: false, mode: null, error: msg });
                            done({ ok: false, error: msg });
                        } else {
                            safeSend('sock:status', { running: false, mode: null, error: msg });
                        }
                    });
                    sock.on('close', () => {
                        if (state.tcpClient === sock) {
                            state.tcpClient = null;
                            state.running = false;
                            state.mode = null;
                            safeSend('sock:status', { running: false, mode: null, message: 'TCP 连接已断开' });
                        }
                    });

                    const connectOpts = { host, port: Number(port) };
                    if (safeBind) connectOpts.localAddress = safeBind;
                    sock.connect(connectOpts);
                });
            }

            if (mode === 'tcp-server') {
                if (!core.isValidPort(port)) return Promise.resolve({ ok: false, error: '无效的监听端口' });
                return new Promise((resolve) => {
                    const server = net.createServer(sock => {
                        const id = `c${++state.clientSeq}`;
                        const entry = {
                            id,
                            socket: sock,
                            remoteAddress: sock.remoteAddress || 'unknown',
                            remotePort: sock.remotePort || 0,
                            connectedAt: new Date().toLocaleTimeString()
                        };
                        state.clients.set(id, entry);
                        emitClients();
                        safeSend('sock:event', { message: `客户端上线 [${id}] ${entry.remoteAddress}:${entry.remotePort}` });

                        sock.on('data', chunk => {
                            emitData('rx', `[${id}] ${entry.remoteAddress}:${entry.remotePort}`, chunk);
                        });
                        sock.on('close', () => {
                            state.clients.delete(id);
                            emitClients();
                            safeSend('sock:event', { message: `客户端断开 [${id}] ${entry.remoteAddress}:${entry.remotePort}` });
                        });
                        sock.on('error', () => {
                            state.clients.delete(id);
                            emitClients();
                        });
                    });
                    state.tcpServer = server;
                    server.once('error', err => {
                        state.tcpServer = null;
                        safeSend('sock:status', { running: false, mode: null, error: err.message });
                        resolve({ ok: false, error: `TCP 服务启动失败: ${err.message}` });
                    });
                    server.listen(Number(port), safeBind || '0.0.0.0', () => {
                        state.running = true;
                        state.mode = 'tcp-server';
                        const addr = `${safeBind || '0.0.0.0'}:${port}`;
                        safeSend('sock:status', { running: true, mode: 'tcp-server', message: `TCP 服务端监听中 ${addr}` });
                        resolve({ ok: true, message: `TCP 服务端已监听 ${addr}` });
                    });
                });
            }

            if (mode === 'udp') {
                const bindPort = localPort ? core.clampInt(localPort, 0, 65535, 0) : 0;
                return new Promise((resolve) => {
                    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
                    state.udpSocket = sock;
                    sock.on('message', (msg, rinfo) => {
                        emitData('rx', `${rinfo.address}:${rinfo.port}`, msg);
                    });
                    sock.once('error', err => {
                        try { sock.close(); } catch (e) {}
                        state.udpSocket = null;
                        state.running = false;
                        state.mode = null;
                        safeSend('sock:status', { running: false, mode: null, error: err.message });
                        resolve({ ok: false, error: `UDP 绑定失败: ${err.message}` });
                    });
                    sock.bind(bindPort, safeBind || '0.0.0.0', () => {
                        try {
                            if (udpBroadcast) sock.setBroadcast(true);
                            if (multicastGroup && core.isValidIPv4(multicastGroup)) {
                                sock.addMembership(multicastGroup, safeBind);
                                state.udpMulticastGroup = multicastGroup;
                            }
                        } catch (e) {
                            try { sock.close(); } catch (_) {}
                            state.udpSocket = null;
                            return resolve({ ok: false, error: `UDP 组播/广播设置失败: ${e.message}` });
                        }
                        state.running = true;
                        state.mode = 'udp';
                        const a = sock.address();
                        const mcNote = state.udpMulticastGroup ? ` · 组播 ${state.udpMulticastGroup}` : '';
                        const msg = `UDP 已绑定 ${a.address}:${a.port}${udpBroadcast ? ' · 广播' : ''}${mcNote}`;
                        safeSend('sock:status', { running: true, mode: 'udp', boundPort: a.port, message: msg });
                        resolve({ ok: true, boundPort: a.port, message: msg });
                    });
                });
            }

            return Promise.resolve({ ok: false, error: `不支持的调试模式: ${mode}` });
        },

        send(config) {
            if (!state.running) return Promise.resolve({ ok: false, error: '请先建立连接或启动监听' });
            const { payload = '', format = 'utf8', appendNewline = 'none', targetClientId = 'all', udpHost = '', udpPort = 0 } = config || {};
            let buf;
            try {
                buf = encodePayload(payload, format, appendNewline);
            } catch (e) {
                return Promise.resolve({ ok: false, error: e.message });
            }
            if (!buf.length) return Promise.resolve({ ok: false, error: '发送内容为空' });

            if (state.mode === 'tcp-client' && state.tcpClient) {
                return new Promise((resolve) => {
                    state.tcpClient.write(buf, (err) => {
                        if (err) return resolve({ ok: false, error: err.message });
                        const peer = `${state.tcpClient.remoteAddress || ''}:${state.tcpClient.remotePort || ''}`;
                        emitData('tx', peer, buf);
                        resolve({ ok: true, bytes: buf.length });
                    });
                });
            }

            if (state.mode === 'tcp-server') {
                if (!state.clients.size) return Promise.resolve({ ok: false, error: '当前没有已连接的客户端' });
                const targets = targetClientId === 'all'
                    ? Array.from(state.clients.values())
                    : [state.clients.get(targetClientId)].filter(Boolean);
                if (!targets.length) return Promise.resolve({ ok: false, error: '目标客户端已断开' });
                for (const c of targets) {
                    try {
                        c.socket.write(buf);
                        emitData('tx', `[${c.id}] ${c.remoteAddress}:${c.remotePort}`, buf);
                    } catch (e) {}
                }
                return Promise.resolve({ ok: true, bytes: buf.length, count: targets.length });
            }

            if (state.mode === 'udp' && state.udpSocket) {
                if (!core.isValidTarget(udpHost)) return Promise.resolve({ ok: false, error: '无效的 UDP 目标地址' });
                if (!core.isValidPort(udpPort)) return Promise.resolve({ ok: false, error: '无效的 UDP 目标端口' });
                return new Promise((resolve) => {
                    state.udpSocket.send(buf, 0, buf.length, Number(udpPort), udpHost, (err) => {
                        if (err) return resolve({ ok: false, error: err.message });
                        emitData('tx', `${udpHost}:${udpPort}`, buf);
                        resolve({ ok: true, bytes: buf.length });
                    });
                });
            }

            return Promise.resolve({ ok: false, error: '当前状态不可发送' });
        },

        kickClient(clientId) {
            const c = state.clients.get(clientId);
            if (!c) return { ok: false };
            try { c.socket.destroy(); } catch (e) {}
            state.clients.delete(clientId);
            emitClients();
            return { ok: true };
        },

        resetStats,
        stop: () => stop(false),
        cleanup: () => stop(true)
    };
}

module.exports = { createSocketDebugModule };
