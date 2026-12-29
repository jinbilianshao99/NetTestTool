/**
 * renderer-pro.js - NetTestTool Pro v1.6.0 进阶功能前端模块
 * 包含：收藏设备库、长期稳定性监控、TCP/UDP 调试助手、嵌入式报文辅助、自动化测试方案与历史报告对比。
 */
(() => {
    const getCore = () => window.NTT;

    // ==================== 1. 收藏设备库 (P1) ====================
    const DeviceLibraryModule = {
        devices: [],

        async load() {
            if (!window.api?.listDevices) return;
            try {
                this.devices = await window.api.listDevices() || [];
                this.render();
            } catch (e) {}
        },

        quickBookmark(entry) {
            const { showToast } = getCore();
            if (!entry || !entry.ip) return;
            window.api.saveDevice({
                name: entry.hostname || entry.vendor || entry.ip,
                ip: entry.ip,
                mac: entry.mac && entry.mac !== 'Unknown' ? entry.mac : '',
                vendor: entry.vendor && entry.vendor !== 'Unknown' ? entry.vendor : '',
                group: '局域网发现',
                notes: ''
            }).then(() => {
                showToast(`已收藏设备 ${entry.ip}`, 'success', 2000);
                this.load();
            }).catch(e => showToast(`收藏失败: ${e.message}`, 'error'));
        },

        editDevice(id) {
            const d = this.devices.find(item => item.id === id);
            if (!d) return;
            document.getElementById('dev-edit-id').value = d.id;
            document.getElementById('dev-name').value = d.name || '';
            document.getElementById('dev-ip').value = d.ip || '';
            document.getElementById('dev-mac').value = d.mac || '';
            document.getElementById('dev-group').value = d.group || '默认分组';
            document.getElementById('dev-notes').value = d.notes || '';
        },

        resetForm() {
            ['dev-edit-id', 'dev-name', 'dev-ip', 'dev-mac', 'dev-notes'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = '';
            });
            const grp = document.getElementById('dev-group');
            if (grp) grp.value = '默认分组';
        },

        async saveForm() {
            const { showToast } = getCore();
            const ip = (document.getElementById('dev-ip')?.value || '').trim();
            if (!ip) {
                showToast('请填写设备 IP 地址', 'warning');
                return;
            }
            const payload = {
                id: document.getElementById('dev-edit-id')?.value || undefined,
                name: (document.getElementById('dev-name')?.value || '').trim() || ip,
                ip,
                mac: (document.getElementById('dev-mac')?.value || '').trim(),
                group: (document.getElementById('dev-group')?.value || '').trim() || '默认分组',
                notes: (document.getElementById('dev-notes')?.value || '').trim()
            };
            await window.api.saveDevice(payload);
            this.resetForm();
            await this.load();
            showToast(`已保存设备: ${payload.name}`, 'success');
        },

        async remove(id) {
            const { showToast } = getCore();
            await window.api.deleteDevice(id);
            await this.load();
            showToast('已删除收藏设备', 'info', 1800);
        },

        render() {
            const { escapeHtml, QuickJump } = getCore();
            const countEl = document.getElementById('saved-devices-count');
            if (countEl) countEl.textContent = String(this.devices.length);
            const tbody = document.getElementById('saved-devices-list');
            if (!tbody) return;

            const q = (document.getElementById('dev-filter')?.value || '').trim().toLowerCase();
            const list = q ? this.devices.filter(d =>
                (d.name || '').toLowerCase().includes(q) ||
                (d.ip || '').toLowerCase().includes(q) ||
                (d.mac || '').toLowerCase().includes(q) ||
                (d.group || '').toLowerCase().includes(q) ||
                (d.notes || '').toLowerCase().includes(q)
            ) : this.devices;

            if (!list.length) {
                tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">暂无匹配的收藏设备</td></tr>';
                return;
            }

            const frag = document.createDocumentFragment();
            list.forEach(d => {
                const tr = document.createElement('tr');
                const hasMac = Boolean(d.mac);
                tr.innerHTML = `
                    <td><strong>${escapeHtml(d.name)}</strong><div class="sub-hostname">${escapeHtml(d.group || '默认分组')}</div></td>
                    <td class="mono">${escapeHtml(d.ip)}</td>
                    <td>${hasMac ? `<code>${escapeHtml(d.mac)}</code>` : '<span class="vendor-muted">-</span>'}</td>
                    <td class="vendor-muted">${escapeHtml(d.notes || '-')}</td>
                    <td>
                        <div class="row-actions">
                            <button type="button" class="btn-sm" data-act="ping">Ping</button>
                            <button type="button" class="btn-sm" data-act="port">测端口</button>
                            <button type="button" class="btn-sm" data-act="tp">测速</button>
                            <button type="button" class="btn-sm" data-act="file">传文件</button>
                            ${hasMac ? '<button type="button" class="btn-sm" data-act="wol">唤醒</button>' : ''}
                            <button type="button" class="btn-sm" data-act="edit">编辑</button>
                            <button type="button" class="btn-sm" data-act="del">删</button>
                        </div>
                    </td>
                `;
                tr.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(d.ip));
                tr.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(d.ip));
                tr.querySelector('[data-act="tp"]').addEventListener('click', () => QuickJump.toThroughput(d.ip));
                tr.querySelector('[data-act="file"]').addEventListener('click', () => QuickJump.toTransfer(d.ip));
                if (hasMac) {
                    tr.querySelector('[data-act="wol"]').addEventListener('click', () => window.DiagnosticsModule.wakeMac(d.mac));
                }
                tr.querySelector('[data-act="edit"]').addEventListener('click', () => this.editDevice(d.id));
                tr.querySelector('[data-act="del"]').addEventListener('click', () => this.remove(d.id));
                frag.appendChild(tr);
            });
            tbody.innerHTML = '';
            tbody.appendChild(frag);
        }
    };

    // ==================== 2. 长期稳定性监控 (P2) ====================
    const StabilityMonitorModule = {
        targets: [],
        hosts: new Map(),
        events: [],
        hourly: new Map(),
        startedAt: null,
        renderScheduled: false,

        setRunning(running) {
            const { StateManager, UIController } = getCore();
            StateManager.stabilityRunning = Boolean(running);
            const btn = document.getElementById('btn-stab-toggle');
            const badge = document.getElementById('stab-status-badge');
            if (btn) {
                btn.textContent = running ? '停止监控' : '开始监控';
                btn.className = running ? 'btn btn-danger' : 'btn btn-success';
            }
            if (badge && !running) {
                badge.textContent = this.targets.length ? '已停止' : '待启动';
            }
            UIController.syncGlobalStatus();
        },

        toggle() {
            const { StateManager, showToast, Prefs } = getCore();
            if (!StateManager.stabilityRunning) {
                const targets = (document.getElementById('stab-targets')?.value || '').trim();
                const interval = parseFloat(document.getElementById('stab-interval')?.value) || 2;
                const latencyAlertMs = parseInt(document.getElementById('stab-alert-ms')?.value, 10) || 150;
                const failThreshold = parseInt(document.getElementById('stab-fail-count')?.value, 10) || 2;
                if (!targets) {
                    showToast('请输入监控目标地址', 'warning');
                    return;
                }
                Prefs.save({ stabTargets: targets });
                this.targets = [];
                this.hosts.clear();
                this.events = [];
                this.hourly.clear();
                this.startedAt = new Date().toISOString();
                this.setRunning(true);
                window.api.startStability({ targets, interval, latencyAlertMs, failThreshold });
            } else {
                window.api.stopStability();
                this.setRunning(false);
            }
        },

        handleStatus(status) {
            const { showToast } = getCore();
            if (!status) return;
            if (status.error) {
                this.setRunning(false);
                showToast(status.error, 'error', 3600);
                return;
            }
            if (status.running && Array.isArray(status.targets)) {
                this.targets = status.targets.slice();
                this.hosts.clear();
                status.targets.forEach(t => {
                    this.hosts.set(t, { target: t, sent: 0, okCount: 0, sumMs: 0, lastMs: null, online: true, outages: 0 });
                });
                const badge = document.getElementById('stab-status-badge');
                if (badge) badge.textContent = `监控中 · ${status.targets.length} 节点`;
                this.setRunning(true);
                this.render();
            } else if (!status.running) {
                this.setRunning(false);
            }
        },

        handleTick(tick) {
            if (!tick || !tick.target) return;
            let h = this.hosts.get(tick.target);
            if (!h) {
                h = { target: tick.target, sent: 0, okCount: 0, sumMs: 0, lastMs: null, online: true, outages: 0 };
                this.hosts.set(tick.target, h);
                if (!this.targets.includes(tick.target)) this.targets.push(tick.target);
            }
            h.sent += 1;
            h.online = Boolean(tick.online);
            if (tick.ok && tick.rtt !== null) {
                h.okCount += 1;
                h.sumMs += Number(tick.rtt);
                h.lastMs = Number(tick.rtt);
            }

            const d = new Date(tick.timestamp || Date.now());
            const pad = n => String(n).padStart(2, '0');
            const hourKey = `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
            let bucket = this.hourly.get(hourKey);
            if (!bucket) {
                bucket = { key: hourKey, sent: 0, lost: 0, okCount: 0, sumMs: 0 };
                this.hourly.set(hourKey, bucket);
            }
            bucket.sent += 1;
            if (tick.ok && tick.rtt !== null) {
                bucket.okCount += 1;
                bucket.sumMs += Number(tick.rtt);
            } else {
                bucket.lost += 1;
            }

            if (!this.renderScheduled) {
                this.renderScheduled = true;
                requestAnimationFrame(() => {
                    this.renderScheduled = false;
                    this.render();
                });
            }
        },

        handleEvent(evt) {
            const { showToast } = getCore();
            if (!evt) return;
            if (evt.type === 'outage') {
                const h = this.hosts.get(evt.target);
                if (h) h.outages += 1;
                showToast(evt.message, 'error', 4000);
            } else if (evt.type === 'recovery') {
                showToast(evt.message, 'success', 3000);
            } else if (evt.type === 'alert') {
                showToast(evt.message, 'warning', 2800);
            }
            this.events.unshift({
                time: new Date(evt.timestamp || Date.now()).toLocaleTimeString(),
                type: evt.type,
                message: evt.message
            });
            if (this.events.length > 200) this.events.pop();
            this.renderEvents();
        },

        clearEvents() {
            this.events = [];
            this.renderEvents();
        },

        render() {
            const { escapeHtml } = getCore();
            const tbody = document.getElementById('stab-hosts-list');
            if (tbody) {
                if (!this.targets.length) {
                    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">启动长期稳定性监控后，将自动统计可用率、每小时指标与断网/恢复事件</td></tr>';
                } else {
                    const frag = document.createDocumentFragment();
                    this.targets.forEach(t => {
                        const h = this.hosts.get(t);
                        if (!h) return;
                        const avail = h.sent > 0 ? (h.okCount / h.sent) * 100 : 100;
                        const avg = h.okCount > 0 ? `${(h.sumMs / h.okCount).toFixed(1)} ms` : '-';
                        const last = h.lastMs !== null ? `${h.lastMs.toFixed(1)} ms` : '-';
                        const availCls = avail >= 99.5 ? 'color:var(--success)' : avail >= 95 ? 'color:var(--warning)' : 'color:var(--danger)';
                        const tr = document.createElement('tr');
                        tr.innerHTML = `
                            <td class="mono">${escapeHtml(h.target)}</td>
                            <td><span class="badge ${h.online ? 'badge-open' : 'badge-error'}">${h.online ? '在线' : '离线'}</span></td>
                            <td class="mono" style="${availCls}">${avail.toFixed(2)}%</td>
                            <td class="mono">${avg} / ${last}</td>
                            <td class="mono">${h.okCount} / ${h.sent}</td>
                            <td class="mono">${h.outages} 次</td>
                        `;
                        frag.appendChild(tr);
                    });
                    tbody.innerHTML = '';
                    tbody.appendChild(frag);
                }
            }

            const hourlyBody = document.getElementById('stab-hourly-list');
            if (hourlyBody) {
                const buckets = Array.from(this.hourly.values()).reverse().slice(0, 24);
                if (!buckets.length) {
                    hourlyBody.innerHTML = '<tr><td colspan="4" class="empty-cell">等待采样汇总</td></tr>';
                } else {
                    hourlyBody.innerHTML = buckets.map(b => {
                        const avail = b.sent > 0 ? ((b.okCount / b.sent) * 100).toFixed(1) : '100.0';
                        const avg = b.okCount > 0 ? `${(b.sumMs / b.okCount).toFixed(1)} ms` : '-';
                        return `<tr><td class="mono">${escapeHtml(b.key)}</td><td class="mono">${b.sent} / ${b.lost}</td><td class="mono">${avail}%</td><td class="mono">${avg}</td></tr>`;
                    }).join('');
                }
            }
            this.renderEvents();
        },

        renderEvents() {
            const { escapeHtml } = getCore();
            const tbody = document.getElementById('stab-timeline-list');
            if (!tbody) return;
            if (!this.events.length) {
                tbody.innerHTML = '<tr><td colspan="3" class="empty-cell">暂无异常事件</td></tr>';
                return;
            }
            const labelMap = {
                outage: ['离线', 'badge-error'],
                recovery: ['恢复', 'badge-open'],
                alert: ['告警', 'badge-timeout']
            };
            tbody.innerHTML = this.events.slice(0, 100).map(e => {
                const [lbl, cls] = labelMap[e.type] || [e.type, 'badge-neutral'];
                return `<tr><td class="mono">${escapeHtml(e.time)}</td><td><span class="badge ${cls}">${lbl}</span></td><td>${escapeHtml(e.message)}</td></tr>`;
            }).join('');
        },

        async saveReport() {
            const { showToast } = getCore();
            if (!this.targets.length) {
                showToast('暂无稳定性监控数据可保存', 'warning');
                return;
            }
            let totalSent = 0, totalOk = 0, totalOutages = 0;
            const steps = this.targets.map(t => {
                const h = this.hosts.get(t);
                totalSent += h.sent; totalOk += h.okCount; totalOutages += h.outages;
                const avail = h.sent > 0 ? ((h.okCount / h.sent) * 100).toFixed(2) : '0';
                return {
                    name: '稳定性监控',
                    target: t,
                    passed: Number(avail) >= 99 && h.online,
                    summary: `可用率 ${avail}% · 成功 ${h.okCount}/${h.sent} · 中断 ${h.outages} 次`
                };
            });
            const overallAvail = totalSent > 0 ? ((totalOk / totalSent) * 100).toFixed(2) : '0';
            await window.api.saveTestHistory({
                category: '稳定性监控',
                title: `稳定性监控 (${this.targets.join(', ')})`,
                passed: totalOutages === 0 && Number(overallAvail) >= 99,
                summary: `总可用率 ${overallAvail}% · 监控 ${this.targets.length} 节点 · 中断 ${totalOutages} 次`,
                params: { 监控目标: this.targets.join(', '), 开始时间: this.startedAt || '-' },
                metrics: { 总可用率: `${overallAvail}%`, 总发包: totalSent, 中断事件: totalOutages },
                steps,
                logs: this.events.map(e => `[${e.time}] [${e.type}] ${e.message}`)
            });
            TestHistoryModule.load();
            showToast('已保存到本地测试报告库', 'success');
        },

        exportCsv() {
            const { csvCell, downloadFile, timestampSlug, showToast } = getCore();
            if (!this.targets.length) {
                showToast('暂无监控数据可导出', 'warning');
                return;
            }
            const rows = [['Target', 'Online', 'Availability_Pct', 'Sent', 'Received', 'Avg_ms', 'Outages']];
            this.targets.forEach(t => {
                const h = this.hosts.get(t);
                const avail = h.sent > 0 ? ((h.okCount / h.sent) * 100).toFixed(2) : '0.00';
                const avg = h.okCount > 0 ? (h.sumMs / h.okCount).toFixed(1) : '';
                rows.push([h.target, h.online ? 'ONLINE' : 'OFFLINE', avail, h.sent, h.okCount, avg, h.outages]);
            });
            const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
            downloadFile(`stability-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
            showToast('稳定性统计已导出 CSV', 'success');
        }
    };

    // ==================== 3. TCP / UDP 调试助手 (P1) ====================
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
            const tx = document.getElementById('sock-tx-stat');
            const rx = document.getElementById('sock-rx-stat');
            if (tx) tx.textContent = `TX: ${formatBytes(stats.txBytes)} (${stats.txPackets})`;
            if (rx) rx.textContent = `RX: ${formatBytes(stats.rxBytes)} (${stats.rxPackets})`;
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

    // ==================== 5. 自动化测试方案 (P2) ====================
    const AutomationModule = {
        suites: [],
        currentSuite: { id: '', name: '基础网络连通性验收', repeat: 1, steps: [] },
        latestResults: [],
        latestReport: null,

        switchTab(tab) {
            document.querySelectorAll('#automation .mode-btn').forEach(btn => {
                btn.classList.toggle('active', btn.getAttribute('data-mode') === tab);
            });
            const s = document.getElementById('auto-panel-suites');
            const h = document.getElementById('auto-panel-history');
            if (s) s.style.display = tab === 'suites' ? 'block' : 'none';
            if (h) h.style.display = tab === 'history' ? 'block' : 'none';
            if (tab === 'history') TestHistoryModule.load();
        },

        async loadSuites() {
            if (!window.api?.listSuites) return;
            try {
                this.suites = await window.api.listSuites() || [];
                this.renderSuiteSelector();
                if (this.suites.length) {
                    this.selectSuiteById(this.suites[0].id);
                }
            } catch (e) {}
        },

        renderSuiteSelector() {
            const { escapeHtml } = getCore();
            const sel = document.getElementById('auto-suite-select');
            if (!sel) return;
            sel.innerHTML = this.suites.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${(s.steps || []).length} 步)</option>`).join('');
            if (this.currentSuite.id && this.suites.some(s => s.id === this.currentSuite.id)) {
                sel.value = this.currentSuite.id;
            }
        },

        selectSuiteById(id) {
            const found = this.suites.find(s => s.id === id);
            if (!found) return;
            this.currentSuite = { ...found, steps: (found.steps || []).map(st => ({ ...st })) };
            document.getElementById('auto-suite-name').value = this.currentSuite.name || '';
            document.getElementById('auto-suite-repeat').value = this.currentSuite.repeat || 1;
            this.renderSteps();
        },

        loadSelectedSuite() {
            const id = document.getElementById('auto-suite-select')?.value;
            if (id) this.selectSuiteById(id);
        },

        newSuite() {
            this.currentSuite = { id: '', name: '新建验收方案', repeat: 1, steps: [] };
            document.getElementById('auto-suite-name').value = this.currentSuite.name;
            document.getElementById('auto-suite-repeat').value = 1;
            this.renderSteps();
        },

        addStep() {
            const { showToast } = getCore();
            const type = document.getElementById('auto-add-type')?.value || 'ping';
            const target = (document.getElementById('auto-add-target')?.value || '').trim();
            const param = (document.getElementById('auto-add-param')?.value || '').trim();
            if (!target) {
                showToast('请填写步骤目标地址或 URL', 'warning');
                return;
            }
            const step = { id: `st-${Date.now()}`, type, target };
            if (type === 'ping') {
                step.name = `Ping ${target}`;
                step.count = 4;
                step.maxAvgMs = Number(param) > 0 ? Number(param) : 100;
                step.maxLossPct = 0;
            } else if (type === 'port') {
                step.port = parseInt(param, 10) || 443;
                step.name = `端口 ${target}:${step.port}`;
                step.expectOpen = true;
            } else if (type === 'dns') {
                step.recordType = (param || 'A').toUpperCase();
                step.name = `DNS ${target}`;
            } else if (type === 'http') {
                step.expectStatus = parseInt(param, 10) || 200;
                step.maxTotalMs = 3000;
                step.name = `HTTP ${target}`;
            } else if (type === 'iperf') {
                step.port = 5201;
                step.duration = 3;
                step.minMbps = Number(param) > 0 ? Number(param) : 50;
                step.name = `iPerf ${target}`;
            }
            this.currentSuite.steps.push(step);
            document.getElementById('auto-add-target').value = '';
            document.getElementById('auto-add-param').value = '';
            this.renderSteps();
        },

        removeStep(idx) {
            this.currentSuite.steps.splice(idx, 1);
            this.renderSteps();
        },

        async saveCurrentSuite() {
            const { showToast } = getCore();
            const name = (document.getElementById('auto-suite-name')?.value || '').trim() || '未命名方案';
            const repeat = parseInt(document.getElementById('auto-suite-repeat')?.value, 10) || 1;
            const saved = await window.api.saveSuite({
                id: this.currentSuite.id || undefined,
                name,
                repeat,
                steps: this.currentSuite.steps
            });
            this.currentSuite = saved;
            await this.loadSuites();
            this.selectSuiteById(saved.id);
            showToast(`方案「${saved.name}」已保存到本地`, 'success');
        },

        renderSteps() {
            const { escapeHtml } = getCore();
            const tbody = document.getElementById('auto-steps-list');
            if (!tbody) return;
            if (!this.currentSuite.steps.length) {
                tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">请使用上方「新增步骤」添加测试项</td></tr>';
                return;
            }
            const frag = document.createDocumentFragment();
            this.currentSuite.steps.forEach((s, idx) => {
                const tr = document.createElement('tr');
                let desc = s.target;
                if (s.type === 'ping') desc = `${s.target} (≤${s.maxAvgMs || 100}ms, 丢包≤${s.maxLossPct ?? 0}%)`;
                else if (s.type === 'port') desc = `${s.target}:${s.port} (${s.expectOpen !== false ? '期望开放' : '期望关闭'})`;
                else if (s.type === 'http') desc = `${s.target} (HTTP ${s.expectStatus || 200}, ≤${s.maxTotalMs || 3000}ms)`;
                else if (s.type === 'iperf') desc = `${s.target}:${s.port || 5201} (≥${s.minMbps || 50} Mbps)`;
                tr.innerHTML = `
                    <td class="mono">${idx + 1}</td>
                    <td><span class="badge badge-type">${escapeHtml(String(s.type).toUpperCase())}</span></td>
                    <td class="mono">${escapeHtml(desc)}</td>
                    <td><button type="button" class="btn-sm" data-idx="${idx}">移除</button></td>
                `;
                tr.querySelector('button').addEventListener('click', () => this.removeStep(idx));
                frag.appendChild(tr);
            });
            tbody.innerHTML = '';
            tbody.appendChild(frag);
        },

        setRunning(running) {
            const { StateManager, UIController } = getCore();
            StateManager.autoRunning = Boolean(running);
            const btn = document.getElementById('btn-auto-run');
            if (btn) {
                btn.textContent = running ? '停止执行' : '执行方案';
                btn.className = running ? 'btn btn-danger' : 'btn btn-success';
            }
            UIController.syncGlobalStatus();
        },

        async toggleRun() {
            const { StateManager, showToast } = getCore();
            if (!StateManager.autoRunning) {
                if (!this.currentSuite.steps.length) {
                    showToast('请至少添加 1 个测试步骤', 'warning');
                    return;
                }
                this.latestResults = [];
                this.latestReport = null;
                this.renderResults();
                const card = document.getElementById('auto-progress');
                if (card) card.style.display = 'block';
                const bar = document.getElementById('auto-progress-bar');
                if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
                this.setRunning(true);
                const suitePayload = {
                    name: (document.getElementById('auto-suite-name')?.value || '').trim() || '自动化验收方案',
                    repeat: parseInt(document.getElementById('auto-suite-repeat')?.value, 10) || 1,
                    steps: this.currentSuite.steps
                };
                const res = await window.api.runAutomationSuite(suitePayload);
                if (!res || !res.ok) {
                    this.setRunning(false);
                    showToast(res?.error || '执行失败', 'error');
                }
            } else {
                window.api.stopAutomationSuite();
                this.setRunning(false);
            }
        },

        handleStepResult(stepRes) {
            if (!stepRes) return;
            this.latestResults.push(stepRes);
            this.renderResults();
        },

        handleStatus(status) {
            const { showToast } = getCore();
            if (!status) return;
            const bar = document.getElementById('auto-progress-bar');
            const txt = document.getElementById('auto-progress-text');
            const pct = document.getElementById('auto-progress-percent');
            const badge = document.getElementById('auto-verdict-badge');

            if (bar && status.percent !== undefined) bar.style.width = `${status.percent}%`;
            if (pct && status.percent !== undefined) pct.textContent = `${status.percent}%`;
            if (txt && status.message) txt.textContent = status.message;

            if (!status.running) {
                this.setRunning(false);
                if (status.report) {
                    this.latestReport = status.report;
                    if (badge) {
                        badge.className = status.report.passed ? 'badge badge-open' : 'badge badge-error';
                        badge.textContent = status.report.passed ? '验收通过' : '存在未通过';
                    }
                    if (bar) bar.className = status.report.passed ? 'progress-bar-fill done' : 'progress-bar-fill error';
                    TestHistoryModule.load();
                    showToast(status.message || '自动化测试完成', status.report.passed ? 'success' : 'warning', 3200);
                }
            }
        },

        renderResults() {
            const { escapeHtml } = getCore();
            const tbody = document.getElementById('auto-results-list');
            if (!tbody) return;
            if (!this.latestResults.length) {
                tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">点击「执行方案」顺序运行并生成验收报告</td></tr>';
                return;
            }
            tbody.innerHTML = this.latestResults.map(r => `
                <tr>
                    <td>${escapeHtml(r.name)}${r.round > 1 ? ` <span class="vendor-muted">#${r.round}</span>` : ''}</td>
                    <td class="mono">${escapeHtml(r.target)}</td>
                    <td class="mono">${escapeHtml(r.summary)}</td>
                    <td><span class="badge ${r.passed ? 'badge-open' : 'badge-error'}">${r.passed ? 'PASS' : 'FAIL'}</span></td>
                </tr>
            `).join('');
        },

        async exportLatestHtml() {
            const { showToast, downloadFile, timestampSlug } = getCore();
            if (!this.latestReport) {
                showToast('请先运行一次自动化方案以生成报告', 'warning');
                return;
            }
            const res = await window.api.generateHtmlReport(this.latestReport);
            if (res && res.ok) {
                downloadFile(`report-auto-${timestampSlug()}.html`, res.html, 'text/html;charset=utf-8');
                showToast('HTML 报告已导出', 'success');
            }
        }
    };

    // ==================== 6. 测试历史与报告对比库 (P1) ====================
    const TestHistoryModule = {
        records: [],

        async load() {
            if (!window.api?.listTestHistory) return;
            try {
                this.records = await window.api.listTestHistory() || [];
                this.render();
            } catch (e) {}
        },

        render() {
            const { escapeHtml } = getCore();
            const countEl = document.getElementById('test-history-count');
            if (countEl) countEl.textContent = String(this.records.length);
            const tbody = document.getElementById('test-history-list');
            if (!tbody) return;

            const cat = document.getElementById('history-cat-filter')?.value || 'ALL';
            const list = cat === 'ALL' ? this.records : this.records.filter(r => r.category === cat);
            if (!list.length) {
                tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">暂无匹配的测试历史记录</td></tr>';
                return;
            }

            const frag = document.createDocumentFragment();
            list.forEach(r => {
                const tr = document.createElement('tr');
                const ts = r.timestamp ? new Date(r.timestamp).toLocaleString() : '-';
                tr.innerHTML = `
                    <td><input type="checkbox" class="history-cmp-chk" value="${escapeHtml(r.id)}"></td>
                    <td><span class="badge badge-type">${escapeHtml(r.category)}</span></td>
                    <td><strong>${escapeHtml(r.title)}</strong><div class="sub-hostname">${escapeHtml(r.summary || '')}</div></td>
                    <td><span class="badge ${r.passed ? 'badge-open' : 'badge-error'}">${r.passed ? 'PASS' : 'FAIL'}</span></td>
                    <td class="mono">${escapeHtml(ts)}</td>
                    <td>
                        <div class="row-actions">
                            <button type="button" class="btn-sm" data-act="html">HTML</button>
                            <button type="button" class="btn-sm" data-act="json">JSON</button>
                            <button type="button" class="btn-sm" data-act="del">删除</button>
                        </div>
                    </td>
                `;
                tr.querySelector('[data-act="html"]').addEventListener('click', () => this.exportOneHtml(r));
                tr.querySelector('[data-act="json"]').addEventListener('click', () => this.exportOneJson(r));
                tr.querySelector('[data-act="del"]').addEventListener('click', () => this.deleteOne(r.id));
                frag.appendChild(tr);
            });
            tbody.innerHTML = '';
            tbody.appendChild(frag);
        },

        async exportOneHtml(record) {
            const { downloadFile, timestampSlug, showToast } = getCore();
            const res = await window.api.generateHtmlReport(record);
            if (res && res.ok) {
                downloadFile(`report-${timestampSlug()}.html`, res.html, 'text/html;charset=utf-8');
                showToast('已导出 HTML 报告', 'success');
            }
        },

        exportOneJson(record) {
            const { downloadFile, timestampSlug, showToast } = getCore();
            downloadFile(`report-${timestampSlug()}.json`, JSON.stringify(record, null, 2), 'application/json;charset=utf-8');
            showToast('已导出 JSON 报告', 'success');
        },

        exportAllCsv() {
            const { csvCell, downloadFile, timestampSlug, showToast } = getCore();
            if (!this.records.length) {
                showToast('暂无历史记录可导出', 'warning');
                return;
            }
            const rows = [['Timestamp', 'Category', 'Title', 'Passed', 'Summary', 'Metrics']];
            this.records.forEach(r => rows.push([r.timestamp, r.category, r.title, r.passed ? 'PASS' : 'FAIL', r.summary || '', JSON.stringify(r.metrics || {})]));
            const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
            downloadFile(`test-history-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
            showToast(`已导出 ${this.records.length} 条历史记录`, 'success');
        },

        compareSelected() {
            const { escapeHtml, showToast } = getCore();
            const checked = Array.from(document.querySelectorAll('.history-cmp-chk:checked')).map(el => el.value);
            if (checked.length !== 2) {
                showToast('请正好勾选 2 条测试记录进行横向对比', 'warning');
                return;
            }
            const a = this.records.find(r => r.id === checked[0]);
            const b = this.records.find(r => r.id === checked[1]);
            if (!a || !b) return;
            const card = document.getElementById('history-compare-card');
            const body = document.getElementById('history-compare-body');
            if (!card || !body) return;
            const renderCol = (rec) => {
                const metricsHtml = Object.entries(rec.metrics || {}).map(([k, v]) =>
                    `<div class="spec-row"><span class="spec-label">${escapeHtml(k)}</span><span class="spec-value">${escapeHtml(v)}</span></div>`
                ).join('');
                return `<div class="compare-col"><h5>${escapeHtml(rec.title)}</h5><div class="sub-hint" style="margin-bottom:8px">${escapeHtml(new Date(rec.timestamp).toLocaleString())} · ${escapeHtml(rec.summary || '')}</div><div class="info-specs">${metricsHtml || '<div class="vendor-muted">无指标明细</div>'}</div></div>`;
            };
            body.innerHTML = `<div class="compare-grid">${renderCol(a)}${renderCol(b)}</div>`;
            card.style.display = 'block';
        },

        closeCompare() {
            const card = document.getElementById('history-compare-card');
            if (card) card.style.display = 'none';
        },

        async deleteOne(id) {
            await window.api.deleteTestHistory(id);
            await this.load();
        },

        async clearAll() {
            const { showToast } = getCore();
            await window.api.clearTestHistory();
            await this.load();
            showToast('已清空测试历史库', 'info');
        }
    };

    // ==================== 7. 全局快速命令面板 (Ctrl+K / Cmd+K) ====================
    const CommandPaletteModule = {
        isOpen: false,
        items: [],
        activeIndex: 0,

        buildAllItems() {
            const { UIController, ThemeController, QuickJump, NetworkInfoModule, NetworkScanModule, copyText } = getCore();
            const list = [
                { group: '页面导航', title: '网络信息与网卡监控', hint: 'Ctrl+1 · 实时流量 / ARP / 路由 / 端口', keywords: 'info nic arp route port 网卡 路由 监控', run: () => UIController.showTab('info') },
                { group: '页面导航', title: '网段扫描与设备库', hint: 'Ctrl+2 · 局域网探测与收藏设备', keywords: 'scan lan device subnet 网段 扫描 设备 收藏', run: () => UIController.showTab('scan') },
                { group: '页面导航', title: 'Ping 延迟与稳定性监控', hint: 'Ctrl+3 · P95 曲线 / 多目标 / 长期可用率', keywords: 'ping latency p95 jitter stability 延迟 监控', run: () => UIController.showTab('ping') },
                { group: '页面导航', title: '吞吐量测试 (iPerf 2)', hint: 'Ctrl+4 · 多流 / 双向 / 速率阶梯 / TCP vs UDP', keywords: 'iperf throughput speed bandwidth ladder 吞吐 测速 带宽', run: () => UIController.showTab('throughput') },
                { group: '页面导航', title: '文件传输中心 (HRUFT / TCP)', hint: 'Ctrl+5 · BLAKE3 持续接收 / 原子落盘 / ACK', keywords: 'transfer file hruft tcp send recv 文件 传输', run: () => UIController.showTab('transfer') },
                { group: '页面导航', title: 'TCP / UDP 调试助手', hint: 'Ctrl+6 · Client / Server / 广播组播 / HEX', keywords: 'socket tcp udp hex debug 调试 助手 报文', run: () => UIController.showTab('socket') },
                { group: '页面导航', title: '综合网络诊断 (分层排障)', hint: 'Ctrl+7 · 网卡 → 网关 → DNS → ICMP → TCP', keywords: 'diag layered dns port trace 诊断 分层 排障', run: () => { window.DiagnosticsModule?.switchSubTab('layered'); UIController.showTab('diagnostics'); } },
                { group: '页面导航', title: 'HTTP / HTTPS 接口调试', hint: 'GET/POST/PUT · 耗时瀑布 · TLS 证书', keywords: 'http https api post tls ssl 证书 接口', run: () => { window.DiagnosticsModule?.switchSubTab('http'); UIController.showTab('diagnostics'); } },
                { group: '页面导航', title: '嵌入式报文辅助 & 子网计算器', hint: 'HEX/Base64 · 大小端 · CRC-16 Modbus · CIDR', keywords: 'crc modbus hex base64 endian subnet cidr wol 报文 子网 校验', run: () => { window.DiagnosticsModule?.switchSubTab('tools'); UIController.showTab('diagnostics'); } },
                { group: '页面导航', title: '自动化测试与历史报告', hint: 'Ctrl+8 · 多步骤验收方案 · 历史对比 · HTML', keywords: 'auto suite report history csv html 自动化 报告 对比', run: () => UIController.showTab('automation') },
                { group: '快捷操作', title: '切换深色 / 浅色主题', hint: '立即切换日间工程模式或深色模式', keywords: 'theme dark light 主题 浅色 深色 切换', run: () => ThemeController.toggle() },
                { group: '快捷操作', title: '开启 / 停止网卡实时流量监控', hint: '实时绘制网卡收发速率曲线', keywords: 'nic monitor traffic 流量 网卡 监控', run: () => { UIController.showTab('info'); NetworkInfoModule.toggleNicMonitor(); } },
                { group: '快捷操作', title: '刷新全部网络状态与路由表', hint: '重新采集接口、ARP、监听端口与路由', keywords: 'refresh reload 刷新 状态', run: () => { UIController.showTab('info'); NetworkInfoModule.refreshAll(); } },
                { group: '快捷操作', title: '紧急停止全部运行中任务', hint: '立即中止 Ping、测速、扫描、Socket 与传输', keywords: 'stop all kill cancel 停止 全部 中止', run: () => UIController.stopAllTasks() }
            ];

            (DeviceLibraryModule.devices || []).slice(0, 12).forEach(d => {
                list.push({
                    group: '收藏设备',
                    title: `Ping ${d.name} (${d.ip})`,
                    hint: `${d.group || '默认分组'}${d.mac ? ' · ' + d.mac : ''}`,
                    keywords: `device ping ${d.name} ${d.ip} ${d.mac || ''} ${d.group || ''}`,
                    run: () => QuickJump.toPing(d.ip)
                });
                list.push({
                    group: '收藏设备',
                    title: `端口探测 ${d.name} (${d.ip})`,
                    hint: '跳转到 TCP 端口探测并自动填入地址',
                    keywords: `device port ${d.name} ${d.ip}`,
                    run: () => QuickJump.toPortScan(d.ip)
                });
            });

            (NetworkScanModule?.devices || []).slice(0, 8).forEach(d => {
                list.push({
                    group: '局域网发现',
                    title: `Ping ${d.ip}${d.hostname ? ' · ' + d.hostname : ''}`,
                    hint: `${d.vendor || 'Unknown'} · ${d.time || ''}`,
                    keywords: `lan scan ${d.ip} ${d.hostname || ''} ${d.vendor || ''}`,
                    run: () => QuickJump.toPing(d.ip)
                });
            });

            (NetworkInfoModule?.lastInterfaces || []).forEach(i => {
                list.push({
                    group: '本机网卡',
                    title: `复制 ${i.name} IP (${i.ip})`,
                    hint: `${i.cidr || i.ip} · MAC ${i.mac || '-'}`,
                    keywords: `nic copy ip ${i.name} ${i.ip} ${i.mac || ''}`,
                    run: () => copyText(i.ip, i.name)
                });
            });

            return list;
        },

        open() {
            const overlay = document.getElementById('cmd-palette-overlay');
            const input = document.getElementById('cmd-palette-input');
            if (!overlay || !input) return;
            this.isOpen = true;
            this.activeIndex = 0;
            overlay.style.display = 'flex';
            input.value = '';
            this.filter();
            requestAnimationFrame(() => input.focus());
        },

        close() {
            const overlay = document.getElementById('cmd-palette-overlay');
            if (overlay) overlay.style.display = 'none';
            this.isOpen = false;
        },

        toggle() {
            if (this.isOpen) this.close();
            else this.open();
        },

        filter() {
            const q = (document.getElementById('cmd-palette-input')?.value || '').trim().toLowerCase();
            const all = this.buildAllItems();
            this.items = q
                ? all.filter(it => `${it.title} ${it.hint} ${it.group} ${it.keywords || ''}`.toLowerCase().includes(q))
                : all;
            this.activeIndex = 0;
            this.render();
        },

        render() {
            const { escapeHtml } = getCore();
            const listEl = document.getElementById('cmd-palette-list');
            if (!listEl) return;
            if (!this.items.length) {
                listEl.innerHTML = '<div class="cmd-empty">未找到匹配的模块、设备或命令</div>';
                return;
            }
            const frag = document.createDocumentFragment();
            this.items.slice(0, 24).forEach((item, idx) => {
                const row = document.createElement('button');
                row.type = 'button';
                row.className = `cmd-item${idx === this.activeIndex ? ' active' : ''}`;
                row.innerHTML = `
                    <div class="cmd-item-main">
                        <span class="cmd-item-title">${escapeHtml(item.title)}</span>
                        <span class="cmd-item-hint">${escapeHtml(item.hint)}</span>
                    </div>
                    <span class="badge badge-neutral">${escapeHtml(item.group)}</span>
                `;
                row.addEventListener('mouseenter', () => {
                    this.activeIndex = idx;
                    listEl.querySelectorAll('.cmd-item').forEach((el, i) => el.classList.toggle('active', i === idx));
                });
                row.addEventListener('click', () => this.execute(idx));
                frag.appendChild(row);
            });
            listEl.innerHTML = '';
            listEl.appendChild(frag);
        },

        handleKey(e) {
            if (!this.isOpen) return;
            const visibleCount = Math.min(24, this.items.length);
            if (e.key === 'Escape') {
                e.preventDefault();
                this.close();
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (visibleCount > 0) {
                    this.activeIndex = (this.activeIndex + 1) % visibleCount;
                    this.render();
                    document.querySelector('#cmd-palette-list .cmd-item.active')?.scrollIntoView({ block: 'nearest' });
                }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (visibleCount > 0) {
                    this.activeIndex = (this.activeIndex - 1 + visibleCount) % visibleCount;
                    this.render();
                    document.querySelector('#cmd-palette-list .cmd-item.active')?.scrollIntoView({ block: 'nearest' });
                }
            } else if (e.key === 'Enter') {
                e.preventDefault();
                this.execute(this.activeIndex);
            }
        },

        execute(idx) {
            const item = this.items[idx];
            if (!item) return;
            this.close();
            try { item.run(); } catch (e) {}
        }
    };

    window.DeviceLibraryModule = DeviceLibraryModule;
    window.StabilityMonitorModule = StabilityMonitorModule;
    window.SocketDebugModule = SocketDebugModule;
    window.PacketToolsModule = PacketToolsModule;
    window.AutomationModule = AutomationModule;
    window.TestHistoryModule = TestHistoryModule;
    window.CommandPaletteModule = CommandPaletteModule;

    document.addEventListener('DOMContentLoaded', () => {
        const saved = getCore()?.Prefs?.load() || {};
        if (saved.stabTargets && document.getElementById('stab-targets')) {
            document.getElementById('stab-targets').value = saved.stabTargets;
        }

        DeviceLibraryModule.load();
        AutomationModule.loadSuites();
        TestHistoryModule.load();
        PacketToolsModule.runImmediate();

        document.getElementById('sock-send-input')?.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                SocketDebugModule.sendOnce();
            }
        });
        document.getElementById('cmd-palette-input')?.addEventListener('keydown', (e) => CommandPaletteModule.handleKey(e));

        window.api?.onStabilityStatus?.(s => StabilityMonitorModule.handleStatus(s));
        window.api?.onStabilityTick?.(t => StabilityMonitorModule.handleTick(t));
        window.api?.onStabilityEvent?.(e => StabilityMonitorModule.handleEvent(e));

        window.api?.onSocketStatus?.(s => SocketDebugModule.handleStatus(s));
        window.api?.onSocketData?.(d => SocketDebugModule.handleData(d));
        window.api?.onSocketClients?.(list => SocketDebugModule.handleClients(list));
        window.api?.onSocketStats?.(st => SocketDebugModule.handleStats(st));
        window.api?.onSocketEvent?.(ev => SocketDebugModule.handleEvent(ev));

        window.api?.onAutoStatus?.(s => AutomationModule.handleStatus(s));
        window.api?.onAutoStepResult?.(r => AutomationModule.handleStepResult(r));
    });
})();
