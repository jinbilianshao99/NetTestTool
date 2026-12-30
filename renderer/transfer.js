(() => {
    'use strict';
    /* 文件传输中心（HRUFT BLAKE3 / TCP v2 原子落盘、双进度卡与历史重试） */
    const { StateManager, showToast, escapeHtml, formatBytes, copyText, Prefs, UIController } = window.NTT;

// ==================== 9. 文件传输中心 (独立双任务进度 + 持久化历史 + 失败重试) ====================
const FileTransferModule = {
    selectedFiles: [],
    history: [],
    pendingConfirmReqId: null,
    progressThrottle: { send: 0, receive: 0, interval: 80 },

    initDropZone() {
        const zone = document.getElementById('file-drop-zone');
        if (!zone) return;
        const prevent = (e) => { e.preventDefault(); e.stopPropagation(); };
        ['dragenter', 'dragover'].forEach(evt => {
            zone.addEventListener(evt, (e) => { prevent(e); zone.classList.add('drag-over'); });
        });
        ['dragleave', 'drop'].forEach(evt => {
            zone.addEventListener(evt, (e) => { prevent(e); zone.classList.remove('drag-over'); });
        });
        zone.addEventListener('drop', async (e) => {
            const dropped = Array.from(e.dataTransfer?.files || []);
            if (!dropped.length) return;
            const rawPaths = [];
            for (const f of dropped) {
                const realPath = window.api?.getPathForFile ? window.api.getPathForFile(f) : (f.path || '');
                if (realPath) rawPaths.push(realPath);
            }
            if (!rawPaths.length) {
                showToast('无法获取拖拽文件路径，请点击「添加文件」或「添加文件夹」', 'warning');
                return;
            }
            const expanded = window.api?.expandPaths ? await window.api.expandPaths(rawPaths) : dropped.map((f, i) => ({ path: rawPaths[i], name: f.name, size: f.size || 0 }));
            if (!expanded.length) { showToast('未在拖拽项中找到可发送文件', 'warning'); return; }
            this.appendSelectedFiles(expanded);
            showToast(`已添加 ${expanded.length} 个文件到发送队列`, 'success', 2000);
        });
    },

    async loadHistory() {
        if (!window.api?.listTransferHistory) return;
        try {
            this.history = await window.api.listTransferHistory() || [];
            this.renderHistory();
        } catch (e) {}
    },

    renderLocalAddresses() {
        const bar = document.getElementById('transfer-local-ips');
        if (!bar) return;
        const ifaces = window.NetworkInfoModule?.lastInterfaces || [];
        const port = document.getElementById('transfer-recv-port')?.value || '5202';
        if (!ifaces.length) { bar.style.display = 'none'; return; }
        bar.style.display = 'flex';
        bar.innerHTML = '<span class="preset-label">本机接收地址 (点击复制发给发送端):</span>';
        ifaces.forEach(i => {
            const btn = document.createElement('button');
            btn.type = 'button'; btn.className = 'chip';
            btn.textContent = `${i.ip}:${port}`; btn.title = `${i.name}`;
            btn.addEventListener('click', () => copyText(i.ip, '本机 IP'));
            bar.appendChild(btn);
        });
    },

    switchMode(mode) {
        StateManager.transferMode = mode;
        document.getElementById('send-controls').style.display = mode === 'send' ? 'block' : 'none';
        document.getElementById('receive-controls').style.display = mode === 'receive' ? 'block' : 'none';
        document.querySelectorAll('#transfer .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
        });
    },

    toggleUdtConfig() {
        const protocol = document.getElementById('transfer-protocol').value;
        document.getElementById('udt-config').style.display = protocol === 'hruft' ? 'block' : 'none';
    },

    toggleRecvUdtConfig() {
        const protocol = document.getElementById('transfer-recv-protocol')?.value;
        const isHruft = protocol === 'hruft';
        const mssGroup = document.getElementById('recv-mss-group');
        const conflictGroup = document.getElementById('recv-conflict-group');
        const tcpExtra = document.getElementById('recv-tcp-extra');
        if (mssGroup) mssGroup.style.display = isHruft ? 'flex' : 'none';
        if (conflictGroup) conflictGroup.style.display = isHruft ? 'none' : 'flex';
        if (tcpExtra) tcpExtra.style.display = isHruft ? 'none' : 'flex';
    },

    async openSaveDir() {
        const dir = (document.getElementById('transfer-save-path')?.value || '').trim();
        if (!dir) { showToast('请先选择文件保存目录', 'warning'); return; }
        await this.openPath(dir);
    },

    async openPath(targetPath) {
        if (!targetPath || !window.api?.openFolder) return;
        try {
            const res = await window.api.openFolder(targetPath);
            if (!res || !res.ok) showToast(res?.error || '打开目录失败', 'error', 3200);
        } catch (e) { showToast(`打开失败: ${e.message}`, 'error', 3200); }
    },

    appendSelectedFiles(files) {
        const existingPaths = new Set(this.selectedFiles.map(f => f.path));
        files.forEach(f => {
            if (f && f.path && !existingPaths.has(f.path)) {
                existingPaths.add(f.path);
                this.selectedFiles.push(f);
            }
        });
        this.renderSelectedFiles();
    },

    clearSelectedFiles() { this.selectedFiles = []; this.renderSelectedFiles(); },

    renderSelectedFiles() {
        const display = document.getElementById('transfer-file-display');
        const listEl = document.getElementById('selected-files-list');
        const clearBtn = document.getElementById('btn-clear-files');
        if (!this.selectedFiles.length) {
            if (display) display.value = '';
            if (listEl) { listEl.style.display = 'none'; listEl.innerHTML = ''; }
            if (clearBtn) clearBtn.style.display = 'none';
            return;
        }
        if (clearBtn) clearBtn.style.display = 'inline-flex';
        const total = this.selectedFiles.reduce((s, f) => s + (f.size || 0), 0);
        if (display) {
            display.value = this.selectedFiles.length > 1
                ? `已选 ${this.selectedFiles.length} 个文件 (共 ${formatBytes(total)})`
                : `${this.selectedFiles[0].name} (${formatBytes(this.selectedFiles[0].size)})`;
        }
        if (listEl) {
            listEl.style.display = 'block';
            const frag = document.createDocumentFragment();
            this.selectedFiles.forEach((file, idx) => {
                const row = document.createElement('div');
                row.className = 'file-queue-item';
                row.innerHTML = `
                    <span class="file-queue-name" title="${escapeHtml(file.path)}">${escapeHtml(file.name)}</span>
                    <span class="file-queue-meta"><span>${formatBytes(file.size)}</span><button type="button" class="file-queue-remove" title="移除">&times;</button></span>
                `;
                row.querySelector('.file-queue-remove').addEventListener('click', () => {
                    this.selectedFiles.splice(idx, 1);
                    this.renderSelectedFiles();
                });
                frag.appendChild(row);
            });
            listEl.innerHTML = '';
            listEl.appendChild(frag);
        }
    },

    async selectFile() {
        const files = window.api.selectSendFiles ? await window.api.selectSendFiles() : [];
        if (files && files.length) this.appendSelectedFiles(files);
    },

    async selectFolder() {
        if (!window.api?.selectSendFolder) return;
        const files = await window.api.selectSendFolder();
        if (files && files.length) {
            this.appendSelectedFiles(files);
            showToast(`已从目录展开 ${files.length} 个文件`, 'success', 2200);
        }
    },

    setSendingState(sending) {
        StateManager.transferSending = Boolean(sending);
        const sendBtn = document.getElementById('btn-send-file');
        const cancelBtn = document.getElementById('btn-cancel-send');
        if (sendBtn) sendBtn.disabled = sending;
        if (cancelBtn) cancelBtn.style.display = sending ? 'inline-flex' : 'none';
        UIController.syncGlobalStatus();
    },

    setServerRunning(running) {
        StateManager.transferServerRunning = Boolean(running);
        const btn = document.getElementById('btn-recv-server');
        if (btn) {
            btn.textContent = running ? '停止接收服务' : '开启接收服务';
            btn.className = running ? 'btn btn-danger btn-large' : 'btn btn-success btn-large';
        }
        UIController.syncGlobalStatus();
    },

    resetTaskCard(direction, statusText) {
        const p = direction === 'send' ? 'send' : 'recv';
        const card = document.getElementById(`${p}-progress-card`);
        if (card) card.style.display = 'block';
        const bar = document.getElementById(`${p}-progress-bar`);
        if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
        document.getElementById(`${p}-percent`).textContent = '0%';
        const st = document.getElementById(`${p}-status-text`);
        if (st) { st.textContent = statusText; st.style.color = ''; }
        document.getElementById(`${p}-speed`).textContent = '0.00 MB/s';
        document.getElementById(`${p}-bytes`).textContent = direction === 'send' ? '0 B / 0 B' : '等待数据';
        document.getElementById(`${p}-eta`).textContent = '剩余: --';
    },

    async sendFile(overrideConfig) {
        const ip = overrideConfig?.ip || document.getElementById('transfer-target-ip').value.trim();
        const port = overrideConfig?.port || parseInt(document.getElementById('transfer-target-port').value, 10);
        const files = overrideConfig?.files || this.selectedFiles.map(f => ({ path: f.path }));
        const protocol = overrideConfig?.protocol || document.getElementById('transfer-protocol').value;

        if (!ip) { showToast('请输入目标 IP 地址', 'warning'); return; }
        if (!files.length) { showToast('请先选择要发送的文件或文件夹', 'warning'); return; }

        const config = {
            ip, port, files, protocol,
            fastStart: Boolean(document.getElementById('udt-fast-start')?.checked),
            udtConfig: protocol === 'hruft' ? {
                packetSize: parseInt(document.getElementById('udt-packet-size').value, 10) || 1500,
                windowSize: (parseInt(document.getElementById('udt-window-size').value, 10) || 10) * 1024 * 1024
            } : null
        };
        Prefs.save({ transferIp: ip, transferPort: port });
        this.progressThrottle.send = 0;
        this.resetTaskCard('send', '准备发送...');
        this.setSendingState(true);
        window.api.sendFile(config);
    },

    retryHistoryItem(item) {
        if (!item || !item.filePath || !item.ip) {
            showToast('该记录缺少原始文件路径或目标地址，无法自动重试', 'warning');
            return;
        }
        this.switchMode('send');
        document.getElementById('transfer-target-ip').value = item.ip;
        if (item.port) document.getElementById('transfer-target-port').value = item.port;
        const proto = String(item.protocol || 'hruft').toLowerCase() === 'tcp' ? 'tcp' : 'hruft';
        document.getElementById('transfer-protocol').value = proto;
        this.toggleUdtConfig();
        this.sendFile({ ip: item.ip, port: item.port || 5202, protocol: proto, files: [{ path: item.filePath }] });
    },

    cancelSend() {
        window.api.cancelTransfer();
        this.setSendingState(false);
    },

    async selectSavePath() {
        const dir = await window.api.selectSavePath();
        if (dir) {
            document.getElementById('transfer-save-path').value = dir;
            Prefs.save({ transferSavePath: dir });
        }
    },

    async toggleServer() {
        if (StateManager.transferServerRunning) {
            window.api.stopTransferServer();
            this.setServerRunning(false);
            const st = document.getElementById('recv-status-text');
            if (st) { st.textContent = '接收服务已停止'; st.style.color = 'var(--text-muted)'; }
            return;
        }
        const savePath = document.getElementById('transfer-save-path').value.trim();
        const port = parseInt(document.getElementById('transfer-recv-port').value, 10);
        const protocol = document.getElementById('transfer-recv-protocol').value;
        const recvMss = parseInt(document.getElementById('transfer-recv-mss')?.value, 10) || 1500;
        const conflictPolicy = document.getElementById('transfer-conflict-policy')?.value || 'rename';
        const requireConfirm = Boolean(document.getElementById('transfer-require-confirm')?.checked);

        if (!savePath) { showToast('请先选择文件保存目录', 'warning'); return; }
        Prefs.save({ transferSavePath: savePath, transferRecvPort: port });

        const res = await window.api.startTransferServer({
            port, savePath, protocol,
            udtConfig: protocol === 'hruft' ? { packetSize: recvMss } : null,
            conflictPolicy, requireConfirm
        });
        const ok = !String(res || '').startsWith('❌');
        UIController.log('transfer-log-output', res, ok ? 'success' : 'error');
        if (!ok) { showToast(res, 'error', 4000); this.setServerRunning(false); return; }

        this.resetTaskCard('receive', `监听端口 ${port}，等待发送端连接...`);
        this.setServerRunning(true);
    },

    handleConfirmRequest(req) {
        if (!req || !req.reqId) return;
        this.pendingConfirmReqId = req.reqId;
        const banner = document.getElementById('recv-confirm-banner');
        const txt = document.getElementById('recv-confirm-text');
        if (txt) {
            const existsNote = req.exists ? ' ⚠️ 目录中已有同名文件' : '';
            txt.textContent = `${req.fileName} (${formatBytes(req.fileSize)}) 来自 ${req.remoteAddress || '对端'}${existsNote}`;
        }
        if (banner) banner.style.display = 'flex';
        showToast(`收到文件接收确认请求: ${req.fileName}`, 'info', 4000);
    },

    async respondConfirm(accept, policy) {
        const reqId = this.pendingConfirmReqId;
        this.pendingConfirmReqId = null;
        const banner = document.getElementById('recv-confirm-banner');
        if (banner) banner.style.display = 'none';
        if (reqId && window.api?.confirmReceive) {
            await window.api.confirmReceive({ reqId, accept, policy });
        }
    },

    handleQueueStatus(status) {
        const badge = document.getElementById('transfer-queue-badge');
        if (!status || !status.active) {
            this.setSendingState(false);
            if (badge) badge.style.display = 'none';
            return;
        }
        this.setSendingState(true);
        if (badge && status.totalCount > 1) {
            badge.style.display = 'inline-flex';
            badge.textContent = `${status.currentIndex} / ${status.totalCount}`;
        } else if (badge) {
            badge.style.display = 'none';
        }
    },

    handleProgress(data, direction) {
        if (!data || typeof data.progress !== 'number') return;
        const isSend = direction === 'send';
        const p = isSend ? 'send' : 'recv';
        const now = Date.now();
        if (now - this.progressThrottle[direction] < this.progressThrottle.interval && data.progress < 99) return;
        this.progressThrottle[direction] = now;

        const card = document.getElementById(`${p}-progress-card`);
        if (card && card.style.display === 'none') card.style.display = 'block';

        const progress = Math.min(100, Math.max(0, Number(data.progress) || 0));
        const bar = document.getElementById(`${p}-progress-bar`);
        if (bar) {
            bar.style.width = `${progress.toFixed(1)}%`;
            bar.className = progress >= 100 ? 'progress-bar-fill done' : 'progress-bar-fill';
        }
        const pctEl = document.getElementById(`${p}-percent`);
        if (pctEl) pctEl.textContent = `${progress.toFixed(1)}%`;

        const st = document.getElementById(`${p}-status-text`);
        if (st) {
            const fname = data.fileName ? ` ${data.fileName}` : '';
            if (progress >= 99.9) { st.textContent = `正在校验与落盘:${fname}`; st.style.color = 'var(--success)'; }
            else if (progress > 0) { st.textContent = `${isSend ? '发送中:' : '接收中:'}${fname}`; st.style.color = 'var(--text-main)'; }
        }
        const sp = document.getElementById(`${p}-speed`);
        if (sp) sp.textContent = `${(Number(data.speed) || 0).toFixed(2)} MB/s`;
        const bt = document.getElementById(`${p}-bytes`);
        if (bt && data.total > 0) bt.textContent = `${formatBytes(isSend ? (data.sent || 0) : (data.received || 0))} / ${formatBytes(data.total)}`;
        const eta = document.getElementById(`${p}-eta`);
        if (eta) {
            if (data.speed > 0 && data.remainingBytes > 0) {
                const sec = (data.remainingBytes / (1024 * 1024)) / data.speed;
                eta.textContent = sec < 60 ? `剩余: ${Math.ceil(sec)} 秒` : `剩余: ${Math.floor(sec / 60)} 分 ${Math.floor(sec % 60)} 秒`;
            } else {
                eta.textContent = '剩余: --';
            }
        }
    },

    handleHistoryUpdated(entry) {
        if (!entry) return;
        this.history.unshift(entry);
        if (this.history.length > 100) this.history.pop();
        this.renderHistory();
    },

    async clearHistory() {
        this.history = [];
        await window.api?.clearTransferHistory?.();
        this.renderHistory();
    },

    renderHistory() {
        const tbody = document.getElementById('transfer-history-list');
        const count = document.getElementById('transfer-history-count');
        if (count) count.textContent = `${this.history.length} 条`;
        if (!tbody) return;
        if (!this.history.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无传输记录</td></tr>';
            return;
        }
        const frag = document.createDocumentFragment();
        this.history.forEach(item => {
            const tr = document.createElement('tr');
            const badgeCls = item.ok ? 'badge-open' : 'badge-error';
            const canRetry = !item.ok && item.direction === '发送' && Boolean(item.filePath) && Boolean(item.ip);
            const canLocate = item.ok && Boolean(item.savedPath);
            tr.innerHTML = `
                <td><span class="badge badge-neutral">${escapeHtml(item.direction)}</span></td>
                <td title="${escapeHtml(item.error || item.savedPath || item.filePath || item.fileName)}">${escapeHtml(item.fileName)}${item.error ? `<div class="sub-hostname" style="color:var(--danger)">${escapeHtml(item.error)}</div>` : ''}</td>
                <td class="mono">${formatBytes(item.fileSize)}</td>
                <td class="mono">${escapeHtml(item.protocol)} · ${item.speedMbps > 0 ? `${item.speedMbps.toFixed(1)} Mbps` : '-'}</td>
                <td><span class="badge ${badgeCls}">${escapeHtml(item.resultText)}</span></td>
                <td class="mono">${escapeHtml(item.time)}</td>
                <td>
                    <div class="row-actions">
                        ${canLocate ? '<button type="button" class="btn-sm" data-act="locate">定位</button>' : ''}
                        ${canRetry ? '<button type="button" class="btn-sm btn-sm-primary" data-act="retry">重试</button>' : ''}
                        ${(!canLocate && !canRetry) ? '<span class="vendor-muted">-</span>' : ''}
                    </div>
                </td>
            `;
            if (canLocate) tr.querySelector('[data-act="locate"]').addEventListener('click', () => this.openPath(item.savedPath));
            if (canRetry) tr.querySelector('[data-act="retry"]').addEventListener('click', () => this.retryHistoryItem(item));
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    handleComplete(data, direction) {
        const p = direction === 'send' ? 'send' : 'recv';
        const card = document.getElementById(`${p}-progress-card`);
        if (card) card.style.display = 'block';
        const ok = data.match !== false;
        const bar = document.getElementById(`${p}-progress-bar`);
        if (bar) { bar.style.width = '100%'; bar.className = ok ? 'progress-bar-fill done' : 'progress-bar-fill error'; }
        document.getElementById(`${p}-percent`).textContent = '100%';
        const st = document.getElementById(`${p}-status-text`);
        if (st) {
            st.textContent = ok ? `传输完成: ${data.fileName || ''}` : `校验失败: ${data.fileName || ''}`;
            st.style.color = ok ? 'var(--success)' : 'var(--danger)';
        }
        const bt = document.getElementById(`${p}-bytes`);
        if (bt && data.fileSize !== undefined) { const f = formatBytes(data.fileSize); bt.textContent = `${f} / ${f}`; }
        const sp = document.getElementById(`${p}-speed`);
        if (sp && Number.isFinite(data.averageSpeed) && data.averageSpeed > 0) {
            sp.textContent = `平均 ${(data.averageSpeed / 8).toFixed(2)} MB/s (${data.averageSpeed.toFixed(1)} Mbps)`;
        }
        const eta = document.getElementById(`${p}-eta`);
        if (eta) eta.textContent = data.duration ? `耗时: ${Number(data.duration).toFixed(2)}s` : '已完成';

        // 若后端未启用持久化回调（如 preview mock），前端兜底记录
        if (!window.api?.onTransferHistoryUpdated) {
            this.handleHistoryUpdated({
                direction: direction === 'send' ? '发送' : '接收',
                fileName: data.fileName || '未知文件',
                fileSize: data.fileSize || 0,
                savedPath: data.savedPath || '',
                protocol: data.protocol || 'HRUFT',
                speedMbps: Number(data.averageSpeed) || 0,
                ok, resultText: ok ? '校验通过' : '校验失败', time: new Date().toLocaleTimeString()
            });
        }

        if (!ok) showToast(`文件 ${data.fileName || ''} 哈希校验失败，请重试`, 'error', 4500);
        else showToast(`传输完成: ${data.fileName || ''}`, 'success', 2600);
    },

    handleError(data, direction) {
        const p = direction === 'send' ? 'send' : 'recv';
        const card = document.getElementById(`${p}-progress-card`);
        if (card) card.style.display = 'block';
        const bar = document.getElementById(`${p}-progress-bar`);
        if (bar) bar.className = 'progress-bar-fill error';
        const st = document.getElementById(`${p}-status-text`);
        if (st) { st.textContent = `传输异常: ${data.error || '未知错误'}`; st.style.color = 'var(--danger)'; }
        UIController.log('transfer-log-output', `❌ 错误: ${data.error || '未知错误'}`, 'error');
        showToast(data.error || '文件传输失败', 'error', 3500);
    }
};


    window.FileTransferModule = FileTransferModule;
    window.NTT.FileTransferModule = FileTransferModule;
    window.switchTransferMode = (m) => FileTransferModule.switchMode(m);
    window.toggleUdtConfig = () => FileTransferModule.toggleUdtConfig();
    window.triggerFileSelect = () => FileTransferModule.selectFile();
    window.sendFile = () => FileTransferModule.sendFile();
    window.cancelSend = () => FileTransferModule.cancelSend();
    window.selectSavePath = () => FileTransferModule.selectSavePath();
    window.toggleTransferServer = () => FileTransferModule.toggleServer();
    window.startTransferServer = () => FileTransferModule.toggleServer();
})();
