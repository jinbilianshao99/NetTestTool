(() => {
    'use strict';
    /* 收藏设备管理库 & 长期网络稳定性监控 */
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
                this.activeRunId = null;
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
            if (status.runId !== undefined) {
                if (status.running) this.activeRunId = status.runId;
                else if (this.activeRunId !== null && this.activeRunId !== undefined && status.runId < this.activeRunId) return;
            }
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
            if (tick.runId !== undefined && this.activeRunId !== null && this.activeRunId !== undefined && tick.runId !== this.activeRunId) return;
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
            if (evt.runId !== undefined && this.activeRunId !== null && this.activeRunId !== undefined && evt.runId !== this.activeRunId) return;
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
            window.TestHistoryModule?.load();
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

    window.DeviceLibraryModule = DeviceLibraryModule;
    window.StabilityMonitorModule = StabilityMonitorModule;
})();
