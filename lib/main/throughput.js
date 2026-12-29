'use strict';
const { spawn } = require('child_process');
const core = require('../core');

/**
 * 吞吐量测试模块（iPerf）。
 * 日志采用「分隔线 + 表头 + 数据行 + 汇总」的分层格式，原始数据行压缩成一条可读摘要，
 * 避免把 iperf 的逐行原始输出全部刷进界面。
 */
function createThroughputModule(ctx) {
    const { safeSend, decodeOutput, getIperfPath } = ctx;
    const state = {
        serverProcess: null,
        clientProcess: null,
        serverSession: null,
        clientSession: null
    };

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
        if (state.clientProcess) {
            if (state.clientSession) state.clientSession.manualStop = true;
            try { state.clientProcess.kill(); } catch (e) { console.warn('[Throughput] 停止客户端失败:', e.message); }
            state.clientProcess = null;
            safeSend('tp-client-status', { running: false });
            if (!silent) safeSend('tp-log', '🛑 测试已手动停止');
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
        return text;
    }

    function formatClientStart(config) {
        const { ip, port, protocol, duration, bandwidth, version, parallel } = config;
        const streams = core.clampInt(parallel, 1, 16, 1);
        const lines = [
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            '🚀 开始吞吐量测试',
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            `   目标: ${ip}:${port}` + (version === 'iperf3' ? ' (iPerf3)' : ' (iPerf2)'),
            `   协议: ${protocol.toUpperCase()}` +
                (protocol === 'udp' ? ` | 目标带宽 ${bandwidth} Mbps` : '') +
                (streams > 1 ? ` | 并行流 ${streams}` : ''),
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
            return { message: `${emoji} UDP 丢包率: ${loss}% (${lossMatch[1]}/${lossMatch[2]})`, speed: null };
        }
        if (parsed.speed !== null && session) {
            session.count += 1;
            session.sum += parsed.speed;
            if (parsed.speed > session.max) session.max = parsed.speed;
        }
        return { message: text, speed: parsed.speed !== null ? parsed.speed.toFixed(2) : null };
    }

    function formatClientClose(code, session) {
        if (!session) return code === 0 ? '✅ 测试完成' : `⚠️ 测试异常退出 (代码: ${code})`;
        const duration = Math.max(0, Math.round((Date.now() - session.startTime) / 1000));
        const lines = ['━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', '📊 测试完成'];
        if (session.count > 0) {
            const avg = session.sum / session.count;
            lines.push(`   总时长: ${duration}s  平均: ${avg.toFixed(2)} Mbps  峰值: ${session.max.toFixed(2)} Mbps`);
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

    return {
        startServer(config) {
            return new Promise((resolve) => {
                stopServer(true);
                const { port, protocol, version } = config || {};
                const iperfPath = getIperfPath(version);
                if (!iperfPath) {
                    safeSend('tp-server-status', { running: false });
                    return resolve(`❌ 错误: ${version} 未找到，请运行 npm run setup:binaries 或安装系统 iperf`);
                }
                let args;
                try { args = core.iperfServerArgs(port, protocol, version); }
                catch (e) {
                    safeSend('tp-server-status', { running: false });
                    return resolve(`❌ 错误: ${e.message}`);
                }

                let child;
                try {
                    child = spawn(iperfPath, args, { windowsHide: true });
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
                    finishStart(true, `✅ ${version === 'iperf3' ? 'iPerf3' : 'iPerf2'} 服务端已启动 · 端口 ${port} · ${protocol.toUpperCase()} · 等待客户端…`);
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
            const { ip, port, protocol, duration, version } = config || {};
            const iperfPath = getIperfPath(version);
            if (!iperfPath) {
                safeSend('tp-log', `❌ 错误: ${version} 未找到，请运行 npm run setup:binaries 或安装系统 iperf`);
                safeSend('tp-client-status', { running: false });
                return;
            }

            let args;
            try { args = core.iperfClientArgs(config); }
            catch (e) {
                safeSend('tp-log', `❌ 错误: ${e.message}`);
                safeSend('tp-client-status', { running: false });
                return;
            }

            const session = {
                role: 'client',
                protocol: protocol.toUpperCase(),
                version,
                target: `${ip}:${port}`,
                duration,
                startTime: Date.now(),
                count: 0,
                sum: 0,
                max: 0,
                manualStop: false
            };

            let child;
            try {
                child = spawn(iperfPath, args, { windowsHide: true });
            } catch (e) {
                safeSend('tp-log', `❌ 无法启动 ${version}: ${e.message}`);
                safeSend('tp-client-status', { running: false });
                return;
            }

            state.clientProcess = child;
            state.clientSession = session;
            safeSend('tp-client-status', { running: true });
            safeSend('tp-log', formatClientStart(config));

            let outputBuffer = '';
            child.stdout.on('data', data => {
                const text = decodeOutput(data);
                outputBuffer += text;
                const lines = outputBuffer.split(/\r?\n/);
                outputBuffer = lines.pop() || '';
                lines.forEach(line => {
                    const f = formatClientOutput(line, session);
                    if (f.message) safeSend('tp-log', f.message);
                    if (f.speed !== null) safeSend('tp-data', f.speed);
                });
            });
            child.stderr.on('data', data => {
                const msg = core.formatIperfError(decodeOutput(data));
                if (msg) safeSend('tp-log', msg);
            });
            child.on('error', e => {
                safeSend('tp-log', `❌ 无法启动 ${version}: ${e.message}`);
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                safeSend('tp-client-status', { running: false });
            });
            child.on('close', code => {
                if (outputBuffer.trim()) {
                    const f = formatClientOutput(outputBuffer, session);
                    if (f.message) safeSend('tp-log', f.message);
                    if (f.speed !== null) safeSend('tp-data', f.speed);
                    outputBuffer = '';
                }
                safeSend('tp-log', formatClientClose(code, session));
                if (state.clientProcess === child) {
                    state.clientProcess = null;
                    state.clientSession = null;
                }
                safeSend('tp-client-status', { running: false, code });
            });
        },

        stopClient: () => stopClient(false),
        cleanup() { stopClient(true); stopServer(true); }
    };
}

module.exports = { createThroughputModule };
