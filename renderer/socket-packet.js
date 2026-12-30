(() => {
    'use strict';
    /* TCP / UDP 调试助手 & 嵌入式报文辅助工具 */
    const getCore = () => window.NTT;

    const SocketDebugModule = {
        mode: 'tcp-client',
        logs: [],
        timerHandle: null,

        switchMode(mode) {
            const { StateManager, showToast } = getCore();
            if (StateManager.socketRunning) {
                showToast('请先断开当前连接/服务后再切换模式', 'warning');
                return;
            }
            this.mode = mode;
            document.querySelectorAll('#socket .mode-btn').forEach(btn => {
                btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
            });
            const hostGroup = document.getElementById('sock-host-group');
            const hostLabel = document.getElementById('sock-host-label');
            const portLabel = document.getElementById('sock-port-label');
            const udpLport = document.getElementById('sock-udp-lport-group');
            const udpOpts = document.getElementById('sock-udp-options');
            const clientsCard = document.getElementById('sock-clients-card');
            const btn = document.getElementById('btn-sock-toggle');

            if (mode === 'tcp-client') {
                if (hostGroup) hostGroup.style.display = 'flex';
                if (hostLabel) hostLabel.textContent = '目标服务器地址';
                if (portLabel) portLabel.textContent = '目标端口';
                if (udpLport) udpLport.style.display = 'none';
                if (udpOpts) udpOpts.style.display = 'none';
                if (clientsCard) clientsCard.style.display = 'none';
                if (btn) btn.textContent = '建立连接';
            } else if (mode === 'tcp-server') {
                if (hostGroup) hostGroup.style.display = 'none';
                if (portLabel) portLabel.textContent = '监听端口';
                if (udpLport) udpLport.style.display = 'none';
                if (udpOpts) udpOpts.style.display = 'none';
                if (clientsCard) clientsCard.style.display = 'block';
                if (btn) btn.textContent = '启动监听';
            } else {
                if (hostGroup) hostGroup.style.display = 'flex';
                if (hostLabel) hostLabel.textContent = 'UDP 目标地址';
                if (portLabel) portLabel.textContent = 'UDP 目标端口';
                if (udpLport) udpLport.style.display = 'flex';
                if (udpOpts) udpOpts.style.display = 'flex';
                if (clientsCard) clientsCard.style.display = 'none';
                if (btn) btn.textContent = '绑定 UDP';
            }
            this.handleStats(this.lastStats || { txBytes: 0, rxBytes: 0, txPackets: 0, rxPackets: 0 });
        },

        setRunning(running, label) {
            const { StateManager, UIController } = getCore();
            StateManager.socketRunning = Boolean(running);
            const btn = document.getElementById('btn-sock-toggle');
            const badge = document.getElementById('sock-status-badge');
            if (btn) {
                btn.className = running ? 'btn btn-danger' : 'btn btn-success';
                btn.textContent = running
                    ? (this.mode === 'tcp-client' ? '断开连接' : '停止监听')
                    : (this.mode === 'tcp-client' ? '建立连接' : this.mode === 'tcp-server' ? '启动监听' : '绑定 UDP');
            }
            if (badge) {
                badge.className = running ? 'badge badge-open' : 'badge badge-neutral';
                badge.textContent = label || (running ? '已就绪' : '未连接');
            }
            if (!running) this.stopTimerSend();
            UIController.syncGlobalStatus();
        },

        async toggle() {
            const { StateManager, showToast } = getCore();
            if (!StateManager.socketRunning) {
                const config = {
                    mode: this.mode,
                    host: (document.getElementById('sock-host')?.value || '').trim(),
                    port: parseInt(document.getElementById('sock-port')?.value, 10),
                    localAddress: document.getElementById('sock-bind')?.value || '',
                    localPort: parseInt(document.getElementById('sock-udp-lport')?.value, 10) || 0,
                    udpBroadcast: Boolean(document.getElementById('sock-udp-broadcast')?.checked),
                    multicastGroup: (document.getElementById('sock-udp-multicast')?.value || '').trim()
                };
                const res = await window.api.socketStart(config);
                if (!res || !res.ok) {
                    showToast(res?.error || '连接失败', 'error', 3500);
                    this.setRunning(false, '失败');
                    return;
                }
                this.setRunning(true, res.message);
                showToast(res.message, 'success', 2200);
            } else {
                await window.api.socketStop();
                this.setRunning(false, '未连接');
            }
        },

        async sendOnce() {
            const { showToast } = getCore();
            const payload = document.getElementById('sock-send-input')?.value || '';
            const format = document.getElementById('sock-send-format')?.value || 'utf8';
            const appendNewline = document.getElementById('sock-append-nl')?.value || 'none';
            const targetClientId = document.getElementById('sock-target-client')?.value || 'all';
            const udpHost = (document.getElementById('sock-host')?.value || '').trim();
            const udpPort = parseInt(document.getElementById('sock-port')?.value, 10) || 0;

            const res = await window.api.socketSend({
                payload, format, appendNewline, targetClientId, udpHost, udpPort
            });
            if (!res || !res.ok) {
                showToast(res?.error || '发送失败', 'warning', 2600);
            }
        },

        toggleTimerSend() {
            const { StateManager, showToast } = getCore();
            if (this.timerHandle) {
                this.stopTimerSend();
                return;
            }
            if (!StateManager.socketRunning) {
                showToast('请先建立连接或启动监听', 'warning');
                return;
            }
            const ms = Math.max(100, parseInt(document.getElementById('sock-timer-ms')?.value, 10) || 1000);
            const btn = document.getElementById('btn-sock-timer');
            if (btn) {
                btn.textContent = '停止定时';
                btn.className = 'btn btn-danger btn-compact';
            }
            this.sendOnce();
            this.timerHandle = setInterval(() => this.sendOnce(), ms);
        },

        stopTimerSend() {
            if (this.timerHandle) {
                clearInterval(this.timerHandle);
                this.timerHandle = null;
            }
            const btn = document.getElementById('btn-sock-timer');
            if (btn) {
                btn.textContent = '开启定时';
                btn.className = 'btn btn-secondary btn-compact';
            }
        },

        handleStatus(status) {
            if (!status) return;
            this.setRunning(status.running, status.message || status.error || (status.running ? '已连接' : '未连接'));
            if (status.error) {
                this.appendLogEntry({ type: 'evt', timestamp: new Date().toLocaleTimeString(), text: `⚠️ ${status.error}` });
            } else if (status.message) {
                this.appendLogEntry({ type: 'evt', timestamp: new Date().toLocaleTimeString(), text: `ℹ️ ${status.message}` });
            }
        },

        handleEvent(evt) {
            if (!evt || !evt.message) return;
            this.appendLogEntry({ type: 'evt', timestamp: new Date().toLocaleTimeString(), text: `🔗 ${evt.message}` });
        },

        handleData(entry) {
            if (!entry) return;
            this.appendLogEntry({ type: entry.direction, ...entry });
        },

        handleClients(list) {
            const { escapeHtml } = getCore();
            const countEl = document.getElementById('sock-client-count');
            const sel = document.getElementById('sock-target-client');
            if (countEl) countEl.textContent = String((list || []).length);
            if (!sel) return;
            const prev = sel.value;
            sel.innerHTML = '<option value="all">广播给全部已连接客户端</option>' +
                (list || []).map(c => `<option value="${escapeHtml(c.id)}">[${escapeHtml(c.id)}] ${escapeHtml(c.addr)} (${escapeHtml(c.connectedAt)})</option>`).join('');
            if (prev && Array.from(sel.options).some(o => o.value === prev)) sel.value = prev;
        },

        async kickSelected() {
            const { showToast } = getCore();
            const id = document.getElementById('sock-target-client')?.value;
            if (!id || id === 'all') {
                showToast('请先在下拉列表中选中具体客户端', 'warning');
                return;
            }
            await window.api.socketKickClient(id);
            showToast(`已断开客户端 ${id}`, 'info');
        },

        handleStats(stats) {
            const { formatBytes } = getCore();
            if (!stats) return;
            this.lastStats = stats;
            const isUdp = stats.unitType === 'datagram' || this.mode === 'udp';
            const tx = document.getElementById('sock-tx-stat');
            const rx = document.getElementById('sock-rx-stat');
            if (tx) {
                tx.textContent = isUdp
                    ? `TX: ${formatBytes(stats.txBytes)} (${stats.txPackets} 包)`
                    : `TX: ${formatBytes(stats.txBytes)} (发 ${stats.txPackets} 次)`;
                tx.title = isUdp
                    ? 'UDP 已发送数据报 (Datagram) 数量'
                    : 'TCP 为字节流协议，计数为写入发送次数';
            }
            if (rx) {
                rx.textContent = isUdp
                    ? `RX: ${formatBytes(stats.rxBytes)} (${stats.rxPackets} 包)`
                    : `RX: ${formatBytes(stats.rxBytes)} (收 ${stats.rxPackets} 块)`;
                rx.title = isUdp
                    ? 'UDP 已接收数据报 (Datagram) 数量'
                    : 'TCP 为字节流协议，计数表示 socket 接收块数（非应用层协议报文数）';
            }
        },

        resetStats() {
            window.api.socketResetStats?.();
        },

        pendingLogs: [],
        logRafScheduled: false,

        buildLogNode(item, fmt) {
            const div = document.createElement('div');
            if (item.type === 'evt') {
                div.className = 'log-line sock-evt';
                div.textContent = `[${item.timestamp}] ${item.text}`;
            } else {
                div.className = `log-line ${item.type === 'tx' ? 'sock-tx' : 'sock-rx'}`;
                const body = fmt === 'hex' ? item.hex : fmt === 'ascii' ? item.ascii : item.utf8;
                const arrow = item.type === 'tx' ? 'TX →' : 'RX ←';
                div.textContent = `[${item.timestamp}] ${arrow} ${item.peer} (${item.bytes} B): ${body}`;
            }
            return div;
        },

        appendLogEntry(entry) {
            this.logs.push(entry);
            if (this.logs.length > 500) this.logs.shift();
            this.pendingLogs.push(entry);
            if (!this.logRafScheduled) {
                this.logRafScheduled = true;
                requestAnimationFrame(() => this.flushPendingLogs());
            }
        },

        flushPendingLogs() {
            this.logRafScheduled = false;
            if (!this.pendingLogs.length) return;
            const out = document.getElementById('sock-log');
            const batch = this.pendingLogs;
            this.pendingLogs = [];
            if (!out) return;
            const fmt = document.getElementById('sock-view-format')?.value || 'utf8';
            const nearBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 48;
            const frag = document.createDocumentFragment();
            for (const item of batch) {
                frag.appendChild(this.buildLogNode(item, fmt));
            }
            out.appendChild(frag);
            while (out.childNodes.length > 500) out.removeChild(out.firstChild);
            if (nearBottom) out.scrollTop = out.scrollHeight;
        },

        clearLog() {
            this.logs = [];
            this.pendingLogs = [];
            this.rerenderLog();
        },

        rerenderLog() {
            const out = document.getElementById('sock-log');
            if (!out) return;
            this.pendingLogs = [];
            const fmt = document.getElementById('sock-view-format')?.value || 'utf8';
            const frag = document.createDocumentFragment();
            this.logs.forEach(item => frag.appendChild(this.buildLogNode(item, fmt)));
            out.innerHTML = '';
            out.appendChild(frag);
            out.scrollTop = out.scrollHeight;
        },

        saveLog() {
            const { downloadFile, timestampSlug, showToast } = getCore();
            if (!this.logs.length) {
                showToast('暂无报文可保存', 'warning');
                return;
            }
            downloadFile(`socket-capture-${timestampSlug()}.json`, JSON.stringify(this.logs, null, 2), 'application/json;charset=utf-8');
            showToast(`已保存 ${this.logs.length} 条报文记录`, 'success');
        }
    };

    // ==================== 4. 嵌入式报文辅助工具 (P3 · 单次聚合 IPC + 防抖) ====================
    const PacketToolsModule = {
        runSeq: 0,
        debounceTimer: null,

        runAll() {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = setTimeout(() => this.runImmediate(), 130);
        },

        async runImmediate() {
            const { escapeHtml, copyText } = getCore();
            const grid = document.getElementById('pkt-result-grid');
            if (!grid || (!window.api?.analyzePacket && !window.api?.convertFormat)) return;
            const input = (document.getElementById('pkt-input')?.value || '').trim();
            const from = document.getElementById('pkt-from')?.value || 'hex';
            const to = document.getElementById('pkt-to')?.value || 'base64';
            const wordSize = parseInt(document.getElementById('pkt-word')?.value, 10) || 2;
            if (!input) {
                grid.innerHTML = '';
                return;
            }

            const seq = ++this.runSeq;
            try {
                let conv, crcData, endianRes;
                if (window.api.analyzePacket) {
                    const bundle = await window.api.analyzePacket({ input, from, to, wordSize });
                    if (seq !== this.runSeq) return;
                    if (!bundle || !bundle.ok) {
                        grid.innerHTML = `<div class="error" style="grid-column:1/-1">${escapeHtml(bundle?.error || '格式解析失败')}</div>`;
                        return;
                    }
                    conv = bundle.converted;
                    crcData = bundle.checksums;
                    endianRes = bundle.endian;
                } else {
                    conv = await window.api.convertFormat({ input, from, to });
                    if (seq !== this.runSeq) return;
                    if (!conv || !conv.ok) {
                        grid.innerHTML = `<div class="error" style="grid-column:1/-1">${escapeHtml(conv?.error || '格式解析失败')}</div>`;
                        return;
                    }
                    const hexConv = from === 'hex' ? { ok: true, output: input } : await window.api.convertFormat({ input, from, to: 'hex' });
                    const hexStr = hexConv && hexConv.ok ? hexConv.output : '';
                    const [cRes, eRes] = await Promise.all([
                        window.api.computeChecksum({ input: hexStr, encoding: 'hex' }),
                        hexStr ? window.api.swapEndian({ input: hexStr, wordSize }) : Promise.resolve({ ok: false })
                    ]);
                    if (seq !== this.runSeq) return;
                    crcData = cRes?.data;
                    endianRes = eRes;
                }

                const cells = [
                    { label: `转换结果 (${to.toUpperCase()})`, value: conv.output || '(空)', accent: true, wide: true },
                    { label: '字节长度', value: `${conv.byteLength} Bytes` }
                ];
                if (crcData) {
                    cells.push(
                        { label: 'CRC-16/Modbus', value: `${crcData.crc16Modbus} (LE: ${crcData.crc16ModbusLE})` },
                        { label: 'CRC-16/CCITT', value: crcData.crc16Ccitt },
                        { label: 'CRC-32', value: crcData.crc32 },
                        { label: 'CRC-8 / Sum8 / XOR8', value: `${crcData.crc8} / ${crcData.sum8} / ${crcData.xor8}` }
                    );
                }
                if (endianRes && (endianRes.ok || endianRes.decoded)) {
                    if (endianRes.ok) {
                        cells.push({ label: `${wordSize * 8}-bit 大小端翻转`, value: endianRes.swapped || '-' });
                    }
                    const d = endianRes.decoded || {};
                    if (d.uint16BE !== undefined) {
                        cells.push({ label: 'UInt16 BE / LE', value: `${d.uint16BE} / ${d.uint16LE}` });
                    }
                    if (d.uint32BE !== undefined) {
                        cells.push({ label: 'UInt32 BE / LE', value: `${d.uint32BE} / ${d.uint32LE}` });
                        cells.push({ label: 'Float32 BE / LE', value: `${d.float32BE} / ${d.float32LE}` });
                    }
                }
                grid.innerHTML = cells.map(c => `
                    <div class="spec-row${c.wide ? ' spec-row-wide' : ''}" data-copy="${escapeHtml(c.value)}" title="点击复制: ${escapeHtml(c.value)}" style="cursor:pointer">
                        <span class="spec-label">${escapeHtml(c.label)}</span>
                        <span class="spec-value${c.accent ? ' accent' : ''}">${escapeHtml(c.value)}</span>
                    </div>
                `).join('');
                grid.querySelectorAll('[data-copy]').forEach(el => {
                    el.addEventListener('click', () => copyText(el.dataset.copy, el.querySelector('.spec-label')?.textContent || ''));
                });
            } catch (e) {
                if (seq !== this.runSeq) return;
                grid.innerHTML = `<div class="error" style="grid-column:1/-1">${escapeHtml(e.message)}</div>`;
            }
        }
    };


    window.SocketDebugModule = SocketDebugModule;
    window.PacketToolsModule = PacketToolsModule;
})();
