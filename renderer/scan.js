(() => {
    'use strict';
    /* 网段扫描（支持 /32 与范围预览）及发现主机列表 */
    const { StateManager, showToast, escapeHtml, ipToInt, csvCell, downloadFile, timestampSlug, UIController, QuickJump } = window.NTT;

// ==================== 7. 网段扫描模块 ====================
const NetworkScanModule = {
    devices: [],
    renderScheduled: false,
    activeRunId: null,

    switchSubTab(tab) {
        document.querySelectorAll('#scan .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === tab);
        });
        const d = document.getElementById('scan-panel-discover');
        const lib = document.getElementById('scan-panel-devices');
        if (d) d.style.display = tab === 'discover' ? 'block' : 'none';
        if (lib) lib.style.display = tab === 'devices' ? 'block' : 'none';
        if (tab === 'devices') window.DeviceLibraryModule?.load();
    },

    async updateRangePreview() {
        const preview = document.getElementById('scan-range-preview');
        const select = document.getElementById('scan-interface');
        if (!preview || !select || !select.value) return;
        const opt = select.options[select.selectedIndex];
        const ip = select.value;
        const iface = (window.NetworkInfoModule?.lastInterfaces || []).find(i => i.ip === ip);
        const netmask = opt?.dataset?.netmask || (iface ? iface.netmask : '');
        if (!window.api?.previewScanRange) return;
        try {
            const res = await window.api.previewScanRange({ ip, netmask });
            if (res && res.ok && res.data) {
                const d = res.data;
                const clampTxt = d.clamped ? ` · 原始 ${d.cidr} (${d.originalHosts.toLocaleString()} 主机) 已安全收敛至 ${d.scanCidr}` : '';
                preview.textContent = `真实网段: ${d.cidr} · 预计扫描 ${d.count} 个地址 (${d.firstIp} – ${d.lastIp})${clampTxt}`;
            }
        } catch (e) {}
    },

    toggle() {
        const btn = document.getElementById('btn-scan');
        if (!StateManager.isScanning) {
            const select = document.getElementById('scan-interface');
            const selectedIp = select ? select.value : '';
            if (!selectedIp) { showToast('请先选择要扫描的网卡网段', 'warning'); return; }
            const selectedOpt = select.options[select.selectedIndex];
            const iface = (window.NetworkInfoModule?.lastInterfaces || []).find(i => i.ip === selectedIp);
            const customMask = selectedOpt?.dataset?.netmask || '';
            const config = {
                ip: selectedIp,
                netmask: customMask || (iface ? iface.netmask : undefined),
                timeout: parseInt(document.getElementById('scan-timeout').value, 10) || 250
            };

            this.devices = [];
            this.activeRunId = null;
            this.renderDevices();
            const progressCard = document.getElementById('scan-progress');
            if (progressCard) progressCard.style.display = 'block';
            const bar = document.getElementById('scan-progress-bar');
            if (bar) bar.className = 'progress-bar-fill';
            const txt = document.getElementById('scan-progress-text');
            if (txt) { txt.textContent = '准备扫描...'; txt.style.color = ''; }
            UIController.updateProgress('scan-progress-bar', 'scan-progress-percent', 0, '0%');

            window.api.startScan(config);
            StateManager.isScanning = true;
            btn.textContent = '停止扫描';
            btn.className = 'btn btn-danger';
        } else {
            window.api.stopScan();
            StateManager.isScanning = false;
            btn.textContent = '开始扫描';
            btn.className = 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    handleStatus(data) {
        if (!data) return;
        if (data.runId !== undefined) {
            if (data.status === 'scanning' || data.status === 'running') this.activeRunId = data.runId;
            else if (this.activeRunId !== null && data.runId < this.activeRunId) return;
        }
        const progressBar = document.getElementById('scan-progress-bar');
        const progressText = document.getElementById('scan-progress-text');
        const progressPercent = document.getElementById('scan-progress-percent');
        const btn = document.getElementById('btn-scan');

        const resetBtn = () => {
            if (btn) { btn.textContent = '开始扫描'; btn.className = 'btn btn-success'; }
            this.renderDevices();
            UIController.syncGlobalStatus();
        };

        if (data.status === 'scanning' || data.status === 'running') {
            const rawPercent = data.percent !== undefined ? data.percent : ((data.current / Math.max(1, data.total)) * 100);
            const percent = Math.min(100, Math.max(0, rawPercent));
            if (progressBar) progressBar.style.width = `${percent}%`;
            if (progressPercent) progressPercent.textContent = `${Math.round(percent)}%`;
            if (progressText) { progressText.textContent = data.message || `扫描中... ${Math.round(percent)}%`; progressText.style.color = ''; }
        } else if (data.status === 'completed') {
            StateManager.isScanning = false;
            if (progressBar) { progressBar.style.width = '100%'; progressBar.className = 'progress-bar-fill done'; }
            if (progressPercent) progressPercent.textContent = '100%';
            if (progressText) { progressText.textContent = data.message || '扫描完成'; progressText.style.color = 'var(--success)'; }
            resetBtn();
            showToast(data.message || '网段扫描完成', 'success');
        } else if (data.status === 'stopped' || data.status === 'cancelled') {
            StateManager.isScanning = false;
            if (progressText) { progressText.textContent = data.message || '扫描已停止'; progressText.style.color = 'var(--warning)'; }
            resetBtn();
        } else if (data.status === 'error' || data.status === 'failed') {
            StateManager.isScanning = false;
            if (progressBar) progressBar.className = 'progress-bar-fill error';
            if (progressText) { progressText.textContent = `错误: ${data.error || data.message}`; progressText.style.color = 'var(--danger)'; }
            resetBtn();
        }
    },

    addDevice(device) {
        if (!device || !device.ip) return;
        if (device.runId !== undefined && this.activeRunId !== null && device.runId !== this.activeRunId) return;
        const idx = this.devices.findIndex(d => d.ip === device.ip);
        if (idx >= 0) this.devices[idx] = device;
        else this.devices.push(device);
        this.devices.sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
        if (!this.renderScheduled) {
            this.renderScheduled = true;
            requestAnimationFrame(() => { this.renderScheduled = false; this.renderDevices(); });
        }
    },

    filterDevices() { this.renderDevices(); },

    renderDevices() {
        const tbody = document.getElementById('device-list');
        const badge = document.getElementById('device-count');
        const q = (document.getElementById('scan-filter')?.value || '').trim().toLowerCase();
        const list = q ? this.devices.filter(d =>
            d.ip.toLowerCase().includes(q) || (d.hostname || '').toLowerCase().includes(q) ||
            (d.mac || '').toLowerCase().includes(q) || (d.vendor || '').toLowerCase().includes(q)
        ) : this.devices;

        if (badge) badge.textContent = `${this.devices.length} 台`;
        if (!tbody) return;
        if (!list.length) {
            tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${this.devices.length ? '无匹配设备' : (StateManager.isScanning ? '正在扫描网段设备...' : '选择网段后点击「开始扫描」探测在线设备')}</td></tr>`;
            return;
        }
        const frag = document.createDocumentFragment();
        list.forEach(device => {
            const row = document.createElement('tr');
            const vendorClass = device.vendor === 'Unknown' ? 'vendor-muted' : '';
            const hostHtml = device.hostname ? `<div class="sub-hostname">${escapeHtml(device.hostname)}</div>` : '';
            const hasMac = Boolean(device.mac && device.mac !== 'Unknown');
            row.innerHTML = `
                <td class="mono">${escapeHtml(device.ip)}${hostHtml}</td>
                <td><code>${escapeHtml(device.mac)}</code></td>
                <td class="${vendorClass}">${escapeHtml(device.vendor)}</td>
                <td><span class="badge-success">${escapeHtml(device.time)}</span></td>
                <td>
                    <div class="row-actions">
                        <button type="button" class="btn-sm" data-act="save">收藏</button>
                        <button type="button" class="btn-sm" data-act="ping">Ping</button>
                        <button type="button" class="btn-sm" data-act="port">测端口</button>
                        <button type="button" class="btn-sm" data-act="tp">测速</button>
                        <button type="button" class="btn-sm" data-act="file">传文件</button>
                        ${hasMac ? '<button type="button" class="btn-sm" data-act="wol">唤醒</button>' : ''}
                    </div>
                </td>
            `;
            row.querySelector('[data-act="save"]').addEventListener('click', () => window.DeviceLibraryModule?.quickBookmark(device));
            row.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(device.ip));
            row.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(device.ip));
            row.querySelector('[data-act="tp"]').addEventListener('click', () => QuickJump.toThroughput(device.ip));
            row.querySelector('[data-act="file"]').addEventListener('click', () => QuickJump.toTransfer(device.ip));
            if (hasMac) row.querySelector('[data-act="wol"]').addEventListener('click', () => window.DiagnosticsModule?.wakeMac(device.mac));
            frag.appendChild(row);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    exportCsv() {
        if (!this.devices.length) { showToast('暂无扫描结果可导出', 'warning', 2000); return; }
        const rows = [['IP', 'Hostname', 'MAC', 'Vendor', 'ResponseTime']];
        this.devices.forEach(d => rows.push([d.ip, d.hostname || '', d.mac, d.vendor, d.time]));
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`lan-devices-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.devices.length} 台设备记录`, 'success');
    }
};


    window.NetworkScanModule = NetworkScanModule;
    window.NTT.NetworkScanModule = NetworkScanModule;
    window.toggleScan = () => NetworkScanModule.toggle();
})();
