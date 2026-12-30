(() => {
    'use strict';
    /* 网络信息、实时网卡流量波形、ARP 邻居表、监听端口与路由表 */
    const { CONFIG, StateManager, showToast, escapeHtml, formatBytes, formatRateBps, ipToInt, copyText, UIController, QuickJump } = window.NTT;

// ==================== 5. 网络信息、实时网卡监控、ARP / 端口 / 路由 ====================
const NetworkInfoModule = {
    lastInterfaces: [],
    arpEntries: [],
    listeningPorts: [],
    routes: [],
    publicIp: '',
    nicTrafficMap: new Map(),
    nicHistoryMap: new Map(),
    nicDomMap: new Map(),

    async refreshAll() {
        await Promise.all([
            this.loadEnvironmentHealth(),
            this.loadHostInfo(),
            this.loadInterfaces(),
            this.loadArp(),
            this.loadListeningPorts(),
            this.loadRoutes()
        ]);
    },

    async loadEnvironmentHealth() {
        if (!window.api?.getEnvironmentHealth) return;
        try {
            const h = await window.api.getEnvironmentHealth();
            if (!h) return;
            const el = document.getElementById('host-env-health');
            if (el) {
                const iperfTag = h.iperf?.ok ? `iPerf2(${h.iperf.source === 'system' ? '系统' : '内置'})` : 'iPerf2 缺失';
                const hruftTag = h.hruft?.ok ? 'HRUFT 就绪' : 'HRUFT 缺失';
                const traceTag = h.traceroute?.ok ? '路由追踪就绪' : '缺 traceroute';
                el.textContent = `${iperfTag} · ${hruftTag} · ${traceTag}`;
            }
            window.ThroughputModule?.renderEnvBanner(h.iperf);
            window.DiagnosticsModule?.renderTraceHint(h.traceroute);
        } catch (e) {}
    },

    async toggleNicMonitor() {
        const btn = document.getElementById('btn-nic-monitor');
        if (!StateManager.nicMonitoring) {
            await window.api.startNicMonitor?.(1500);
            StateManager.nicMonitoring = true;
            if (btn) {
                btn.textContent = '停止流量监控';
                btn.className = 'btn btn-danger';
            }
            showToast('已开启网卡实时流量监控', 'info', 1800);
        } else {
            await window.api.stopNicMonitor?.();
            StateManager.nicMonitoring = false;
            if (btn) {
                btn.textContent = '开启流量监控';
                btn.className = 'btn btn-secondary';
            }
        }
        UIController.syncGlobalStatus();
    },

    buildSparkPoints(series, maxVal) {
        const w = 112;
        const h = 24;
        const padY = 2;
        if (!series || series.length < 2) return `0,${h - padY} ${w},${h - padY}`;
        const peak = Math.max(1024, maxVal || 1024);
        const step = w / Math.max(1, series.length - 1);
        return series.map((v, i) => {
            const x = (i * step).toFixed(1);
            const ratio = Math.min(1, Math.max(0, (Number(v) || 0) / peak));
            const y = (h - padY - ratio * (h - padY * 2)).toFixed(1);
            return `${x},${y}`;
        }).join(' ');
    },

    paintNicCard(name) {
        const refs = this.nicDomMap.get(name);
        const item = this.nicTrafficMap.get(name);
        if (!refs || !item) return;
        refs.rxRate.textContent = `↓ ${formatRateBps(item.rxBps)}`;
        refs.rxTot.textContent = `总 ${formatBytes(item.rxBytes)}`;
        refs.txRate.textContent = `↑ ${formatRateBps(item.txBps)}`;
        refs.txTot.textContent = `总 ${formatBytes(item.txBytes)}`;
        const hist = this.nicHistoryMap.get(name);
        if (hist && hist.length && refs.rxPoly && refs.txPoly) {
            let maxVal = 1024;
            for (const p of hist) {
                if (p.rx > maxVal) maxVal = p.rx;
                if (p.tx > maxVal) maxVal = p.tx;
            }
            refs.rxPoly.setAttribute('points', this.buildSparkPoints(hist.map(p => p.rx), maxVal));
            refs.txPoly.setAttribute('points', this.buildSparkPoints(hist.map(p => p.tx), maxVal));
        }
    },

    paintAllNicTraffic() {
        for (const name of this.nicDomMap.keys()) {
            this.paintNicCard(name);
        }
    },

    handleNicTraffic(snap) {
        if (!snap || !Array.isArray(snap.interfaces)) return;
        snap.interfaces.forEach(item => {
            this.nicTrafficMap.set(item.name, item);
            let hist = this.nicHistoryMap.get(item.name);
            if (!hist) { hist = []; this.nicHistoryMap.set(item.name, hist); }
            hist.push({ rx: Number(item.rxBps) || 0, tx: Number(item.txBps) || 0 });
            if (hist.length > CONFIG.NIC_SPARK_POINTS) hist.shift();
            if (StateManager.activeTab === 'info') {
                this.paintNicCard(item.name);
            }
        });
    },

    renderIfaceSummary() {
        const countEl = document.getElementById('host-iface-count');
        if (!countEl) return;
        const count = (this.lastInterfaces || []).length;
        if (this.publicIp) {
            countEl.textContent = `${count} 个 · ${this.publicIp}`;
            countEl.title = `公网出口 IP: ${this.publicIp}（点击复制）`;
            countEl.style.cursor = 'pointer';
            countEl.onclick = () => copyText(this.publicIp, '公网 IP');
        } else {
            countEl.textContent = `${count} 个`;
            countEl.title = '点击右上角「检测公网 IP」按需查询公网出口地址';
            countEl.style.cursor = '';
            countEl.onclick = null;
        }
    },

    async checkPublicIp() {
        if (!window.api?.getPublicIp) return;
        const btn = document.getElementById('btn-public-ip');
        if (btn) { btn.disabled = true; btn.textContent = '检测中...'; }
        try {
            const res = await window.api.getPublicIp();
            if (res && res.ok && res.ip) {
                this.publicIp = res.ip;
                this.renderIfaceSummary();
                if (btn) { btn.textContent = `公网: ${res.ip}`; btn.title = '点击重新检测公网 IP'; }
                showToast(`公网出口 IP: ${res.ip} (${res.latencyMs || 0} ms)`, 'success', 2800);
            } else {
                if (btn) btn.textContent = '检测公网 IP';
                showToast(`公网 IP 检测失败: ${res?.error || '无法连接公网'}`, 'warning', 3200);
            }
        } catch (e) {
            if (btn) btn.textContent = '检测公网 IP';
            showToast(`公网 IP 检测异常: ${e.message}`, 'error', 3200);
        } finally {
            if (btn) btn.disabled = false;
        }
    },

    switchTable(tab) {
        StateManager.infoTableTab = tab;
        document.querySelectorAll('#info .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === tab);
        });
        const map = {
            arp: ['arp-tools', 'info-table-arp'],
            ports: ['local-ports-tools', 'info-table-ports'],
            routes: ['routes-tools', 'info-table-routes']
        };
        Object.entries(map).forEach(([k, [toolsId, tableId]]) => {
            const t = document.getElementById(toolsId);
            const tbl = document.getElementById(tableId);
            if (t) t.style.display = k === tab ? 'flex' : 'none';
            if (tbl) tbl.style.display = k === tab ? 'block' : 'none';
        });
        if (tab === 'ports' && !this.listeningPorts.length) this.loadListeningPorts();
        if (tab === 'routes' && !this.routes.length) this.loadRoutes();
    },

    async loadHostInfo() {
        if (!window.api?.getHostInfo) return;
        try {
            const info = await window.api.getHostInfo();
            if (!info) return;
            const platMap = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
            const hostEl = document.getElementById('host-name');
            const platEl = document.getElementById('host-platform');
            const gwEl = document.getElementById('host-gateway');
            const dnsEl = document.getElementById('host-dns');
            if (hostEl) hostEl.textContent = info.hostname || '-';
            if (platEl) platEl.textContent = `${platMap[info.platform] || info.platform} (${info.arch})`;
            if (gwEl) {
                gwEl.textContent = info.defaultGateway
                    ? `${info.defaultGateway.gateway} (${info.defaultGateway.iface})`
                    : '未检测到默认网关';
            }
            if (dnsEl) {
                const dnsText = info.dnsServers && info.dnsServers.length ? info.dnsServers.join(', ') : '自动 / 未配置';
                dnsEl.textContent = dnsText;
                dnsEl.title = dnsText;
            }
        } catch (e) {}
    },

    populateBindSelectors(ifaces) {
        const list = ifaces || [];
        document.querySelectorAll('.nic-bind-select').forEach(sel => {
            const prev = sel.value;
            const firstOpt = sel.options[0] ? sel.options[0].textContent : '默认 / 0.0.0.0';
            sel.innerHTML = `<option value="">${escapeHtml(firstOpt)}</option>` +
                list.map(i => `<option value="${escapeHtml(i.ip)}">${escapeHtml(i.name)} (${escapeHtml(i.ip)})</option>`).join('');
            if (prev && list.some(i => i.ip === prev)) sel.value = prev;
        });
    },

    async loadInterfaces() {
        const listContainer = document.getElementById('interface-list');
        if (!listContainer) return;
        listContainer.innerHTML = '<div class="loading">正在获取网络接口...</div>';

        try {
            const ifaces = await window.api.getInterfaces();
            listContainer.innerHTML = '';

            if (!ifaces || ifaces.length === 0) {
                listContainer.innerHTML = '<div class="error">未检测到可用的活跃 IPv4 网络接口</div>';
                this.updateScanSelectors([]);
                this.populateBindSelectors([]);
                this.renderIfaceSummary();
                return;
            }

            this.nicDomMap.clear();
            const frag = document.createDocumentFragment();
            ifaces.forEach(iface => {
                const card = document.createElement('div');
                card.className = 'card info-card';
                const ipEsc = escapeHtml(iface.ip);
                const macEsc = escapeHtml(iface.mac);
                const cidrEsc = escapeHtml(iface.cidr || `${iface.ip}/24`);
                const virtBadge = iface.isVirtual
                    ? `<span class="badge badge-timeout" title="虚拟/隧道网卡">${escapeHtml(iface.virtualType || '虚拟')}</span>`
                    : `<span class="badge badge-open">物理</span>`;
                const metaParts = [];
                if (iface.mtu) metaParts.push(`MTU ${iface.mtu}`);
                if (iface.speedMbps) metaParts.push(`${iface.speedMbps} Mbps`);
                if (iface.operstate) metaParts.push(String(iface.operstate).toUpperCase());
                const metaRow = metaParts.length
                    ? `<div class="spec-row"><span class="spec-label">链路 / MTU</span><span class="spec-value">${escapeHtml(metaParts.join(' · '))}</span></div>`
                    : '';
                const ipv6Row = iface.ipv6
                    ? `<div class="spec-row"><span class="spec-label">IPv6</span><span class="spec-value" title="${escapeHtml(iface.ipv6)}">${escapeHtml(iface.ipv6)}</span></div>`
                    : '';
                const cachedTraffic = this.nicTrafficMap.get(iface.name);
                const rxRate = cachedTraffic ? formatRateBps(cachedTraffic.rxBps) : '0 B/s';
                const txRate = cachedTraffic ? formatRateBps(cachedTraffic.txBps) : '0 B/s';
                const rxTot = cachedTraffic ? formatBytes(cachedTraffic.rxBytes) : '-';
                const txTot = cachedTraffic ? formatBytes(cachedTraffic.txBytes) : '-';

                card.innerHTML = `
                    <div class="info-card-top">
                        <div class="card-header" title="${escapeHtml(iface.name)}">${escapeHtml(iface.name)}</div>
                        <div class="row-actions">${virtBadge}<span class="badge badge-neutral">${cidrEsc}</span></div>
                    </div>
                    <div class="info-specs">
                        <div class="spec-row"><span class="spec-label">IPv4 地址</span><span class="spec-value accent">${ipEsc}</span></div>
                        <div class="spec-row"><span class="spec-label">子网掩码</span><span class="spec-value">${escapeHtml(iface.netmask)}</span></div>
                        <div class="spec-row"><span class="spec-label">MAC 地址</span><span class="spec-value">${macEsc}</span></div>
                        ${metaRow}
                        ${ipv6Row}
                    </div>
                    <div class="nic-traffic-bar" data-nic-traffic="${escapeHtml(iface.name)}">
                        <div class="nic-traffic-metrics">
                            <div class="nic-traffic-row">
                                <span class="nic-rate-rx" data-ref="rxRate">↓ ${escapeHtml(rxRate)}</span>
                                <span class="nic-total-sub" data-ref="rxTot">总 ${escapeHtml(rxTot)}</span>
                            </div>
                            <div class="nic-traffic-row">
                                <span class="nic-rate-tx" data-ref="txRate">↑ ${escapeHtml(txRate)}</span>
                                <span class="nic-total-sub" data-ref="txTot">总 ${escapeHtml(txTot)}</span>
                            </div>
                        </div>
                        <svg class="nic-sparkline" viewBox="0 0 112 24" preserveAspectRatio="none" aria-hidden="true">
                            <polyline class="spark-rx" data-ref="rxPoly" points="0,22 112,22"></polyline>
                            <polyline class="spark-tx" data-ref="txPoly" points="0,22 112,22"></polyline>
                        </svg>
                    </div>
                    <div class="info-card-actions">
                        <button type="button" class="btn-sm" data-act="copy-ip">复制 IP</button>
                        <button type="button" class="btn-sm" data-act="copy-mac">复制 MAC</button>
                        <button type="button" class="btn-sm btn-sm-primary" data-act="scan">扫描此网段</button>
                    </div>
                `;
                this.nicDomMap.set(iface.name, {
                    rxRate: card.querySelector('[data-ref="rxRate"]'),
                    rxTot: card.querySelector('[data-ref="rxTot"]'),
                    txRate: card.querySelector('[data-ref="txRate"]'),
                    txTot: card.querySelector('[data-ref="txTot"]'),
                    rxPoly: card.querySelector('[data-ref="rxPoly"]'),
                    txPoly: card.querySelector('[data-ref="txPoly"]')
                });
                card.querySelector('[data-act="copy-ip"]').addEventListener('click', () => copyText(iface.ip, 'IP'));
                card.querySelector('[data-act="copy-mac"]').addEventListener('click', () => copyText(iface.mac, 'MAC'));
                card.querySelector('[data-act="scan"]').addEventListener('click', () => QuickJump.toScan(iface.ip));
                frag.appendChild(card);
            });
            listContainer.appendChild(frag);
            this.paintAllNicTraffic();
            this.updateScanSelectors(ifaces);
            this.populateBindSelectors(ifaces);
            this.renderIfaceSummary();
            window.ThroughputModule?.renderLocalAddresses();
            window.FileTransferModule?.renderLocalAddresses();
            window.api.sampleNicTraffic?.().then(snap => this.handleNicTraffic(snap)).catch(() => {});
        } catch (e) {
            listContainer.innerHTML = `<div class="error">获取网络接口失败: ${escapeHtml(e.message)}</div>`;
        }
    },

    updateScanSelectors(ifaces) {
        this.lastInterfaces = ifaces || [];
        const select = document.getElementById('scan-interface');
        if (!select) return;
        const prev = select.value;
        const customOpt = select.querySelector('option[data-custom="1"]');
        const customInfo = customOpt
            ? { value: customOpt.value, netmask: customOpt.dataset.netmask || '', text: customOpt.textContent }
            : null;
        select.innerHTML = this.lastInterfaces.map(i =>
            `<option value="${escapeHtml(i.ip)}" data-netmask="${escapeHtml(i.netmask || '')}">${escapeHtml(i.name)} (${escapeHtml(i.cidr || i.ip)})</option>`
        ).join('');
        if (customInfo) {
            const opt = document.createElement('option');
            opt.dataset.custom = '1';
            opt.dataset.netmask = customInfo.netmask;
            opt.value = customInfo.value;
            opt.textContent = customInfo.text;
            select.appendChild(opt);
        }
        if (prev && Array.from(select.options).some(o => o.value === prev)) select.value = prev;
        window.NetworkScanModule?.updateRangePreview();
    },

    async loadArp() {
        const tbody = document.getElementById('arp-list');
        if (!tbody) return;
        try {
            const entries = window.api.getArpEntries ? await window.api.getArpEntries() : [];
            this.arpEntries = (entries || []).sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
            this.renderArp(this.arpEntries);
        } catch (e) {
            tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">读取 ARP 表失败: ${escapeHtml(e.message)}</td></tr>`;
        }
    },

    filterArp() {
        const q = (document.getElementById('arp-filter')?.value || '').trim().toLowerCase();
        if (!q) return this.renderArp(this.arpEntries);
        this.renderArp(this.arpEntries.filter(item =>
            item.ip.toLowerCase().includes(q) ||
            item.mac.toLowerCase().includes(q) ||
            (item.vendor || '').toLowerCase().includes(q) ||
            (item.iface || '').toLowerCase().includes(q)
        ));
    },

    renderArp(list) {
        const tbody = document.getElementById('arp-list');
        const badge = document.getElementById('arp-count');
        if (badge) badge.textContent = String(list.length);
        if (!tbody) return;

        if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">暂无匹配的 ARP 邻居记录</td></tr>';
            return;
        }
        const frag = document.createDocumentFragment();
        list.forEach(item => {
            const row = document.createElement('tr');
            const vendorClass = item.vendor === 'Unknown' ? 'vendor-muted' : '';
            const hasMac = Boolean(item.mac && item.mac !== 'Unknown');
            row.innerHTML = `
                <td class="mono">${escapeHtml(item.ip)}</td>
                <td><code>${escapeHtml(item.mac)}</code></td>
                <td class="${vendorClass}">${escapeHtml(item.vendor || 'Unknown')}</td>
                <td class="mono">${escapeHtml(item.iface || '-')} · ${escapeHtml(item.state || '-')}</td>
                <td>
                    <div class="row-actions">
                        <button type="button" class="btn-sm" data-act="save">收藏</button>
                        <button type="button" class="btn-sm" data-act="ping">Ping</button>
                        <button type="button" class="btn-sm" data-act="port">测端口</button>
                        ${hasMac ? '<button type="button" class="btn-sm" data-act="wol">唤醒</button>' : ''}
                    </div>
                </td>
            `;
            row.querySelector('[data-act="save"]').addEventListener('click', () => window.DeviceLibraryModule?.quickBookmark(item));
            row.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(item.ip));
            row.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(item.ip));
            if (hasMac) row.querySelector('[data-act="wol"]').addEventListener('click', () => window.DiagnosticsModule?.wakeMac(item.mac));
            frag.appendChild(row);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    async loadListeningPorts() {
        const tbody = document.getElementById('local-ports-list');
        if (!window.api?.getListeningPorts) return;
        try {
            this.listeningPorts = await window.api.getListeningPorts() || [];
            this.filterListeningPorts();
        } catch (e) {
            if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">读取监听端口失败: ${escapeHtml(e.message)}</td></tr>`;
        }
    },

    filterListeningPorts() {
        const proto = (document.getElementById('local-ports-proto')?.value || 'ALL').toUpperCase();
        const q = (document.getElementById('local-ports-filter')?.value || '').trim().toLowerCase();
        const filtered = this.listeningPorts.filter(item => {
            if (proto !== 'ALL' && item.protocol !== proto) return false;
            if (!q) return true;
            return String(item.port).includes(q) ||
                (item.address || '').toLowerCase().includes(q) ||
                (item.service || '').toLowerCase().includes(q) ||
                (item.pid || '').toLowerCase().includes(q) ||
                (item.process || '').toLowerCase().includes(q);
        });
        this.renderListeningPorts(filtered);
    },

    renderListeningPorts(list) {
        const tbody = document.getElementById('local-ports-list');
        const badge = document.getElementById('local-ports-count');
        if (badge) badge.textContent = String(list.length);
        if (!tbody) return;
        if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">暂无匹配的本机监听端口</td></tr>';
            return;
        }
        const frag = document.createDocumentFragment();
        list.forEach(item => {
            const tr = document.createElement('tr');
            const protoCls = item.protocol === 'TCP' ? 'badge-type' : 'badge-neutral';
            const svcCls = item.service === 'Unknown' ? 'vendor-muted' : '';
            const procLabel = item.process && item.process !== '-' ? `${item.pid} · ${item.process}` : (item.pid || '-');
            tr.innerHTML = `
                <td><span class="badge ${protoCls}">${escapeHtml(item.protocol)}</span></td>
                <td class="mono">${item.port}</td>
                <td class="mono">${escapeHtml(item.address)}</td>
                <td class="${svcCls}">${escapeHtml(item.service)}</td>
                <td class="mono">${escapeHtml(procLabel)}</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    async loadRoutes() {
        const tbody = document.getElementById('routes-list');
        const badge = document.getElementById('routes-count');
        if (!window.api?.getRoutingTable) return;
        try {
            const res = await window.api.getRoutingTable();
            this.routes = (res && res.routes) ? res.routes : [];
            if (badge) badge.textContent = String(this.routes.length);
            if (!tbody) return;
            if (!this.routes.length) {
                tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">未能读取系统路由表</td></tr>';
                return;
            }
            tbody.innerHTML = this.routes.map(r => `
                <tr>
                    <td class="mono">${r.isDefault ? '<span class="badge badge-type">默认</span> ' : ''}${escapeHtml(r.destination)}</td>
                    <td class="mono">${escapeHtml(r.gateway)}</td>
                    <td class="mono">${escapeHtml(r.iface)}</td>
                    <td class="mono">${r.metric !== null && r.metric !== undefined ? r.metric : '-'}</td>
                </tr>
            `).join('');
        } catch (e) {
            if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">读取路由表失败: ${escapeHtml(e.message)}</td></tr>`;
        }
    }
};


    window.NetworkInfoModule = NetworkInfoModule;
    window.NTT.NetworkInfoModule = NetworkInfoModule;
})();
