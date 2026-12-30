'use strict';
const path = require('path');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('../core');

function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const rs = fs.createReadStream(filePath);
        rs.on('data', chunk => hash.update(chunk));
        rs.on('end', () => resolve(hash.digest('hex')));
        rs.on('error', reject);
    });
}

/**
 * 将拖拽或选择的混合文件/目录列表递归展开为文件条目列表（限制最大文件数防误拖根目录）。
 */
function expandPathsToFiles(rawPaths, maxFiles = 200) {
    const out = [];
    const seen = new Set();

    function walk(p, depth) {
        if (out.length >= maxFiles || depth > 8) return;
        let st;
        try { st = fs.statSync(p); } catch (e) { return; }
        const abs = path.resolve(p);
        if (st.isFile()) {
            if (seen.has(abs)) return;
            seen.add(abs);
            out.push({ path: abs, name: path.basename(abs), size: st.size });
        } else if (st.isDirectory()) {
            let entries;
            try { entries = fs.readdirSync(abs); } catch (e) { return; }
            for (const name of entries) {
                if (out.length >= maxFiles) break;
                walk(path.join(abs, name), depth + 1);
            }
        }
    }

    for (const item of (rawPaths || [])) {
        const p = typeof item === 'string' ? item : (item && item.path);
        if (p) walk(p, 0);
    }
    return out;
}

function createTransferModule(ctx) {
    const { safeSend, decodeOutput, getHruftPath, isWin, storage } = ctx;
    const state = {
        hruftProcesses: new Map(),
        tcpServer: null,
        tcpSockets: new Set(),
        activeSendCancel: null,
        sendQueueRunning: false,
        sendQueueCancelled: false,
        currentProtocol: 'hruft',
        serverRunning: false,
        serverRunId: 0,
        recvRestartTimer: null,
        pendingConfirms: new Map()
    };

    function recordHistory(entry) {
        if (!storage || typeof storage.appendTransferHistory !== 'function') return;
        try {
            const saved = storage.appendTransferHistory(entry);
            safeSend('transfer-history-updated', saved);
        } catch (e) {
            console.warn('[FileTransfer] 持久化传输记录失败:', e.message);
        }
    }

    function spawnOptions(hruftPath) {
        const opts = { cwd: path.dirname(hruftPath), windowsHide: true };
        if (isWin) opts.env = { ...process.env, CHCP: '65001' };
        return opts;
    }

    function lineSplit(buffer, chunk) {
        buffer.value += decodeOutput(chunk);
        const lines = buffer.value.split(/\r\n|\n|\r/);
        buffer.value = lines.pop() || '';
        return lines;
    }

    function killProcessGracefully(p) {
        try {
            p.kill('SIGTERM');
            const timer = setTimeout(() => {
                try { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); } catch (e) {}
            }, 2000);
            if (typeof timer.unref === 'function') timer.unref();
        } catch (e) { console.warn('[FileTransfer] 停止进程失败:', e.message); }
    }

    function rejectAllPendingConfirms() {
        for (const [reqId, pending] of Array.from(state.pendingConfirms.entries())) {
            clearTimeout(pending.timer);
            pending.resolve({ accept: false, reason: '接收服务已停止' });
            state.pendingConfirms.delete(reqId);
        }
    }

    function stopServer(silent = false) {
        const wasRunning = state.serverRunning || state.tcpServer !== null;
        state.serverRunId += 1;
        rejectAllPendingConfirms();
        if (state.recvRestartTimer) {
            clearTimeout(state.recvRestartTimer);
            state.recvRestartTimer = null;
        }
        for (const [id, p] of Array.from(state.hruftProcesses.entries())) {
            if (id.startsWith('recv-')) {
                p.__manualStop = true;
                killProcessGracefully(p);
                state.hruftProcesses.delete(id);
            }
        }
        if (state.tcpServer) {
            try { state.tcpServer.close(); } catch (e) {}
            state.tcpServer = null;
        }
        for (const s of Array.from(state.tcpSockets)) {
            if (s.__isServerSocket) {
                try { s.destroy(); } catch (e) {}
                state.tcpSockets.delete(s);
            }
        }
        state.serverRunning = false;
        safeSend('transfer-server-status', { running: false });
        if (wasRunning && !silent) safeSend('transfer-log', '🛑 接收服务已停止');
    }

    function stopAllTransfers() {
        state.sendQueueCancelled = true;
        if (state.activeSendCancel) {
            try { state.activeSendCancel(); } catch (e) {}
            state.activeSendCancel = null;
        }
        for (const [id, p] of Array.from(state.hruftProcesses.entries())) {
            p.__manualStop = true;
            killProcessGracefully(p);
            state.hruftProcesses.delete(id);
        }
        for (const s of Array.from(state.tcpSockets)) {
            try { s.destroy(); } catch (e) {}
            state.tcpSockets.delete(s);
        }
        stopServer(true);
    }

    const mod = {
        get hruftProcesses() { return state.hruftProcesses; },
        get tcpServer() { return state.tcpServer; },
        expandPathsToFiles,

        async selectSavePath(dialog, mainWindowRef) {
            const { filePaths } = await dialog.showOpenDialog(mainWindowRef.current, { properties: ['openDirectory'] });
            return filePaths[0] || null;
        },

        async selectSendFile(dialog, mainWindowRef, multi) {
            const opts = multi ? { properties: ['openFile', 'multiSelections'] } : { properties: ['openFile'] };
            const { filePaths } = await dialog.showOpenDialog(mainWindowRef.current, opts);
            if (!filePaths.length) return multi ? [] : null;
            const list = expandPathsToFiles(filePaths);
            return multi ? list : (list[0] || null);
        },

        async selectSendFolder(dialog, mainWindowRef) {
            const { filePaths } = await dialog.showOpenDialog(mainWindowRef.current, { properties: ['openDirectory', 'multiSelections'] });
            if (!filePaths.length) return [];
            return expandPathsToFiles(filePaths);
        },

        confirmReceive(reqId, accept, policy) {
            const pending = state.pendingConfirms.get(reqId);
            if (!pending) return { ok: false, error: '确认请求已过期' };
            clearTimeout(pending.timer);
            state.pendingConfirms.delete(reqId);
            pending.resolve({ accept: Boolean(accept), policy });
            return { ok: true };
        },

        snapshotFile(filePath) {
            try { return fs.statSync(filePath); }
            catch (e) { safeSend('file-send-error', { error: `无法读取文件: ${e.message}` }); return null; }
        },

        async send(config) {
            const { ip, port, filePath, files, protocol, udtConfig, fastStart } = config || {};
            const rawList = files && files.length ? files : (filePath ? [{ path: filePath }] : []);
            const list = expandPathsToFiles(rawList);
            if (!list.length) {
                safeSend('file-send-error', { error: '未选择有效文件' });
                safeSend('file-send-queue', { active: false, currentIndex: 0, totalCount: 0, fileName: '' });
                return;
            }
            if (!core.isValidTarget(ip)) {
                safeSend('file-send-error', { error: '无效的目标地址' });
                safeSend('file-send-queue', { active: false, currentIndex: 0, totalCount: 0, fileName: '' });
                return;
            }
            if (!core.isValidPort(port)) {
                safeSend('file-send-error', { error: '无效的端口号' });
                safeSend('file-send-queue', { active: false, currentIndex: 0, totalCount: 0, fileName: '' });
                return;
            }
            if (state.sendQueueRunning) {
                safeSend('transfer-log', '⚠️ 当前已有发送任务正在进行，请等待完成或先取消');
                return;
            }

            state.sendQueueRunning = true;
            state.sendQueueCancelled = false;
            const totalCount = list.length;

            try {
                for (let i = 0; i < totalCount; i++) {
                    if (state.sendQueueCancelled) break;
                    const item = list[i];
                    const name = path.basename(item.path);
                    safeSend('file-send-queue', {
                        active: true,
                        currentIndex: i + 1,
                        totalCount,
                        fileName: name
                    });
                    if (totalCount > 1) {
                        safeSend('transfer-log', `━━━ 队列任务 (${i + 1}/${totalCount}): ${name} ━━━`);
                    }
                    if (protocol === 'tcp') {
                        await mod.sendTcp(ip, port, item.path);
                    } else {
                        const attemptStart = Date.now();
                        let ok = await mod.sendHruft(ip, port, item.path, udtConfig, fastStart, i > 0);
                        // 多文件连续发送时，若接收端仍在短暂重绑端口，自动重试一次握手
                        if (!ok && i > 0 && !state.sendQueueCancelled && (Date.now() - attemptStart) < 3500) {
                            safeSend('transfer-log', `🔄 接收端正在就绪，等待重试发送 ${name}...`);
                            await new Promise(r => setTimeout(r, 450));
                            if (!state.sendQueueCancelled) {
                                ok = await mod.sendHruft(ip, port, item.path, udtConfig, fastStart, false);
                            }
                        }
                        if (i + 1 < totalCount && !state.sendQueueCancelled) {
                            await new Promise(r => setTimeout(r, 320));
                        }
                    }
                }
            } finally {
                state.sendQueueRunning = false;
                state.activeSendCancel = null;
                safeSend('file-send-queue', { active: false, currentIndex: 0, totalCount: 0, fileName: '' });
            }
        },

        sendHruft(ip, port, filePath, udtConfig, fastStart, suppressRetryError = false) {
            return new Promise((resolve) => {
                const hruft = getHruftPath();
                if (!hruft.path) {
                    safeSend('transfer-log', '❌ HRUFT 可执行文件未找到');
                    safeSend('file-send-error', { error: 'HRUFT executable not found' });
                    return resolve(false);
                }
                const before = mod.snapshotFile(filePath);
                if (!before) return resolve(false);
                const fileName = path.basename(filePath);
                const transferId = `send-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                const absoluteFilePath = path.resolve(filePath);

                let args;
                try { args = core.hruftSendArgs(ip, port, absoluteFilePath, udtConfig, fastStart); }
                catch (e) {
                    safeSend('transfer-log', `❌ ${e.message}`);
                    safeSend('file-send-error', { error: e.message });
                    return resolve(false);
                }

                safeSend('transfer-log', `📤 [HRUFT] 发送 ${fileName} (${core.formatFileSize(before.size)}) → ${ip}:${port}${fastStart ? ' · fast-start' : ''}`);
                safeSend('file-send-start', { transferId, fileName, fileSize: before.size, hash: '计算中(BLAKE3)...' });

                let child;
                try {
                    child = spawn(hruft.path, args, spawnOptions(hruft.path));
                } catch (err) {
                    safeSend('transfer-log', `❌ HRUFT 启动失败: ${err.message}`);
                    safeSend('file-send-error', { error: err.message });
                    return resolve(false);
                }

                state.hruftProcesses.set(transferId, child);
                state.activeSendCancel = () => {
                    child.__manualStop = true;
                    killProcessGracefully(child);
                };

                const sendContext = {
                    mode: 'send',
                    fileName,
                    filePath: absoluteFilePath,
                    ip,
                    port,
                    totalBytes: before.size,
                    startTime: Date.now(),
                    jsonCompleted: false,
                    jsonExtractor: core.createJsonBlockExtractor()
                };
                const stdout = { value: '' };
                const stderr = { value: '' };
                let lastErrText = '';
                let finished = false;
                const done = (ok) => {
                    if (finished) return;
                    finished = true;
                    state.hruftProcesses.delete(transferId);
                    resolve(ok);
                };

                child.stdout.on('data', (data) => {
                    lineSplit(stdout, data).forEach(line => {
                        if (line.trim()) mod.parseHruftOutput(line, sendContext);
                    });
                });
                child.stderr.on('data', (data) => {
                    lineSplit(stderr, data).forEach(line => {
                        const t = line.trim();
                        if (t) {
                            lastErrText = t;
                            safeSend('transfer-log', `[HRUFT] ${t}`);
                        }
                    });
                });
                child.on('close', (code) => {
                    if (stdout.value.trim()) {
                        mod.parseHruftOutput(stdout.value, sendContext);
                        stdout.value = '';
                    }
                    if (child.__manualStop) {
                        safeSend('transfer-log', `🛑 发送已取消: ${fileName}`);
                        safeSend('file-send-error', { error: '用户已取消传输', fileName });
                        recordHistory({
                            direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                            ip, port, protocol: 'HRUFT', ok: false, resultText: '已取消', error: '用户已取消传输'
                        });
                        return done(false);
                    }
                    if (code === 0) {
                        const after = mod.snapshotFile(filePath);
                        if (after && after.size !== before.size) {
                            safeSend('transfer-log', `⚠️ 发送期间文件大小变化 (${before.size} → ${after.size} B)，接收端可能不完整`);
                        }
                        if (!sendContext.jsonCompleted) {
                            const duration = (Date.now() - sendContext.startTime) / 1000;
                            const avgMbps = duration > 0 ? (before.size * 8) / duration / 1e6 : 0;
                            const payload = {
                                fileName, fileSize: before.size, filePath: absoluteFilePath,
                                ip, port, match: true, duration,
                                protocol: 'HRUFT', averageSpeed: avgMbps, maxSpeed: avgMbps,
                                networkQuality: 'unknown'
                            };
                            safeSend('file-send-complete', payload);
                            recordHistory({
                                direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                                ip, port, protocol: 'HRUFT', speedMbps: avgMbps, duration, ok: true, resultText: 'BLAKE3 通过'
                            });
                            safeSend('transfer-log', `✅ 发送完成: ${fileName} · ${core.formatFileSize(before.size)} · ${duration.toFixed(2)}s`);
                        }
                        done(true);
                    } else {
                        const errMsg = lastErrText || `HRUFT 进程退出码: ${code}`;
                        if (!suppressRetryError) {
                            safeSend('transfer-log', `❌ ${errMsg}`);
                            safeSend('file-send-error', { error: errMsg, fileName });
                            recordHistory({
                                direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                                ip, port, protocol: 'HRUFT', ok: false, resultText: '发送失败', error: errMsg
                            });
                        }
                        done(false);
                    }
                });
                child.on('error', (err) => {
                    safeSend('transfer-log', `❌ HRUFT 启动失败: ${err.message}`);
                    safeSend('file-send-error', { error: err.message, fileName });
                    recordHistory({
                        direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                        ip, port, protocol: 'HRUFT', ok: false, resultText: '启动失败', error: err.message
                    });
                    done(false);
                });
            });
        },

        startServer(config) {
            return new Promise((resolve) => {
                stopServer(true);
                const { port, savePath, protocol, udtConfig, conflictPolicy = 'rename', requireConfirm = false, confirmTimeoutMs } = config || {};
                if (!core.isValidPort(port)) {
                    safeSend('transfer-server-status', { running: false });
                    return resolve('❌ 无效的监听端口');
                }
                if (typeof savePath !== 'string' || !savePath.trim()) {
                    safeSend('transfer-server-status', { running: false });
                    return resolve('❌ 请先选择有效的保存目录');
                }
                const absoluteSavePath = path.resolve(savePath);
                try {
                    const st = fs.statSync(absoluteSavePath);
                    if (!st.isDirectory()) {
                        safeSend('transfer-server-status', { running: false });
                        return resolve('❌ 所选保存路径不是有效目录');
                    }
                } catch (e) {
                    safeSend('transfer-server-status', { running: false });
                    return resolve(`❌ 保存目录不可访问: ${e.message}`);
                }

                state.currentProtocol = protocol;
                const currentServerRunId = state.serverRunId;

                if (protocol === 'hruft') {
                    const hruft = getHruftPath();
                    if (!hruft.path) {
                        safeSend('transfer-server-status', { running: false });
                        return resolve('❌ HRUFT 可执行文件未找到');
                    }
                    let args;
                    try { args = core.hruftRecvArgs(port, absoluteSavePath, udtConfig); }
                    catch (e) {
                        safeSend('transfer-server-status', { running: false });
                        return resolve(`❌ ${e.message}`);
                    }

                    const procKey = `recv-${port}`;
                    let initialSettled = false;

                    const spawnHruftReceiver = (isRestart) => {
                        if (state.serverRunId !== currentServerRunId) return;
                        let child;
                        try {
                            child = spawn(hruft.path, args, spawnOptions(hruft.path));
                        } catch (err) {
                            state.serverRunning = false;
                            safeSend('transfer-server-status', { running: false });
                            if (!initialSettled) {
                                initialSettled = true;
                                resolve(`❌ HRUFT 启动失败: ${err.message}`);
                            }
                            return;
                        }

                        state.hruftProcesses.set(procKey, child);
                        const receiveContext = {
                            mode: 'receive',
                            fileName: '等待文件...',
                            savePath: absoluteSavePath,
                            port,
                            totalBytes: 0,
                            startTime: Date.now(),
                            jsonExtractor: core.createJsonBlockExtractor()
                        };
                        const stdout = { value: '' };
                        const stderr = { value: '' };
                        let lastErr = '';
                        let startTimer = null;

                        const finishInitial = (ok, msg) => {
                            if (initialSettled) return;
                            initialSettled = true;
                            if (startTimer) clearTimeout(startTimer);
                            state.serverRunning = ok;
                            safeSend('transfer-server-status', { running: ok });
                            resolve(msg);
                        };

                        if (!isRestart) {
                            startTimer = setTimeout(() => {
                                const mssHint = udtConfig && udtConfig.packetSize ? ` · MSS ${udtConfig.packetSize}` : '';
                                finishInitial(true, `✅ HRUFT Pro (BLAKE3) 持续接收服务已启动 · 端口 ${port}${mssHint} · 保存到 ${absoluteSavePath}`);
                            }, 180);
                        }

                        child.stdout.on('data', data => {
                            lineSplit(stdout, data).forEach(line => {
                                if (line.trim()) mod.parseHruftOutput(line, receiveContext);
                            });
                        });
                        child.stderr.on('data', data => {
                            lineSplit(stderr, data).forEach(line => {
                                const t = line.trim();
                                if (t) {
                                    lastErr = t;
                                    safeSend('transfer-log', `[HRUFT] ${t}`);
                                }
                            });
                        });
                        child.on('close', code => {
                            if (stdout.value.trim()) {
                                mod.parseHruftOutput(stdout.value, receiveContext);
                                stdout.value = '';
                            }
                            if (state.hruftProcesses.get(procKey) === child) {
                                state.hruftProcesses.delete(procKey);
                            }
                            if (!initialSettled) {
                                finishInitial(false, `❌ HRUFT 接收服务启动失败: ${lastErr || `退出码 ${code}`}`);
                                return;
                            }
                            if (child.__manualStop || state.serverRunId !== currentServerRunId) return;

                            // HRUFT recv 单文件收完后会以 code 0 退出；自动重新监听以支持连续与批量接收
                            if (code === 0 && state.serverRunning) {
                                state.recvRestartTimer = setTimeout(() => {
                                    state.recvRestartTimer = null;
                                    if (state.serverRunning && state.serverRunId === currentServerRunId) {
                                        spawnHruftReceiver(true);
                                    }
                                }, 60);
                                return;
                            }
                            state.serverRunning = false;
                            safeSend('transfer-server-status', { running: false });
                            safeSend('transfer-log', `⚠️ HRUFT 服务已停止 (code: ${code})`);
                        });
                        child.on('error', err => {
                            if (state.hruftProcesses.get(procKey) === child) {
                                state.hruftProcesses.delete(procKey);
                            }
                            state.serverRunning = false;
                            safeSend('transfer-log', `❌ HRUFT 启动失败: ${err.message}`);
                            safeSend('file-transfer-error', { error: err.message });
                            if (!initialSettled) {
                                finishInitial(false, `❌ HRUFT 启动失败: ${err.message}`);
                            } else {
                                safeSend('transfer-server-status', { running: false });
                            }
                        });
                    };

                    spawnHruftReceiver(false);
                } else {
                    mod.startTcpServer(port, absoluteSavePath, { conflictPolicy, requireConfirm, confirmTimeoutMs }).then(resolve);
                }
            });
        },

        stopServer: () => stopServer(false),

        parseHruftOutput(rawLine, context) {
            const line = String(rawLine ?? '').trim();
            if (!line) return;

            if (!context.jsonExtractor) context.jsonExtractor = core.createJsonBlockExtractor();
            const extracted = context.jsonExtractor.feed(line);
            if (extracted.type === 'buffering') return;
            if (extracted.type === 'json') {
                mod.handleHruftJson(extracted.data, context);
                return;
            }

            if (/^===\s*(?:Transfer Summary|Receiver Report)\s*===$/i.test(line)) return;

            const fileMatch = line.match(/(?:Receiving file:|Sending(?:\s+file:)?)\s*(.+?)\s*\(([\d.]+)\s*([KMGT]?B)\)/i);
            if (fileMatch) {
                const name = fileMatch[1].trim();
                const size = core.toBytes(fileMatch[2], fileMatch[3]);
                context.fileName = name;
                context.totalBytes = size;
                context.startTime = Date.now();
                if (context.mode === 'receive') {
                    safeSend('file-transfer-start', { fileName: name, fileSize: size });
                }
                safeSend('transfer-log', `📁 ${context.mode === 'send' ? '发送' : '接收'} ${name} (${fileMatch[2]} ${fileMatch[3].toUpperCase()})`);
                return;
            }

            if (line.startsWith('[Progress]') || line.startsWith('Progress')) {
                const p = core.parseProgressLine(line);
                if (p) {
                    if (p.totalBytes > 0) context.totalBytes = p.totalBytes;
                    if (!context.totalBytes) return;
                    const payload = {
                        fileName: context.fileName,
                        progress: p.percent,
                        received: context.mode === 'receive' ? p.currentBytes : 0,
                        sent: context.mode === 'send' ? p.currentBytes : 0,
                        total: context.totalBytes,
                        speed: p.speedMbps > 0 ? p.speedMbps / 8 : 0,
                        remainingBytes: Math.max(0, context.totalBytes - p.currentBytes),
                        elapsedSeconds: (Date.now() - (context.startTime || Date.now())) / 1000
                    };
                    safeSend(context.mode === 'receive' ? 'file-transfer-progress' : 'file-send-progress', payload);
                    return;
                }
            }
            if (line.includes('Connecting to') || line.includes('Listening on')) { safeSend('transfer-log', `🔗 ${line}`); return; }
            if (line.includes('[INFO]')) { safeSend('transfer-log', `ℹ️ ${line.replace(/\[INFO\]\s*/, '').trim()}`); return; }
            if (line.includes('[ERROR]')) { safeSend('transfer-log', `❌ ${line.replace(/\[ERROR\]\s*/, '').trim()}`); return; }
            if (line.includes('[WARNING]')) { safeSend('transfer-log', `⚠️ ${line.replace(/\[WARNING\]\s*/, '').trim()}`); return; }
            safeSend('transfer-log', `📝 ${line}`);
        },

        handleHruftJson(json, context) {
            const isSend = context.mode === 'send';
            if (json && json.meta) {
                const meta = json.meta;
                const hashOk = meta.hash_match !== undefined ? Boolean(meta.hash_match) : true;
                const avgMbps = Number(meta.avg_speed_mbps ?? json.throughput?.avg_mbps ?? 0);
                const durationSec = Number(meta.duration_sec ?? 0);
                const rttMs = json.latency?.rtt_ms;
                const lossRatio = json.reliability?.recv_loss_ratio ?? json.reliability?.retrans_ratio;
                const health = json.analysis?.network_health || json.network_health || 'unknown';
                const advice = Array.isArray(json.analysis?.advice) ? json.analysis.advice : [];

                const resolvedName = meta.filename || context.fileName || '未知文件';
                const savedPath = !isSend && context.savePath && resolvedName !== '未知文件'
                    ? path.join(context.savePath, core.safeFileName(resolvedName))
                    : undefined;

                const completeData = {
                    fileName: resolvedName,
                    fileSize: meta.filesize ?? context.totalBytes ?? 0,
                    filePath: isSend ? context.filePath : undefined,
                    savedPath,
                    ip: context.ip || '',
                    port: context.port || 0,
                    sourceHash: meta.remote_hash || 'N/A',
                    receivedHash: meta.local_hash || 'N/A',
                    sourceMD5: meta.remote_hash || 'N/A',
                    receivedMD5: meta.local_hash || 'N/A',
                    match: hashOk,
                    duration: durationSec,
                    protocol: 'HRUFT',
                    stats: json,
                    averageSpeed: avgMbps,
                    maxSpeed: json.max_speed_mbps || avgMbps,
                    rttMs: Number.isFinite(rttMs) ? rttMs : null,
                    lossRatio: Number.isFinite(lossRatio) ? lossRatio : null,
                    networkQuality: health,
                    advice
                };
                context.jsonCompleted = true;
                safeSend(isSend ? 'file-send-complete' : 'file-transfer-complete', completeData);
                recordHistory({
                    direction: isSend ? '发送' : '接收',
                    fileName: resolvedName,
                    fileSize: completeData.fileSize,
                    filePath: isSend ? (context.filePath || '') : '',
                    savedPath: savedPath || '',
                    ip: context.ip || '',
                    port: context.port || 0,
                    protocol: 'HRUFT',
                    speedMbps: avgMbps,
                    duration: durationSec,
                    ok: hashOk,
                    resultText: hashOk ? 'BLAKE3 通过' : 'BLAKE3 校验失败',
                    error: hashOk ? '' : '哈希校验失败'
                });

                const durStr = durationSec >= 1 ? `${durationSec.toFixed(2)}s` : `${(durationSec * 1000).toFixed(0)}ms`;
                const summaryParts = [
                    `${completeData.fileName}`,
                    core.formatFileSize(completeData.fileSize),
                    durStr,
                    `平均 ${avgMbps.toFixed(2)} Mbps`
                ];
                if (Number.isFinite(rttMs)) summaryParts.push(`RTT ${rttMs.toFixed(1)} ms`);
                if (Number.isFinite(lossRatio)) summaryParts.push(`丢包 ${(lossRatio * 100).toFixed(2)}%`);

                safeSend('transfer-log', `✅ 传输完成: ${summaryParts.join(' · ')}`);
                safeSend('transfer-log', hashOk
                    ? '✅ 哈希校验通过 (BLAKE3)'
                    : '❌ 哈希校验失败 — 接收端已删除损坏的 .part 文件，请重新传输');
                if (health && health !== 'unknown') {
                    safeSend('transfer-log', `🌐 网络健康度: ${health}`);
                }
                if (advice.length) {
                    safeSend('transfer-log', `💡 建议: ${advice.join('；')}`);
                }
                return;
            }
            if (json && json.type === 'progress') {
                safeSend(isSend ? 'file-send-progress' : 'file-transfer-progress', {
                    fileName: context.fileName,
                    progress: json.percent || 0,
                    sent: isSend ? (json.current || 0) : 0,
                    received: !isSend ? (json.current || 0) : 0,
                    total: json.total || 1,
                    speed: (json.speed_mbps || 0) / 8,
                    remainingBytes: json.remaining_bytes || 0,
                    elapsedSeconds: json.elapsed_seconds || 0
                });
                return;
            }
            safeSend('transfer-log', `[JSON] ${JSON.stringify(json)}`);
        },

        startTcpServer(port, savePath, opts = {}) {
            const defaultPolicy = ['rename', 'skip', 'overwrite'].includes(opts.conflictPolicy)
                ? opts.conflictPolicy
                : 'rename';
            const requireConfirm = Boolean(opts.requireConfirm);
            const confirmTimeoutMs = core.clampInt(opts.confirmTimeoutMs, 50, 300000, 60000);
            const makeWriteStream = typeof ctx.createWriteStream === 'function'
                ? ctx.createWriteStream
                : (p, options) => fs.createWriteStream(p, options);

            return new Promise((resolve) => {
                const listenPort = core.clampInt(port, 1, 65535, 5202);
                // allowHalfOpen: true 允许发送端发完数据后 half-close (FIN)，接收端校验完落盘再回写应用层 ACK
                const server = net.createServer({ allowHalfOpen: true }, socket => {
                    socket.__isServerSocket = true;
                    state.tcpSockets.add(socket);

                    const parser = core.createMetadataParser();
                    let requestedName = `recv_${Date.now()}.bin`;
                    let effectivePolicy = defaultPolicy;
                    let partPath = '';
                    let fileSize = 0;
                    let expectedSha256 = null;
                    let negotiatedProtocolVersion = core.TCP_PROTOCOL_VERSION;
                    let received = 0;
                    let writeStream = null;
                    let hash = null;
                    let terminal = false;       // 仅在最终失败或真正落盘提交成功后置 true
                    let committing = false;     // 正在等待写流刷盘与原子提交，期间 I/O 错误仍必须中止提交
                    let ioFailed = false;
                    let streamFinished = false;
                    let awaitingConfirm = false;
                    let pendingConfirmReqId = null;
                    let bufferedAfterMeta = [];
                    let senderHalfClosed = false;
                    const startTime = Date.now();
                    let lastProgressTime = startTime;
                    let lastBytes = 0;

                    const cleanupSocket = () => { state.tcpSockets.delete(socket); };

                    const clearPendingConfirm = () => {
                        if (!pendingConfirmReqId) return;
                        const entry = state.pendingConfirms.get(pendingConfirmReqId);
                        if (entry) {
                            clearTimeout(entry.timer);
                            state.pendingConfirms.delete(pendingConfirmReqId);
                        }
                        pendingConfirmReqId = null;
                    };

                    const sendAckAndEnd = (payload) => {
                        try {
                            if (!socket.destroyed && socket.writable) {
                                socket.end(core.createTransferAck({
                                    protocolVersion: core.TCP_PROTOCOL_VERSION,
                                    negotiatedVersion: negotiatedProtocolVersion,
                                    ...(payload || {})
                                }), () => {
                                    const t = setTimeout(() => {
                                        if (!socket.destroyed) {
                                            try { socket.destroy(); } catch (_) {}
                                        }
                                    }, 250);
                                    if (typeof t.unref === 'function') t.unref();
                                });
                                return;
                            }
                        } catch (e) {}
                        try { socket.destroy(); } catch (e) {}
                    };

                    const removePartFile = () => {
                        if (partPath) {
                            const p = partPath;
                            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
                        }
                    };

                    const emitProgress = (force) => {
                        if (fileSize <= 0) return;
                        const now = Date.now();
                        const dtMs = now - lastProgressTime;
                        if (!force && dtMs < 100) return;
                        const elapsed = (now - startTime) / 1000;
                        const speed = dtMs > 0 ? ((received - lastBytes) / (dtMs / 1000)) / (1024 * 1024) : 0;
                        safeSend('file-transfer-progress', {
                            fileName: requestedName,
                            progress: Math.min(100, (received / fileSize) * 100),
                            received,
                            total: fileSize,
                            speed: Math.max(0, speed),
                            remainingBytes: Math.max(0, fileSize - received),
                            elapsedSeconds: elapsed
                        });
                        lastProgressTime = now;
                        lastBytes = received;
                    };

                    const failIncomplete = (reason, code = 'ERROR', sendAck = true) => {
                        if (terminal) return;
                        terminal = true;
                        committing = false;
                        awaitingConfirm = false;
                        clearPendingConfirm();
                        try { socket.pause(); } catch (e) {}
                        if (writeStream) {
                            const ws = writeStream;
                            writeStream = null;
                            ws.once('close', removePartFile);
                            try { ws.destroy(); } catch (e) {}
                        }
                        removePartFile();
                        if (sendAck) {
                            sendAckAndEnd({ ok: false, code, message: reason });
                        } else {
                            try { socket.destroy(); } catch (e) {}
                        }
                        safeSend('transfer-log', `❌ TCP 接收失败 (${requestedName}): ${reason}`);
                        safeSend('file-transfer-error', { error: reason, code, fileName: requestedName });
                        recordHistory({
                            direction: '接收', fileName: requestedName, fileSize, port: listenPort,
                            protocol: 'TCP', ok: false,
                            resultText: code === 'SKIPPED' ? '已跳过' : (code === 'PROTOCOL_UNSUPPORTED' ? '协议不兼容' : '接收失败'),
                            error: reason
                        });
                    };

                    const writePayload = (payload) => {
                        if (!payload || !payload.length || terminal || committing || ioFailed) return;
                        received += payload.length;
                        // P0-② 严格校验：一旦超过声明字节数立即中止并清理临时文件
                        if (received > fileSize) {
                            failIncomplete(`接收字节数 (${received} B) 超出元数据声明大小 (${fileSize} B)`, 'SIZE_EXCEEDED', true);
                            return;
                        }
                        if (hash) hash.update(payload);
                        if (writeStream) {
                            try {
                                const canContinue = writeStream.write(payload);
                                if (!canContinue && !terminal && !ioFailed) {
                                    socket.pause();
                                    writeStream.once('drain', () => {
                                        if (!socket.destroyed && !terminal && !committing && !ioFailed && !awaitingConfirm) {
                                            socket.resume();
                                        }
                                    });
                                }
                            } catch (e) {
                                ioFailed = true;
                                failIncomplete(`写入临时文件失败: ${e.message}`, e && e.code ? e.code : 'IO_ERROR', true);
                                return;
                            }
                        }
                        emitProgress(false);
                    };

                    const complete = () => {
                        if (terminal || committing) return;
                        if (awaitingConfirm) {
                            senderHalfClosed = true;
                            return;
                        }
                        if (ioFailed) return;
                        if (!parser.done) return failIncomplete('未收到有效文件元数据', 'BAD_META', true);
                        // P0-② 严格长度相等（覆盖声明 3 字节发 10 字节、声明 0 字节发 5 字节及断传）
                        if (received !== fileSize) {
                            const msg = received < fileSize
                                ? `传输中断，仅收到 ${core.formatFileSize(received)} / ${core.formatFileSize(fileSize)}`
                                : `接收字节数 (${received} B) 与声明大小 (${fileSize} B) 不一致`;
                            return failIncomplete(msg, 'SIZE_MISMATCH', true);
                        }

                        const actualSha256 = hash ? hash.digest('hex') : '';
                        if (expectedSha256 && actualSha256 !== expectedSha256) {
                            return failIncomplete('SHA-256 完整性校验失败，临时文件已删除', 'HASH_MISMATCH', true);
                        }

                        // P0-1 修复：绝不提前置 terminal=true；必须等待写流真正 finish 且无任何 I/O 错误后才允许原子提交与回传成功 ACK
                        committing = true;
                        const hadWriteStream = Boolean(writeStream);

                        const commitFile = () => {
                            if (terminal) {
                                removePartFile();
                                return;
                            }
                            if (ioFailed || (hadWriteStream && !streamFinished)) {
                                failIncomplete('磁盘写入未正常完成（可能磁盘空间不足或发生 I/O 错误），已保留原有文件', 'IO_ERROR', true);
                                return;
                            }

                            let finalName = requestedName;
                            let finalPath = path.join(savePath, finalName);
                            try {
                                if (!partPath || !fs.existsSync(partPath)) {
                                    failIncomplete('临时文件丢失，已中止落盘提交', 'IO_ERROR', true);
                                    return;
                                }
                                // 落盘前再核验一次磁盘实际字节数，彻底防止静默截断覆盖原文件
                                const partStat = fs.statSync(partPath);
                                if (partStat.size !== fileSize) {
                                    failIncomplete(`临时文件落盘大小异常 (${partStat.size} B ≠ 声明 ${fileSize} B)，已中止提交并保留原有文件`, 'DISK_SIZE_MISMATCH', true);
                                    return;
                                }
                                if (effectivePolicy === 'skip' && fs.existsSync(finalPath)) {
                                    failIncomplete('目标文件已存在，已按策略跳过', 'SKIPPED', true);
                                    return;
                                }
                                if (effectivePolicy === 'rename') {
                                    finalName = core.resolveUniqueFileName(requestedName, (n) => fs.existsSync(path.join(savePath, n)));
                                    finalPath = path.join(savePath, finalName);
                                }
                                // 原子提交 .part -> 目标路径（失败前原文件绝不被覆盖或删除）
                                fs.renameSync(partPath, finalPath);
                                partPath = '';
                            } catch (e) {
                                failIncomplete(`落盘提交失败: ${e.message}`, e && e.code ? e.code : 'COMMIT_ERROR', true);
                                return;
                            }

                            terminal = true;
                            committing = false;
                            const elapsed = (Date.now() - startTime) / 1000;
                            const avg = elapsed > 0 ? (received / elapsed) / (1024 * 1024) : 0;
                            const avgMbps = avg * 8;
                            safeSend('file-transfer-progress', {
                                fileName: finalName,
                                progress: 100, received, total: fileSize || received,
                                speed: 0, remainingBytes: 0, elapsedSeconds: elapsed
                            });
                            sendAckAndEnd({
                                ok: true,
                                fileName: finalName,
                                savedBytes: received,
                                sha256: actualSha256
                            });
                            safeSend('file-transfer-complete', {
                                fileName: finalName, fileSize: received,
                                savedPath: finalPath,
                                sourceHash: expectedSha256 || 'N/A',
                                receivedHash: actualSha256 || 'N/A',
                                match: true,
                                protocolVersion: negotiatedProtocolVersion,
                                duration: elapsed, protocol: 'TCP',
                                stats: { transfer: { bytes: received, time: elapsed } },
                                averageSpeed: avgMbps, maxSpeed: avgMbps, networkQuality: 'unknown'
                            });
                            recordHistory({
                                direction: '接收', fileName: finalName, fileSize: received, savedPath: finalPath,
                                port: listenPort, protocol: 'TCP', speedMbps: avgMbps, duration: elapsed,
                                ok: true, resultText: expectedSha256 ? 'SHA-256 通过' : '校验完成'
                            });
                            const renameNote = finalName !== requestedName ? ` (重命名为 ${finalName})` : '';
                            safeSend('transfer-log', `✅ TCP 接收完成: ${requestedName}${renameNote} (${core.formatFileSize(received)}) · ${elapsed.toFixed(2)}s · 平均 ${avgMbps.toFixed(2)} Mbps`);
                        };

                        if (writeStream) {
                            const ws = writeStream;
                            writeStream = null;
                            ws.once('close', commitFile);
                            try {
                                ws.end();
                            } catch (e) {
                                ioFailed = true;
                                failIncomplete(`刷盘关闭失败: ${e.message}`, e && e.code ? e.code : 'IO_ERROR', true);
                            }
                        } else {
                            commitFile();
                        }
                    };

                    const beginReceivingAfterMeta = () => {
                        const targetExists = fs.existsSync(path.join(savePath, requestedName));
                        if (effectivePolicy === 'skip' && targetExists) {
                            failIncomplete('目标文件已存在，已按策略跳过', 'SKIPPED', true);
                            return;
                        }
                        partPath = path.join(savePath, `.ntt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.part`);
                        hash = crypto.createHash('sha256');
                        try {
                            writeStream = makeWriteStream(partPath, { highWaterMark: 256 * 1024 });
                        } catch (e) {
                            ioFailed = true;
                            failIncomplete(`无法创建临时文件: ${e.message}`, e && e.code ? e.code : 'IO_ERROR', true);
                            return;
                        }
                        writeStream.once('finish', () => {
                            if (!ioFailed) streamFinished = true;
                        });
                        writeStream.on('error', e => {
                            ioFailed = true;
                            failIncomplete(`写入临时文件失败: ${e.message}`, e && e.code ? e.code : 'IO_ERROR', true);
                        });
                        safeSend('file-transfer-start', { fileName: requestedName, fileSize, protocolVersion: negotiatedProtocolVersion });
                        safeSend('transfer-log', `📁 [TCP v${negotiatedProtocolVersion}] 接收 ${requestedName} (${core.formatFileSize(fileSize)})`);

                        const pendingChunks = bufferedAfterMeta;
                        bufferedAfterMeta = [];
                        for (const buf of pendingChunks) {
                            writePayload(buf);
                            if (terminal || ioFailed) return;
                        }
                        if (senderHalfClosed) {
                            complete();
                        } else if (!socket.destroyed && !terminal && !ioFailed) {
                            socket.resume();
                        }
                    };

                    socket.on('data', chunk => {
                        if (terminal || committing || ioFailed) return;
                        let payload = chunk;
                        if (!parser.done) {
                            try { payload = parser.push(chunk); }
                            catch (e) {
                                failIncomplete(`元数据解析失败: ${e.message}`, 'BAD_META', true);
                                return;
                            }
                            if (!parser.done) return;
                            const peerVersion = parser.meta.protocolVersion || 1;
                            if (peerVersion > core.TCP_PROTOCOL_VERSION) {
                                failIncomplete(
                                    `发送端 TCP 协议版本 (v${peerVersion}) 高于接收端支持版本 (v${core.TCP_PROTOCOL_VERSION})，请升级接收端`,
                                    'PROTOCOL_UNSUPPORTED',
                                    true
                                );
                                return;
                            }
                            negotiatedProtocolVersion = peerVersion;
                            if (parser.meta.legacyProtocol) {
                                safeSend('transfer-log', `⚠️ [TCP] 检测到旧版发送端协议 v${peerVersion}（无版本协商字段），已启用兼容模式并继续严格校验字节长度`);
                            }

                            requestedName = core.safeFileName(parser.meta.fileName, `recv_${Date.now()}.bin`);
                            fileSize = parser.meta.fileSize;
                            expectedSha256 = parser.meta.sha256 || null;

                            if (requireConfirm) {
                                awaitingConfirm = true;
                                socket.pause();
                                if (payload.length) bufferedAfterMeta.push(payload);
                                const reqId = `req-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
                                pendingConfirmReqId = reqId;
                                const targetExists = fs.existsSync(path.join(savePath, requestedName));
                                new Promise((resConfirm) => {
                                    const timer = setTimeout(() => {
                                        state.pendingConfirms.delete(reqId);
                                        if (pendingConfirmReqId === reqId) pendingConfirmReqId = null;
                                        resConfirm({ accept: false, code: 'CONFIRM_TIMEOUT', reason: `等待接收确认超时 (${Math.round(confirmTimeoutMs / 1000)}s)` });
                                    }, confirmTimeoutMs);
                                    state.pendingConfirms.set(reqId, { resolve: resConfirm, timer });
                                    safeSend('file-receive-confirm-request', {
                                        reqId,
                                        fileName: requestedName,
                                        fileSize,
                                        exists: targetExists,
                                        remoteAddress: socket.remoteAddress || ''
                                    });
                                }).then((decision) => {
                                    awaitingConfirm = false;
                                    pendingConfirmReqId = null;
                                    if (terminal) return;
                                    if (!decision || !decision.accept) {
                                        failIncomplete(decision?.reason || '接收端已拒绝该文件', decision?.code || 'REJECTED', true);
                                        return;
                                    }
                                    if (decision.policy && ['rename', 'skip', 'overwrite'].includes(decision.policy)) {
                                        effectivePolicy = decision.policy;
                                    }
                                    beginReceivingAfterMeta();
                                });
                                return;
                            }

                            if (payload.length) bufferedAfterMeta.push(payload);
                            beginReceivingAfterMeta();
                            return;
                        }

                        if (awaitingConfirm) {
                            bufferedAfterMeta.push(payload);
                            return;
                        }
                        writePayload(payload);
                    });
                    socket.on('end', complete);
                    socket.on('close', (hadError) => {
                        clearPendingConfirm();
                        if (!terminal && (!committing || hadError)) {
                            failIncomplete('连接提前关闭，接收未完成', 'ABORTED', false);
                        }
                        cleanupSocket();
                    });
                    socket.on('error', err => {
                        failIncomplete(err.message, 'SOCKET_ERROR', false);
                        cleanupSocket();
                    });
                });

                let settled = false;
                server.once('error', err => {
                    state.serverRunning = false;
                    safeSend('transfer-server-status', { running: false });
                    const msg = `❌ TCP 服务启动失败: ${err.message}`;
                    safeSend('transfer-log', msg);
                    safeSend('file-transfer-error', { error: err.message });
                    if (!settled) { settled = true; resolve(msg); }
                });
                server.listen(listenPort, () => {
                    state.tcpServer = server;
                    state.serverRunning = true;
                    safeSend('transfer-server-status', { running: true });
                    server.on('error', err => {
                        safeSend('transfer-log', `❌ TCP 服务器错误: ${err.message}`);
                        safeSend('file-transfer-error', { error: err.message });
                    });
                    if (!settled) {
                        settled = true;
                        const policyLabel = { rename: '自动重命名', skip: '跳过同名', overwrite: '覆盖同名' }[defaultPolicy];
                        resolve(`✅ TCP 接收服务已启动 · 端口 ${listenPort} · 冲突策略: ${policyLabel} · 保存到 ${savePath}`);
                    }
                });
            });
        },

        async sendTcp(ip, port, filePath) {
            const before = mod.snapshotFile(filePath);
            if (!before) return false;
            const fileName = path.basename(filePath);
            const absoluteFilePath = path.resolve(filePath);
            const targetPort = core.clampInt(port, 1, 65535, 5202);

            let sourceSha256 = '';
            try {
                sourceSha256 = await computeFileSha256(absoluteFilePath);
            } catch (e) {
                safeSend('file-send-error', { error: `计算文件哈希失败: ${e.message}`, fileName });
                return false;
            }

            return new Promise((resolve) => {
                const socket = new net.Socket();
                state.tcpSockets.add(socket);

                let sent = 0;
                let streamEnded = false;
                let ackChunks = [];
                const startTime = Date.now();
                let lastProgressTime = startTime;
                let lastBytes = 0;
                let stream = null;
                let finished = false;
                let cancelled = false;

                const finish = (ok) => {
                    if (finished) return;
                    finished = true;
                    state.tcpSockets.delete(socket);
                    if (stream) { try { stream.destroy(); } catch (e) {} stream = null; }
                    resolve(ok);
                };

                const failSend = (reason, resultText = '发送失败') => {
                    if (finished) return;
                    try { socket.destroy(); } catch (e) {}
                    safeSend('file-send-error', { error: reason, fileName });
                    safeSend('transfer-log', `❌ TCP 发送失败 (${fileName}): ${reason}`);
                    recordHistory({
                        direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                        ip, port: targetPort, protocol: 'TCP', ok: false, resultText, error: reason
                    });
                    finish(false);
                };

                state.activeSendCancel = () => {
                    cancelled = true;
                    if (stream) { try { stream.destroy(); } catch (e) {} }
                    try { socket.destroy(); } catch (e) {}
                    safeSend('transfer-log', `🛑 TCP 发送已取消: ${fileName}`);
                    safeSend('file-send-error', { error: '用户已取消传输', fileName });
                    recordHistory({
                        direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                        ip, port: targetPort, protocol: 'TCP', ok: false, resultText: '已取消', error: '用户已取消传输'
                    });
                    finish(false);
                };

                const emitProgress = () => {
                    if (before.size <= 0) return;
                    const now = Date.now();
                    const dtMs = now - lastProgressTime;
                    if (dtMs < 100) return;
                    const elapsed = (now - startTime) / 1000;
                    const speed = dtMs > 0 ? ((sent - lastBytes) / (dtMs / 1000)) / (1024 * 1024) : 0;
                    safeSend('file-send-progress', {
                        fileName,
                        sent, total: before.size,
                        progress: Math.min(100, (sent / before.size) * 100),
                        speed: Math.max(0, speed),
                        remainingBytes: Math.max(0, before.size - sent),
                        elapsedSeconds: elapsed
                    });
                    lastProgressTime = now;
                    lastBytes = sent;
                };

                const verifyAckAndFinalize = () => {
                    if (finished || cancelled) return;
                    const ackBuf = Buffer.concat(ackChunks);
                    const ack = core.parseTransferAck(ackBuf);

                    // P0-③ 绝不把无 ACK 的 TCP EOF 当成发送成功；同时明确提示可能的旧版协议不兼容
                    if (!ack) {
                        const detail = (!streamEnded || sent !== before.size)
                            ? `对端提前断开连接（仅发出 ${core.formatFileSize(sent)} / ${core.formatFileSize(before.size)}），未收到接收端确认`
                            : '未收到接收端应用层完成确认 (ACK)，对端可能为不兼容的旧版协议或中途断开';
                        return failSend(detail);
                    }
                    if (ack.protocolVersion && ack.protocolVersion > core.TCP_PROTOCOL_VERSION) {
                        return failSend(`对端协议版本 (v${ack.protocolVersion}) 高于当前支持版本 (v${core.TCP_PROTOCOL_VERSION})`, '协议不兼容');
                    }
                    if (!ack.ok) {
                        const resLabel = ack.code === 'SKIPPED'
                            ? '对方跳过'
                            : (ack.code === 'PROTOCOL_UNSUPPORTED' ? '协议不兼容' : '接收端拒绝');
                        return failSend(ack.message || '接收端返回失败确认', resLabel);
                    }
                    if (!streamEnded || sent !== before.size || ack.savedBytes !== before.size) {
                        return failSend(`传输字节数不一致（发出 ${sent} B / 声明 ${before.size} B / 对端落盘 ${ack.savedBytes} B）`);
                    }
                    if (ack.sha256 && sourceSha256 && ack.sha256 !== sourceSha256) {
                        return failSend('对端落盘文件 SHA-256 与源文件不一致', '校验失败');
                    }

                    const elapsed = (Date.now() - startTime) / 1000;
                    const avg = elapsed > 0 ? (sent / elapsed) / (1024 * 1024) : 0;
                    const avgMbps = avg * 8;
                    safeSend('file-send-progress', {
                        fileName, sent, total: before.size, progress: 100,
                        speed: 0, remainingBytes: 0, elapsedSeconds: elapsed
                    });
                    safeSend('file-send-complete', {
                        fileName, fileSize: before.size, filePath: absoluteFilePath,
                        ip, port: targetPort,
                        sourceHash: sourceSha256, receivedHash: ack.sha256 || sourceSha256,
                        match: true, protocolVersion: ack.negotiatedVersion || ack.protocolVersion || core.TCP_PROTOCOL_VERSION,
                        duration: elapsed, protocol: 'TCP',
                        stats: { transfer: { bytes: sent, time: elapsed } },
                        averageSpeed: avgMbps, maxSpeed: avgMbps, networkQuality: 'unknown'
                    });
                    recordHistory({
                        direction: '发送', fileName, fileSize: before.size, filePath: absoluteFilePath,
                        ip, port: targetPort, protocol: 'TCP', speedMbps: avgMbps, duration: elapsed,
                        ok: true, resultText: 'SHA-256 & ACK 通过'
                    });
                    safeSend('transfer-log', `✅ TCP v${ack.negotiatedVersion || core.TCP_PROTOCOL_VERSION} 发送完成并获对端校验确认: ${fileName} (${core.formatFileSize(sent)}) · ${elapsed.toFixed(2)}s · 平均 ${avgMbps.toFixed(2)} Mbps`);
                    const after = mod.snapshotFile(absoluteFilePath);
                    if (after && after.size !== before.size) {
                        safeSend('transfer-log', `⚠️ 发送期间文件大小变化 (${before.size} → ${after.size} B)`);
                    }
                    finish(true);
                };

                socket.connect(targetPort, ip, () => {
                    safeSend('file-send-start', { fileName, fileSize: before.size, hash: sourceSha256.slice(0, 12), protocolVersion: core.TCP_PROTOCOL_VERSION });
                    safeSend('transfer-log', `📤 [TCP v${core.TCP_PROTOCOL_VERSION}] 发送 ${fileName} (${core.formatFileSize(before.size)}) → ${ip}:${targetPort}`);
                    socket.write(core.createMetadata(fileName, before.size, { sha256: sourceSha256, protocolVersion: core.TCP_PROTOCOL_VERSION }));
                    if (before.size === 0) {
                        streamEnded = true;
                        socket.end();
                        return;
                    }
                    stream = fs.createReadStream(absoluteFilePath, { highWaterMark: 256 * 1024 });
                    stream.on('data', chunk => {
                        if (finished || socket.destroyed) return;
                        if (!socket.write(chunk)) stream.pause();
                        sent += chunk.length;
                        emitProgress();
                    });
                    socket.on('drain', () => stream && !finished && stream.resume());
                    stream.on('end', () => {
                        streamEnded = true;
                        if (!socket.destroyed && socket.writable) socket.end();
                    });
                    stream.on('error', err => failSend(`文件读取错误: ${err.message}`));
                });

                socket.on('data', chunk => {
                    if (finished || cancelled) return;
                    ackChunks.push(chunk);
                    const totalAckLen = ackChunks.reduce((s, b) => s + b.length, 0);
                    if (totalAckLen > 16384) {
                        failSend('接收端返回了异常响应数据');
                        return;
                    }
                    const parsed = core.parseTransferAck(Buffer.concat(ackChunks));
                    if (parsed && (!parsed.ok || streamEnded)) {
                        verifyAckAndFinalize();
                    }
                });

                socket.on('end', verifyAckAndFinalize);
                socket.on('error', err => {
                    if (cancelled || finished) return;
                    failSend(`TCP连接错误: ${err.message}`);
                });
                socket.on('close', () => {
                    if (!finished && !cancelled) verifyAckAndFinalize();
                });
                socket.setTimeout(60000, () => {
                    if (finished || cancelled) return;
                    failSend('连接或等待确认超时');
                });
            });
        },

        cancelHruft(id) {
            if (id && state.hruftProcesses.has(id)) {
                const p = state.hruftProcesses.get(id);
                p.__manualStop = true;
                killProcessGracefully(p);
                state.hruftProcesses.delete(id);
                safeSend('transfer-log', `🛑 传输已取消: ${id}`);
                return;
            }
            state.sendQueueCancelled = true;
            if (state.activeSendCancel) {
                try { state.activeSendCancel(); } catch (e) {}
                state.activeSendCancel = null;
            }
        },

        cleanup() { stopAllTransfers(); },
        formatFileSize: (bytes) => core.formatFileSize(bytes)
    };

    return mod;
}

module.exports = { createTransferModule, expandPathsToFiles };
