/**
 * renderer.js - NetTestTool Pro 渲染进程主逻辑
 * 集成网络信息/ARP、增强 Ping、网段扫描、iPerf 2 吞吐量测试、HRUFT/TCP 文件传输与网络诊断工具箱
 */

// ==================== 1. 全局状态与配置 ====================
const CONFIG = {
    PING_MAX_POINTS: 50,
    TP_MAX_POINTS: 30,
    MAX_LOG_LINES: 500,
    MAX_HISTORY_ITEMS: 30,
    STORAGE_KEY: 'ntt_user_prefs_v1',
    CHART_COLORS: {
        primary: '#22b8cf',
        primaryFill: 'rgba(34, 184, 207, 0.14)',
        accent: '#10b981',
        accentFill: 'rgba(16, 185, 129, 0.14)',
        grid: 'rgba(255, 255, 255, 0.06)',
        tick: '#7d8590'
    }
};

const StateManager = {
    activeTab: 'info',
    isPinging: false,
    isScanning: false,
    tpMode: 'server',
    tpServerRunning: false,
    tpClientRunning: false,
    transferMode: 'send',
    transferServerRunning: false,
    transferSending: false,
    diagSubTab: 'port',
    portScanning: false,
    traceRunning: false,
    charts: {
        ping: null,
        throughput: null
    },
    // O(1) 增量统计，避免长时间运行产生数组内存增长
    pingStats: {
        count: 0,
        sent: 0,
        lost: 0,
        sum: 0,
        min: Infinity,
        max: 0,
        last: null,
        jitterSum: 0,
        jitterCount: 0
    }
};

// ==================== 2. 工具函数、导出与持久化 ====================
function showToast(message, type = 'info', duration = 2800) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast toast-' + type;
    toast.textContent = message;
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 220);
    }, duration);
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / (1024 ** i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function ipToInt(ip) {
    const parts = String(ip || '').split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) return 0;
    return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function csvCell(value) {
    const s = String(value ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function timestampSlug() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function copyText(text, label) {
    if (!text) return;
    try {
        await navigator.clipboard.writeText(text);
        showToast(`已复制${label ? label + ': ' : ': '}${text}`, 'success', 2000);
    } catch (e) {
        showToast('复制失败，请手动选择复制', 'warning');
    }
}

const Prefs = {
    load() {
        try {
            return JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEY) || '{}');
        } catch (e) {
            return {};
        }
    },
    save(patch) {
        try {
            const cur = this.load();
            localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify({ ...cur, ...patch }));
        } catch (e) {}
    }
};

// ==================== 3. UI 基础控制与日志批量渲染 ====================
const UIController = {
    logQueues: new Map(),
    logRafScheduled: false,

    showTab(tabId) {
        document.querySelectorAll('.nav-item').forEach(el => {
            el.classList.toggle('active', el.getAttribute('data-tab') === tabId);
        });
        document.querySelectorAll('.module-section').forEach(el => {
            el.classList.toggle('active', el.id === tabId);
        });
        StateManager.activeTab = tabId;

        if (tabId === 'ping' && StateManager.charts.ping) {
            requestAnimationFrame(() => StateManager.charts.ping.resize());
        } else if (tabId === 'throughput' && StateManager.charts.throughput) {
            requestAnimationFrame(() => StateManager.charts.throughput.resize());
        }
    },

    syncGlobalStatus() {
        const setDot = (id, running) => {
            const el = document.getElementById(id);
            if (el) el.classList.toggle('running', Boolean(running));
        };
        const tpActive = StateManager.tpServerRunning || StateManager.tpClientRunning;
        const transferActive = StateManager.transferServerRunning || StateManager.transferSending;
        const diagActive = StateManager.portScanning || StateManager.traceRunning;

        setDot('dot-ping', StateManager.isPinging);
        setDot('dot-scan', StateManager.isScanning);
        setDot('dot-throughput', tpActive);
        setDot('dot-transfer', transferActive);
        setDot('dot-diagnostics', diagActive);

        const activeTasks = [];
        if (StateManager.isPinging) activeTasks.push('Ping');
        if (StateManager.isScanning) activeTasks.push('扫描');
        if (tpActive) activeTasks.push('测速');
        if (transferActive) activeTasks.push('传输');
        if (diagActive) activeTasks.push('诊断');

        const dot = document.getElementById('global-status-dot');
        const txt = document.getElementById('global-status-text');
        if (dot) dot.classList.toggle('busy', activeTasks.length > 0);
        if (txt) {
            txt.textContent = activeTasks.length > 0
                ? `运行中: ${activeTasks.join(' · ')}`
                : '系统就绪';
        }
    },

    classifyLogLine(message, explicitType) {
        if (explicitType && explicitType !== 'info') return `log-${explicitType}`;
        const text = String(message || '');
        if (/^[━─]{6,}/.test(text.trim())) return 'log-divider';
        if (/❌|失败|错误|超时/.test(text)) return 'log-error';
        if (/丢包率/.test(text)) return 'log-loss';
        if (/⚠️/.test(text)) return 'log-warning';
        if (/汇总|总传输|运行时长|总时长/.test(text)) return 'log-summary';
        if (/✅|校验通过/.test(text)) return 'log-success';
        if (/服务器监听中|开始吞吐量测试|测试完成|服务端已停止/.test(text)) return 'log-heading';
        if (/正在连接|客户端已连接|Listening on|Connecting to/.test(text)) return 'log-connect';
        if (/Gbits\/sec/i.test(text)) return 'log-speed-high';
        if (/Mbits\/sec/i.test(text)) return 'log-speed-mid';
        if (/Kbits\/sec/i.test(text)) return 'log-speed-low';
        return '';
    },

    log(elementId, message, type = 'info') {
        if (message === null || message === undefined) return;
        const text = String(message);
        if (!text.trim()) return;

        if (!this.logQueues.has(elementId)) this.logQueues.set(elementId, []);
        const ts = new Date().toLocaleTimeString();
        text.split(/\r?\n/).forEach(sub => {
            if (!sub.trim()) return;
            this.logQueues.get(elementId).push({
                ts,
                text: sub,
                cls: this.classifyLogLine(sub, type)
            });
        });

        if (!this.logRafScheduled) {
            this.logRafScheduled = true;
            requestAnimationFrame(() => this.flushLogs());
        }
    },

    flushLogs() {
        this.logRafScheduled = false;
        for (const [elementId, entries] of this.logQueues.entries()) {
            if (!entries.length) continue;
            const output = document.getElementById(elementId);
            this.logQueues.set(elementId, []);
            if (!output) continue;

            const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 48;
            const frag = document.createDocumentFragment();
            for (const item of entries) {
                const line = document.createElement('div');
                line.className = item.cls ? `log-line ${item.cls}` : 'log-line';
                const tsSpan = document.createElement('span');
                tsSpan.className = 'log-ts';
                tsSpan.textContent = `[${item.ts}]`;
                line.appendChild(tsSpan);
                line.appendChild(document.createTextNode(item.text));
                frag.appendChild(line);
            }
            output.appendChild(frag);

            while (output.childNodes.length > CONFIG.MAX_LOG_LINES) {
                output.removeChild(output.firstChild);
            }
            if (nearBottom) {
                output.scrollTop = output.scrollHeight;
            }
        }
    },

    updateProgress(barId, textId, percent, text) {
        const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
        const bar = document.getElementById(barId);
        const txt = document.getElementById(textId);
        if (bar) bar.style.width = `${clamped}%`;
        if (txt) txt.textContent = text !== undefined ? text : `${Math.round(clamped)}%`;
    },

    clearConsole(elementId) {
        const output = document.getElementById(elementId);
        if (output) output.textContent = '';
        this.logQueues.set(elementId, []);
    },

    copyConsole(elementId) {
        const output = document.getElementById(elementId);
        if (!output || !output.innerText.trim()) {
            showToast('日志为空', 'warning', 1800);
            return;
        }
        copyText(output.innerText, '日志内容');
    },

    exportConsole(elementId, prefix) {
        const output = document.getElementById(elementId);
        if (!output || !output.innerText.trim()) {
            showToast('暂无日志可导出', 'warning', 1800);
            return;
        }
        downloadFile(`${prefix || 'log'}-${timestampSlug()}.txt`, output.innerText, 'text/plain;charset=utf-8');
        showToast('日志已导出', 'success', 2000);
    }
};

window.clearConsole = (id) => UIController.clearConsole(id);
window.copyConsole = (id) => UIController.copyConsole(id);
window.exportConsole = (id, prefix) => UIController.exportConsole(id, prefix);

// ==================== 4. 快捷跨模块跳转 ====================
const QuickJump = {
    toPing(ip) {
        const input = document.getElementById('ping-target');
        if (input) input.value = ip;
        UIController.showTab('ping');
        showToast(`已填入 Ping 目标: ${ip}`, 'info', 1800);
    },
    toThroughput(ip) {
        const input = document.getElementById('tp-client-ip');
        if (input) input.value = ip;
        ThroughputModule.switchMode('client');
        UIController.showTab('throughput');
        showToast(`已填入测速目标: ${ip}`, 'info', 1800);
    },
    toTransfer(ip) {
        const input = document.getElementById('transfer-target-ip');
        if (input) input.value = ip;
        FileTransferModule.switchMode('send');
        UIController.showTab('transfer');
        showToast(`已填入文件传输目标: ${ip}`, 'info', 1800);
    },
    toScan(ip) {
        const select = document.getElementById('scan-interface');
        if (select) select.value = ip;
        UIController.showTab('scan');
    },
    toPortScan(ip) {
        const input = document.getElementById('port-target');
        if (input) input.value = ip;
        DiagnosticsModule.switchSubTab('port');
        UIController.showTab('diagnostics');
        showToast(`已填入端口探测目标: ${ip}`, 'info', 1800);
    }
};

// ==================== 5. 网络信息与 ARP 模块 ====================
const NetworkInfoModule = {
    lastInterfaces: [],
    arpEntries: [],

    async refreshAll() {
        await Promise.all([this.loadHostInfo(), this.loadInterfaces(), this.loadArp()]);
    },

    async loadHostInfo() {
        if (!window.api?.getHostInfo) return;
        try {
            const info = await window.api.getHostInfo();
            if (!info) return;
            const platMap = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
            const hostEl = document.getElementById('host-name');
            const platEl = document.getElementById('host-platform');
            const dnsEl = document.getElementById('host-dns');
            if (hostEl) hostEl.textContent = info.hostname || '-';
            if (platEl) platEl.textContent = `${platMap[info.platform] || info.platform} (${info.arch})`;
            if (dnsEl) {
                const dnsText = info.dnsServers && info.dnsServers.length ? info.dnsServers.join(', ') : '自动 / 未配置';
                dnsEl.textContent = dnsText;
                dnsEl.title = dnsText;
            }
        } catch (e) {}
    },

    async loadInterfaces() {
        const listContainer = document.getElementById('interface-list');
        if (!listContainer) return;
        listContainer.innerHTML = '<div class="loading">正在获取网络接口...</div>';

        try {
            const ifaces = await window.api.getInterfaces();
            listContainer.innerHTML = '';

            const countEl = document.getElementById('host-iface-count');
            if (countEl) countEl.textContent = `${(ifaces || []).length} 个`;

            if (!ifaces || ifaces.length === 0) {
                listContainer.innerHTML = '<div class="error">未检测到可用的活跃 IPv4 网络接口</div>';
                this.updateScanSelectors([]);
                return;
            }

            const frag = document.createDocumentFragment();
            ifaces.forEach(iface => {
                const card = document.createElement('div');
                card.className = 'card info-card';
                const ipEsc = escapeHtml(iface.ip);
                const macEsc = escapeHtml(iface.mac);
                const cidrEsc = escapeHtml(iface.cidr || `${iface.ip}/24`);
                const ipv6Row = iface.ipv6
                    ? `<div class="spec-row"><span class="spec-label">IPv6</span><span class="spec-value" title="${escapeHtml(iface.ipv6)}">${escapeHtml(iface.ipv6)}</span></div>`
                    : '';
                card.innerHTML = `
                    <div class="info-card-top">
                        <div class="card-header" title="${escapeHtml(iface.name)}">${escapeHtml(iface.name)}</div>
                        <span class="badge badge-neutral">${cidrEsc}</span>
                    </div>
                    <div class="info-specs">
                        <div class="spec-row">
                            <span class="spec-label">IPv4 地址</span>
                            <span class="spec-value accent">${ipEsc}</span>
                        </div>
                        <div class="spec-row">
                            <span class="spec-label">子网掩码</span>
                            <span class="spec-value">${escapeHtml(iface.netmask)}</span>
                        </div>
                        <div class="spec-row">
                            <span class="spec-label">MAC 地址</span>
                            <span class="spec-value">${macEsc}</span>
                        </div>
                        ${ipv6Row}
                    </div>
                    <div class="info-card-actions">
                        <button type="button" class="btn-sm" data-act="copy-ip">复制 IP</button>
                        <button type="button" class="btn-sm" data-act="copy-mac">复制 MAC</button>
                        <button type="button" class="btn-sm btn-sm-primary" data-act="scan">扫描此网段</button>
                    </div>
                `;
                card.querySelector('[data-act="copy-ip"]').addEventListener('click', () => copyText(iface.ip, 'IP'));
                card.querySelector('[data-act="copy-mac"]').addEventListener('click', () => copyText(iface.mac, 'MAC'));
                card.querySelector('[data-act="scan"]').addEventListener('click', () => QuickJump.toScan(iface.ip));
                frag.appendChild(card);
            });
            listContainer.appendChild(frag);
            this.updateScanSelectors(ifaces);
            ThroughputModule.renderLocalAddresses();
            FileTransferModule.renderLocalAddresses();
        } catch (e) {
            listContainer.innerHTML = `<div class="error">获取网络接口失败: ${escapeHtml(e.message)}</div>`;
        }
    },

    updateScanSelectors(ifaces) {
        this.lastInterfaces = ifaces || [];
        const select = document.getElementById('scan-interface');
        if (!select) return;
        const prev = select.value;
        select.innerHTML = this.lastInterfaces.map(i =>
            `<option value="${escapeHtml(i.ip)}">${escapeHtml(i.name)} (${escapeHtml(i.cidr || i.ip)})</option>`
        ).join('');
        if (prev && this.lastInterfaces.some(i => i.ip === prev)) {
            select.value = prev;
        }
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
        const filtered = this.arpEntries.filter(item =>
            item.ip.toLowerCase().includes(q) ||
            item.mac.toLowerCase().includes(q) ||
            (item.vendor || '').toLowerCase().includes(q) ||
            (item.iface || '').toLowerCase().includes(q)
        );
        this.renderArp(filtered);
    },

    renderArp(list) {
        const tbody = document.getElementById('arp-list');
        const badge = document.getElementById('arp-count');
        if (badge) badge.textContent = `${list.length} 条`;
        if (!tbody) return;

        if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">暂无匹配的 ARP 邻居记录</td></tr>';
            return;
        }

        const frag = document.createDocumentFragment();
        list.forEach(item => {
            const row = document.createElement('tr');
            const vendorClass = item.vendor === 'Unknown' ? 'vendor-muted' : '';
            row.innerHTML = `
                <td class="mono">${escapeHtml(item.ip)}</td>
                <td><code>${escapeHtml(item.mac)}</code></td>
                <td class="${vendorClass}">${escapeHtml(item.vendor || 'Unknown')}</td>
                <td class="mono">${escapeHtml(item.iface || '-')} · ${escapeHtml(item.state || '-')}</td>
                <td>
                    <div class="row-actions">
                        <button type="button" class="btn-sm" data-act="copy">复制</button>
                        <button type="button" class="btn-sm" data-act="ping">Ping</button>
                        <button type="button" class="btn-sm" data-act="port">测端口</button>
                    </div>
                </td>
            `;
            row.querySelector('[data-act="copy"]').addEventListener('click', () => copyText(item.ip, 'IP'));
            row.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(item.ip));
            row.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(item.ip));
            frag.appendChild(row);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    }
};

// ==================== 6. Ping 测试模块 ====================
const PingModule = {
    samples: [], // 仅保留最近 1000 条用于 CSV 导出，避免无限增长

    initChart() {
        const canvas = document.getElementById('pingChart');
        if (!canvas || !window.Chart) return;
        const ctx = canvas.getContext('2d');
        StateManager.charts.ping = new window.Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [{
                    label: '延迟 (ms)',
                    data: [],
                    borderColor: CONFIG.CHART_COLORS.primary,
                    backgroundColor: CONFIG.CHART_COLORS.primaryFill,
                    borderWidth: 2,
                    fill: true,
                    tension: 0.25,
                    pointRadius: 2.5,
                    pointHoverRadius: 5,
                    pointBackgroundColor: CONFIG.CHART_COLORS.primary
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                scales: {
                    y: {
                        beginAtZero: true,
                        grid: { color: CONFIG.CHART_COLORS.grid },
                        ticks: { color: CONFIG.CHART_COLORS.tick, font: { family: 'monospace', size: 11 } }
                    },
                    x: { display: false }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: (c) => ` ${Number(c.parsed.y).toFixed(2)} ms`
                        }
                    }
                }
            }
        });
    },

    usePreset(target) {
        const input = document.getElementById('ping-target');
        if (input) input.value = target;
        Prefs.save({ pingTarget: target });
        if (StateManager.isPinging) {
            this.toggle();
            this.toggle();
        }
    },

    resetStats() {
        this.samples = [];
        StateManager.pingStats = {
            count: 0, sent: 0, lost: 0, sum: 0,
            min: Infinity, max: 0, last: null,
            jitterSum: 0, jitterCount: 0
        };
        const chart = StateManager.charts.ping;
        if (chart) {
            chart.data.labels.length = 0;
            chart.data.datasets[0].data.length = 0;
            chart.update('none');
        }
        this.renderStats();
    },

    renderStats() {
        const s = StateManager.pingStats;
        const setEl = (id, text, cls) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = text;
            if (cls !== undefined) el.className = `kpi-value ${cls}`;
        };

        if (s.count > 0) {
            const avg = s.sum / s.count;
            const lastCls = s.last < 50 ? 'good' : s.last < 150 ? 'warn' : 'bad';
            setEl('ping-last', `${s.last.toFixed(1)} ms`, lastCls);
            setEl('ping-avg', `${avg.toFixed(1)} ms`, '');
            setEl('ping-minmax', `${s.min.toFixed(1)} / ${s.max.toFixed(1)}`, '');
            const jitter = s.jitterCount > 0 ? (s.jitterSum / s.jitterCount) : 0;
            setEl('ping-jitter', `${jitter.toFixed(1)} ms`, jitter > 30 ? 'warn' : '');
        } else {
            setEl('ping-last', '- ms', '');
            setEl('ping-avg', '- ms', '');
            setEl('ping-minmax', '- / -', '');
            setEl('ping-jitter', '- ms', '');
        }

        const lossPct = s.sent > 0 ? (s.lost / s.sent) * 100 : 0;
        const lossCls = lossPct === 0 ? 'good' : lossPct < 5 ? 'warn' : 'bad';
        setEl('ping-loss', `${lossPct.toFixed(1)}%`, s.sent > 0 ? lossCls : '');
        const pktEl = document.getElementById('ping-packets');
        if (pktEl) pktEl.textContent = `收 ${s.count} / 发 ${s.sent}`;
    },

    setRunning(running) {
        StateManager.isPinging = Boolean(running);
        const btn = document.getElementById('btn-ping');
        if (btn) {
            btn.textContent = running ? '停止测试' : '开始测试';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    toggle() {
        if (!StateManager.isPinging) {
            const config = {
                target: document.getElementById('ping-target').value.trim(),
                interval: parseFloat(document.getElementById('ping-interval').value),
                size: parseInt(document.getElementById('ping-size').value, 10) || 32,
                count: parseInt(document.getElementById('ping-count').value, 10) || 0
            };

            if (!config.target) {
                showToast('请输入 Ping 目标地址', 'warning');
                return;
            }

            Prefs.save({ pingTarget: config.target });
            this.resetStats();
            window.api.startPing(config);
            this.setRunning(true);
        } else {
            window.api.stopPing();
            this.setRunning(false);
        }
    },

    handleStatus(status) {
        if (!status) return;
        this.setRunning(status.running);
        if (!status.running && status.reason === 'completed') {
            showToast('Ping 已完成指定次数测试', 'success');
        }
    },

    handleReply(data) {
        const text = String(data || '').trim();
        if (!text) return;
        UIController.log('ping-output', text);

        const stats = StateManager.pingStats;
        const nowStr = new Date().toISOString();
        const timeMatch = text.match(/时间[=<]([\d.]+)\s*ms/i) || text.match(/time[=<]([\d.]+)\s*ms/i);
        if (timeMatch) {
            const ms = parseFloat(timeMatch[1]);
            if (!Number.isFinite(ms)) return;
            stats.sent += 1;
            stats.count += 1;
            stats.sum += ms;
            if (ms < stats.min) stats.min = ms;
            if (ms > stats.max) stats.max = ms;
            if (stats.last !== null) {
                stats.jitterSum += Math.abs(ms - stats.last);
                stats.jitterCount += 1;
            }
            stats.last = ms;
            this.samples.push({ seq: stats.sent, time: nowStr, status: 'OK', rttMs: ms });
            if (this.samples.length > 1000) this.samples.shift();
            this.renderStats();

            const chart = StateManager.charts.ping;
            if (chart) {
                chart.data.labels.push(new Date().toLocaleTimeString());
                chart.data.datasets[0].data.push(ms);
                if (chart.data.labels.length > CONFIG.PING_MAX_POINTS) {
                    chart.data.labels.shift();
                    chart.data.datasets[0].data.shift();
                }
                chart.update('none');
            }
            return;
        }

        if (/请求超时|无响应/.test(text)) {
            stats.sent += 1;
            stats.lost += 1;
            this.samples.push({ seq: stats.sent, time: nowStr, status: 'TIMEOUT', rttMs: '' });
            if (this.samples.length > 1000) this.samples.shift();
            this.renderStats();
        }
    },

    exportCsv() {
        if (!this.samples.length) {
            showToast('暂无 Ping 采样数据可导出', 'warning', 2000);
            return;
        }
        const target = document.getElementById('ping-target')?.value.trim() || 'ping';
        const rows = [['Seq', 'Timestamp', 'Target', 'Status', 'RTT_ms']];
        this.samples.forEach(s => rows.push([s.seq, s.time, target, s.status, s.rttMs]));
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`ping-${target.replace(/[^a-zA-Z0-9.-]/g, '_')}-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.samples.length} 条 Ping 记录`, 'success');
    }
};

// ==================== 7. 网段扫描模块 ====================
const NetworkScanModule = {
    devices: [],

    toggle() {
        const btn = document.getElementById('btn-scan');

        if (!StateManager.isScanning) {
            const selectedIp = document.getElementById('scan-interface').value;
            if (!selectedIp) {
                showToast('请先选择要扫描的网卡网段', 'warning');
                return;
            }
            const iface = (NetworkInfoModule.lastInterfaces || []).find(i => i.ip === selectedIp);
            const config = {
                ip: selectedIp,
                netmask: iface ? iface.netmask : undefined,
                timeout: parseInt(document.getElementById('scan-timeout').value, 10) || 250
            };

            this.devices = [];
            this.renderDevices();
            const progressCard = document.getElementById('scan-progress');
            if (progressCard) progressCard.style.display = 'block';
            const bar = document.getElementById('scan-progress-bar');
            if (bar) bar.className = 'progress-bar-fill';
            const txt = document.getElementById('scan-progress-text');
            if (txt) {
                txt.textContent = '准备扫描...';
                txt.style.color = '';
            }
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
        const progressBar = document.getElementById('scan-progress-bar');
        const progressText = document.getElementById('scan-progress-text');
        const progressPercent = document.getElementById('scan-progress-percent');
        const btn = document.getElementById('btn-scan');

        const resetBtn = () => {
            if (btn) {
                btn.textContent = '开始扫描';
                btn.className = 'btn btn-success';
            }
            UIController.syncGlobalStatus();
        };

        if (data.status === 'scanning') {
            const rawPercent = data.percent !== undefined ? data.percent : ((data.current / Math.max(1, data.total)) * 100);
            const percent = Math.min(100, Math.max(0, rawPercent));
            if (progressBar) progressBar.style.width = `${percent}%`;
            if (progressPercent) progressPercent.textContent = `${Math.round(percent)}%`;
            if (progressText) {
                progressText.textContent = data.message || `扫描中... ${Math.round(percent)}%`;
                progressText.style.color = '';
            }
        } else if (data.status === 'completed') {
            StateManager.isScanning = false;
            if (progressBar) {
                progressBar.style.width = '100%';
                progressBar.className = 'progress-bar-fill done';
            }
            if (progressPercent) progressPercent.textContent = '100%';
            if (progressText) {
                progressText.textContent = data.message || '扫描完成';
                progressText.style.color = 'var(--success)';
            }
            resetBtn();
            showToast(data.message || '网段扫描完成', 'success');
        } else if (data.status === 'stopped') {
            StateManager.isScanning = false;
            if (progressText) {
                progressText.textContent = data.message || '扫描已停止';
                progressText.style.color = 'var(--warning)';
            }
            resetBtn();
        } else if (data.status === 'error') {
            StateManager.isScanning = false;
            if (progressBar) progressBar.className = 'progress-bar-fill error';
            if (progressText) {
                progressText.textContent = `错误: ${data.error || data.message}`;
                progressText.style.color = 'var(--danger)';
            }
            resetBtn();
        }
    },

    addDevice(device) {
        if (!device || !device.ip) return;
        const idx = this.devices.findIndex(d => d.ip === device.ip);
        if (idx >= 0) this.devices[idx] = device;
        else this.devices.push(device);
        this.devices.sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
        this.renderDevices();
    },

    filterDevices() {
        this.renderDevices();
    },

    renderDevices() {
        const tbody = document.getElementById('device-list');
        const badge = document.getElementById('device-count');
        const q = (document.getElementById('scan-filter')?.value || '').trim().toLowerCase();

        const list = q
            ? this.devices.filter(d =>
                d.ip.toLowerCase().includes(q) ||
                (d.hostname || '').toLowerCase().includes(q) ||
                (d.mac || '').toLowerCase().includes(q) ||
                (d.vendor || '').toLowerCase().includes(q)
            )
            : this.devices;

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
            const hostHtml = device.hostname
                ? `<div class="sub-hostname">${escapeHtml(device.hostname)}</div>`
                : '';
            row.innerHTML = `
                <td class="mono">${escapeHtml(device.ip)}${hostHtml}</td>
                <td><code>${escapeHtml(device.mac)}</code></td>
                <td class="${vendorClass}">${escapeHtml(device.vendor)}</td>
                <td><span class="badge-success">${escapeHtml(device.time)}</span></td>
                <td>
                    <div class="row-actions">
                        <button type="button" class="btn-sm" data-act="copy">复制</button>
                        <button type="button" class="btn-sm" data-act="ping">Ping</button>
                        <button type="button" class="btn-sm" data-act="port">测端口</button>
                        <button type="button" class="btn-sm" data-act="tp">测速</button>
                        <button type="button" class="btn-sm" data-act="file">传文件</button>
                    </div>
                </td>
            `;
            row.querySelector('[data-act="copy"]').addEventListener('click', () => copyText(device.ip, 'IP'));
            row.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(device.ip));
            row.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(device.ip));
            row.querySelector('[data-act="tp"]').addEventListener('click', () => QuickJump.toThroughput(device.ip));
            row.querySelector('[data-act="file"]').addEventListener('click', () => QuickJump.toTransfer(device.ip));
            frag.appendChild(row);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    exportCsv() {
        if (!this.devices.length) {
            showToast('暂无扫描结果可导出', 'warning', 2000);
            return;
        }
        const rows = [['IP', 'Hostname', 'MAC', 'Vendor', 'ResponseTime']];
        this.devices.forEach(d => rows.push([d.ip, d.hostname || '', d.mac, d.vendor, d.time]));
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`lan-devices-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.devices.length} 台设备记录`, 'success');
    }
};

// ==================== 8. 吞吐量测试模块 (iPerf 2) ====================
const ThroughputModule = {
    stats: { count: 0, sum: 0, peak: 0 },

    initChart() {
        const canvas = document.getElementById('tpChart');
        if (!canvas || !window.Chart) return;
        const ctx = canvas.getContext('2d');
        StateManager.charts.throughput = new window.Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [{
                    label: '吞吐量 (Mbps)',
                    data: [],
                    borderColor: CONFIG.CHART_COLORS.accent,
                    backgroundColor: CONFIG.CHART_COLORS.accentFill,
                    borderWidth: 2,
                    fill: true,
                    tension: 0.25,
                    pointRadius: 2.5,
                    pointHoverRadius: 5,
                    pointBackgroundColor: CONFIG.CHART_COLORS.accent
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                scales: {
                    y: {
                        beginAtZero: true,
                        grid: { color: CONFIG.CHART_COLORS.grid },
                        ticks: { color: CONFIG.CHART_COLORS.tick, font: { family: 'monospace', size: 11 } }
                    },
                    x: { display: false }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: (c) => ` ${Number(c.parsed.y).toFixed(2)} Mbps`
                        }
                    }
                }
            }
        });
    },

    renderLocalAddresses() {
        const bar = document.getElementById('tp-local-ips');
        if (!bar) return;
        const ifaces = NetworkInfoModule.lastInterfaces || [];
        const port = document.getElementById('tp-server-port')?.value || '5201';
        if (!ifaces.length) {
            bar.style.display = 'none';
            return;
        }
        bar.style.display = 'flex';
        bar.innerHTML = '<span class="preset-label">本机地址 (点击复制供客户端连接):</span>';
        ifaces.forEach(i => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip';
            btn.textContent = `${i.ip}:${port}`;
            btn.title = `${i.name}`;
            btn.addEventListener('click', () => copyText(i.ip, '本机 IP'));
            bar.appendChild(btn);
        });
    },

    resetMetrics() {
        this.stats = { count: 0, sum: 0, peak: 0 };
        const chart = StateManager.charts.throughput;
        if (chart) {
            chart.data.labels.length = 0;
            chart.data.datasets[0].data.length = 0;
            chart.update('none');
        }
        document.getElementById('tp-current').textContent = '当前: 0.00 Mbps';
        document.getElementById('tp-avg').textContent = '平均: 0.00 Mbps';
        document.getElementById('tp-peak').textContent = '峰值: 0.00 Mbps';
    },

    syncUdpField() {
        const protocol = document.getElementById('tp-client-protocol')?.value;
        const bwInput = document.getElementById('tp-client-bandwidth');
        const group = document.getElementById('tp-bandwidth-group');
        const isUdp = protocol === 'udp';
        if (bwInput) bwInput.disabled = !isUdp;
        if (group) group.classList.toggle('dimmed', !isUdp);
    },

    switchMode(mode) {
        StateManager.tpMode = mode;
        document.getElementById('tp-server-controls').style.display = mode === 'server' ? 'block' : 'none';
        document.getElementById('tp-client-controls').style.display = mode === 'client' ? 'block' : 'none';

        document.querySelectorAll('#throughput .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
        });
    },

    setServerRunning(running) {
        StateManager.tpServerRunning = Boolean(running);
        const btn = document.getElementById('btn-tp-server');
        if (btn) {
            btn.textContent = running ? '停止服务' : '启动服务';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    setClientRunning(running) {
        StateManager.tpClientRunning = Boolean(running);
        const btn = document.getElementById('btn-tp-client');
        if (btn) {
            btn.textContent = running ? '停止测试' : '开始测试';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    async toggleServer() {
        if (!StateManager.tpServerRunning) {
            const port = parseInt(document.getElementById('tp-server-port').value, 10);
            const config = {
                port,
                protocol: document.getElementById('tp-server-protocol').value,
                version: document.getElementById('tp-server-version').value
            };
            Prefs.save({ tpPort: port });
            this.resetMetrics();

            const msg = await window.api.startServer(config);
            const ok = !String(msg || '').startsWith('❌') && !String(msg || '').startsWith('错误');
            UIController.log('tp-log', msg, ok ? 'success' : 'error');
            if (!ok) showToast(msg, 'error', 4000);
            this.setServerRunning(ok);
        } else {
            window.api.stopServer();
            this.setServerRunning(false);
        }
    },

    toggleClient() {
        if (!StateManager.tpClientRunning) {
            const config = {
                ip: document.getElementById('tp-client-ip').value.trim(),
                port: parseInt(document.getElementById('tp-client-port').value, 10),
                protocol: document.getElementById('tp-client-protocol').value,
                duration: parseInt(document.getElementById('tp-client-duration').value, 10),
                parallel: parseInt(document.getElementById('tp-client-parallel').value, 10) || 1,
                bandwidth: parseInt(document.getElementById('tp-client-bandwidth').value, 10),
                version: document.getElementById('tp-client-version').value
            };

            if (!config.ip) {
                showToast('请输入目标服务器地址', 'warning');
                return;
            }

            Prefs.save({ tpClientIp: config.ip, tpPort: config.port });
            this.resetMetrics();
            window.api.startClient(config);
            this.setClientRunning(true);
        } else {
            window.api.stopClient();
            this.setClientRunning(false);
        }
    },

    handleData(speedStr) {
        const speed = parseFloat(speedStr);
        const chart = StateManager.charts.throughput;
        if (!Number.isFinite(speed)) return;

        if (chart) {
            chart.data.labels.push(new Date().toLocaleTimeString());
            chart.data.datasets[0].data.push(speed);
            if (chart.data.labels.length > CONFIG.TP_MAX_POINTS) {
                chart.data.labels.shift();
                chart.data.datasets[0].data.shift();
            }
            chart.update('none');
        }

        this.stats.count += 1;
        this.stats.sum += speed;
        if (speed > this.stats.peak) this.stats.peak = speed;
        const avg = this.stats.sum / this.stats.count;

        document.getElementById('tp-current').textContent = `当前: ${speed.toFixed(2)} Mbps`;
        document.getElementById('tp-avg').textContent = `平均: ${avg.toFixed(2)} Mbps`;
        document.getElementById('tp-peak').textContent = `峰值: ${this.stats.peak.toFixed(2)} Mbps`;
    }
};

// ==================== 9. 文件传输模块 (HRUFT & TCP) ====================
const FileTransferModule = {
    selectedFiles: [],
    history: [],
    progressThrottle: { last: 0, interval: 80 },

    initDropZone() {
        const zone = document.getElementById('file-drop-zone');
        if (!zone) return;

        const prevent = (e) => { e.preventDefault(); e.stopPropagation(); };
        ['dragenter', 'dragover'].forEach(evt => {
            zone.addEventListener(evt, (e) => {
                prevent(e);
                zone.classList.add('drag-over');
            });
        });
        ['dragleave', 'drop'].forEach(evt => {
            zone.addEventListener(evt, (e) => {
                prevent(e);
                zone.classList.remove('drag-over');
            });
        });
        zone.addEventListener('drop', (e) => {
            const dropped = Array.from(e.dataTransfer?.files || []);
            if (!dropped.length) return;
            const resolved = [];
            for (const f of dropped) {
                const realPath = window.api?.getPathForFile ? window.api.getPathForFile(f) : (f.path || '');
                if (realPath) {
                    resolved.push({ path: realPath, name: f.name, size: f.size || 0 });
                }
            }
            if (!resolved.length) {
                showToast('无法获取拖拽文件路径，请点击「添加文件」选择', 'warning');
                return;
            }
            this.appendSelectedFiles(resolved);
            showToast(`已添加 ${resolved.length} 个文件到发送队列`, 'success', 2000);
        });
    },

    renderLocalAddresses() {
        const bar = document.getElementById('transfer-local-ips');
        if (!bar) return;
        const ifaces = NetworkInfoModule.lastInterfaces || [];
        const port = document.getElementById('transfer-recv-port')?.value || '5202';
        if (!ifaces.length) {
            bar.style.display = 'none';
            return;
        }
        bar.style.display = 'flex';
        bar.innerHTML = '<span class="preset-label">本机接收地址 (点击复制发给发送端):</span>';
        ifaces.forEach(i => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip';
            btn.textContent = `${i.ip}:${port}`;
            btn.title = `${i.name}`;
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

    clearSelectedFiles() {
        this.selectedFiles = [];
        this.renderSelectedFiles();
    },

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
                    <span class="file-queue-meta">
                        <span>${formatBytes(file.size)}</span>
                        <button type="button" class="file-queue-remove" title="移除">&times;</button>
                    </span>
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
        let files;
        if (window.api.selectSendFiles) {
            files = await window.api.selectSendFiles();
        } else {
            const one = await window.api.selectSendFile();
            files = one ? [one] : [];
        }
        if (files && files.length) {
            this.appendSelectedFiles(files);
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

    async sendFile() {
        const ip = document.getElementById('transfer-target-ip').value.trim();
        const port = parseInt(document.getElementById('transfer-target-port').value, 10);

        if (!ip) {
            showToast('请输入目标 IP 地址', 'warning');
            return;
        }
        if (!this.selectedFiles.length) {
            showToast('请先选择要发送的文件', 'warning');
            return;
        }

        const protocol = document.getElementById('transfer-protocol').value;
        const config = {
            ip,
            port,
            files: this.selectedFiles.map(f => ({ path: f.path })),
            protocol,
            fastStart: Boolean(document.getElementById('udt-fast-start')?.checked),
            udtConfig: protocol === 'hruft' ? {
                packetSize: parseInt(document.getElementById('udt-packet-size').value, 10),
                windowSize: parseInt(document.getElementById('udt-window-size').value, 10) * 1024 * 1024
            } : null
        };

        Prefs.save({ transferIp: ip, transferPort: port });

        this.progressThrottle.last = 0;
        const progressDiv = document.getElementById('transfer-progress');
        if (progressDiv) progressDiv.style.display = 'block';
        const bar = document.getElementById('transfer-progress-bar');
        if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
        document.getElementById('transfer-percent').textContent = '0%';
        document.getElementById('transfer-status-text').textContent = '准备发送...';
        document.getElementById('transfer-status-text').style.color = '';
        document.getElementById('transfer-speed').textContent = '0.00 MB/s';
        document.getElementById('transfer-eta').textContent = '剩余: 计算中';

        this.setSendingState(true);
        window.api.sendFile(config);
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
            const statusText = document.getElementById('transfer-status-text');
            if (statusText) {
                statusText.textContent = '接收服务已停止';
                statusText.style.color = 'var(--text-muted)';
            }
            return;
        }

        const savePath = document.getElementById('transfer-save-path').value.trim();
        const port = parseInt(document.getElementById('transfer-recv-port').value, 10);
        const protocol = document.getElementById('transfer-recv-protocol').value;

        if (!savePath) {
            showToast('请先选择文件保存目录', 'warning');
            return;
        }

        Prefs.save({ transferSavePath: savePath, transferRecvPort: port });

        const res = await window.api.startTransferServer({ port, savePath, protocol });
        const ok = !String(res || '').startsWith('❌');
        UIController.log('transfer-log-output', res, ok ? 'success' : 'error');

        if (!ok) {
            showToast(res, 'error', 4000);
            this.setServerRunning(false);
            return;
        }

        const progressDiv = document.getElementById('transfer-progress');
        if (progressDiv) progressDiv.style.display = 'block';
        const bar = document.getElementById('transfer-progress-bar');
        if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
        document.getElementById('transfer-percent').textContent = '0%';
        document.getElementById('transfer-status-text').textContent = `监听端口 ${port}，等待发送端连接...`;
        document.getElementById('transfer-status-text').style.color = '';
        document.getElementById('transfer-speed').textContent = '0.00 MB/s';
        document.getElementById('transfer-bytes').textContent = '等待数据';
        document.getElementById('transfer-eta').textContent = '剩余: --';

        this.setServerRunning(true);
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

        const now = Date.now();
        const throttle = this.progressThrottle;
        if (now - throttle.last < throttle.interval && data.progress < 99) return;
        throttle.last = now;

        const isSend = direction === 'send';
        const progressDiv = document.getElementById('transfer-progress');
        if (progressDiv && progressDiv.style.display === 'none') {
            progressDiv.style.display = 'block';
        }

        const progress = Math.min(100, Math.max(0, Number(data.progress) || 0));
        const progressBar = document.getElementById('transfer-progress-bar');
        if (progressBar) {
            progressBar.style.width = `${progress.toFixed(1)}%`;
            progressBar.className = progress >= 100 ? 'progress-bar-fill done' : 'progress-bar-fill';
        }

        const pctEl = document.getElementById('transfer-percent');
        if (pctEl) pctEl.textContent = `${progress.toFixed(1)}%`;

        const statusText = document.getElementById('transfer-status-text');
        if (statusText) {
            if (progress >= 99.9) {
                statusText.textContent = '正在校验与收尾...';
                statusText.style.color = 'var(--success)';
            } else if (progress > 0) {
                statusText.textContent = isSend ? '正在发送文件...' : '正在接收文件...';
                statusText.style.color = 'var(--text-main)';
            } else {
                statusText.textContent = isSend ? '准备发送...' : '等待数据...';
                statusText.style.color = 'var(--text-muted)';
            }
        }

        const speedText = document.getElementById('transfer-speed');
        if (speedText) {
            const speed = Number(data.speed) || 0;
            speedText.textContent = `${speed.toFixed(2)} MB/s`;
        }

        const bytesText = document.getElementById('transfer-bytes');
        if (bytesText && data.total > 0) {
            const current = isSend ? (data.sent || 0) : (data.received || 0);
            bytesText.textContent = `${formatBytes(current)} / ${formatBytes(data.total)}`;
        }

        const etaText = document.getElementById('transfer-eta');
        if (etaText) {
            if (data.speed > 0 && data.remainingBytes > 0) {
                const sec = (data.remainingBytes / (1024 * 1024)) / data.speed;
                if (sec < 60) etaText.textContent = `剩余: ${Math.ceil(sec)} 秒`;
                else if (sec < 3600) etaText.textContent = `剩余: ${Math.floor(sec / 60)} 分 ${Math.floor(sec % 60)} 秒`;
                else etaText.textContent = `剩余: ${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
            } else {
                etaText.textContent = '剩余: --';
            }
        }
    },

    addHistory(entry) {
        this.history.unshift(entry);
        if (this.history.length > CONFIG.MAX_HISTORY_ITEMS) this.history.pop();
        this.renderHistory();
    },

    clearHistory() {
        this.history = [];
        this.renderHistory();
    },

    renderHistory() {
        const card = document.getElementById('transfer-history-card');
        const tbody = document.getElementById('transfer-history-list');
        const count = document.getElementById('transfer-history-count');
        if (!card || !tbody) return;
        if (!this.history.length) {
            card.style.display = 'none';
            tbody.innerHTML = '';
            return;
        }
        card.style.display = 'block';
        if (count) count.textContent = `${this.history.length} 条`;

        const frag = document.createDocumentFragment();
        this.history.forEach(item => {
            const tr = document.createElement('tr');
            const badgeCls = item.ok ? 'badge-open' : 'badge-error';
            tr.innerHTML = `
                <td><span class="badge badge-neutral">${escapeHtml(item.direction)}</span></td>
                <td title="${escapeHtml(item.fileName)}">${escapeHtml(item.fileName)}</td>
                <td class="mono">${formatBytes(item.fileSize)}</td>
                <td class="mono">${escapeHtml(item.protocol)} · ${item.speedMbps > 0 ? `${item.speedMbps.toFixed(1)} Mbps` : '-'}</td>
                <td><span class="badge ${badgeCls}">${escapeHtml(item.resultText)}</span></td>
                <td class="mono">${escapeHtml(item.time)}</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    handleComplete(data, direction) {
        const progressBar = document.getElementById('transfer-progress-bar');
        const statusText = document.getElementById('transfer-status-text');
        const pctEl = document.getElementById('transfer-percent');

        const ok = data.match !== false;
        if (progressBar) {
            progressBar.style.width = '100%';
            progressBar.className = ok ? 'progress-bar-fill done' : 'progress-bar-fill error';
        }
        if (pctEl) pctEl.textContent = '100%';
        if (statusText) {
            statusText.textContent = ok
                ? `传输完成: ${data.fileName || ''}`
                : `校验失败: ${data.fileName || ''}`;
            statusText.style.color = ok ? 'var(--success)' : 'var(--danger)';
        }

        const bytesText = document.getElementById('transfer-bytes');
        if (bytesText && data.fileSize !== undefined) {
            const formatted = formatBytes(data.fileSize);
            bytesText.textContent = `${formatted} / ${formatted}`;
        }

        const speedText = document.getElementById('transfer-speed');
        if (speedText && Number.isFinite(data.averageSpeed) && data.averageSpeed > 0) {
            speedText.textContent = `平均 ${(data.averageSpeed / 8).toFixed(2)} MB/s (${data.averageSpeed.toFixed(1)} Mbps)`;
        }

        const etaText = document.getElementById('transfer-eta');
        if (etaText) {
            etaText.textContent = data.duration ? `耗时: ${Number(data.duration).toFixed(2)}s` : '已完成';
        }

        const proto = data.protocol || 'HRUFT';
        this.addHistory({
            direction: direction === 'send' ? '发送' : '接收',
            fileName: data.fileName || '未知文件',
            fileSize: data.fileSize || 0,
            protocol: proto,
            speedMbps: Number(data.averageSpeed) || 0,
            ok,
            resultText: ok ? (proto === 'HRUFT' ? 'BLAKE3 通过' : '完成') : '校验失败',
            time: new Date().toLocaleTimeString()
        });

        if (!ok) {
            showToast(`文件 ${data.fileName || ''} 哈希校验失败，请重试`, 'error', 4500);
        } else {
            showToast(`传输完成: ${data.fileName || ''}`, 'success', 2600);
        }
    },

    handleError(data) {
        const bar = document.getElementById('transfer-progress-bar');
        if (bar) bar.className = 'progress-bar-fill error';
        const statusText = document.getElementById('transfer-status-text');
        if (statusText) {
            statusText.textContent = `传输异常: ${data.error || '未知错误'}`;
            statusText.style.color = 'var(--danger)';
        }
        UIController.log('transfer-log-output', `❌ 错误: ${data.error || '未知错误'}`, 'error');
        showToast(data.error || '文件传输失败', 'error', 3500);
    }
};

// ==================== 10. 网络诊断工具箱 (端口 / DNS / 路由) ====================
const DiagnosticsModule = {
    portResults: [],
    traceHops: [],

    switchSubTab(mode) {
        StateManager.diagSubTab = mode;
        ['port', 'dns', 'trace'].forEach(m => {
            const panel = document.getElementById(`diag-panel-${m}`);
            if (panel) panel.style.display = m === mode ? 'block' : 'none';
        });
        document.querySelectorAll('#diagnostics .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
        });
    },

    // --- A. TCP 端口探测 ---
    usePortPreset(spec) {
        const input = document.getElementById('port-spec');
        if (input) input.value = spec;
    },

    setPortScanning(running) {
        StateManager.portScanning = Boolean(running);
        const btn = document.getElementById('btn-port-scan');
        if (btn) {
            btn.textContent = running ? '停止探测' : '开始探测';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    togglePortScan() {
        if (!StateManager.portScanning) {
            const target = document.getElementById('port-target').value.trim();
            const ports = document.getElementById('port-spec').value.trim();
            const timeout = parseInt(document.getElementById('port-timeout').value, 10) || 1000;
            if (!target || !ports) {
                showToast('请填写目标主机与端口列表', 'warning');
                return;
            }
            Prefs.save({ portTarget: target, portSpec: ports });
            this.portResults = [];
            this.renderPortResults();

            const card = document.getElementById('port-progress');
            if (card) card.style.display = 'block';
            const bar = document.getElementById('port-progress-bar');
            if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
            document.getElementById('port-progress-percent').textContent = '0%';
            document.getElementById('port-progress-text').textContent = '准备探测...';

            this.setPortScanning(true);
            window.api.startPortScan({ target, ports, timeout });
        } else {
            window.api.stopPortScan();
            this.setPortScanning(false);
        }
    },

    handlePortResult(item) {
        if (!item || !item.port) return;
        const idx = this.portResults.findIndex(r => r.port === item.port);
        if (idx >= 0) this.portResults[idx] = item;
        else this.portResults.push(item);
        this.portResults.sort((a, b) => a.port - b.port);
        this.renderPortResults();
    },

    handlePortStatus(status) {
        if (!status) return;
        const bar = document.getElementById('port-progress-bar');
        const txt = document.getElementById('port-progress-text');
        const pct = document.getElementById('port-progress-percent');

        if (status.status === 'scanning') {
            if (bar) bar.style.width = `${status.percent || 0}%`;
            if (pct) pct.textContent = `${status.percent || 0}%`;
            if (txt) { txt.textContent = status.message || '探测中...'; txt.style.color = ''; }
        } else if (status.status === 'completed') {
            this.setPortScanning(false);
            if (bar) { bar.style.width = '100%'; bar.className = 'progress-bar-fill done'; }
            if (pct) pct.textContent = '100%';
            if (txt) { txt.textContent = status.message || '探测完成'; txt.style.color = 'var(--success)'; }
            showToast(status.message || '端口探测完成', 'success');
        } else if (status.status === 'stopped') {
            this.setPortScanning(false);
            if (txt) { txt.textContent = status.message || '已停止'; txt.style.color = 'var(--warning)'; }
        } else if (status.status === 'error') {
            this.setPortScanning(false);
            if (bar) bar.className = 'progress-bar-fill error';
            if (txt) { txt.textContent = status.message || '探测出错'; txt.style.color = 'var(--danger)'; }
            showToast(status.message || '端口探测失败', 'error');
        }
    },

    renderPortResults() {
        const tbody = document.getElementById('port-results-list');
        const badge = document.getElementById('port-open-count');
        const onlyOpen = Boolean(document.getElementById('port-only-open')?.checked);

        const openCount = this.portResults.filter(r => r.status === 'open').length;
        if (badge) badge.textContent = `${openCount} 开放 / 共 ${this.portResults.length}`;
        if (!tbody) return;

        const list = onlyOpen ? this.portResults.filter(r => r.status === 'open') : this.portResults;
        if (!list.length) {
            const emptyMsg = this.portResults.length
                ? '没有开放的端口'
                : (StateManager.portScanning ? '正在探测端口...' : '输入目标与端口表达式后点击「开始探测」');
            tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${emptyMsg}</td></tr>`;
            return;
        }

        const statusMap = {
            open: ['开放', 'badge-open'],
            closed: ['关闭 (拒绝)', 'badge-closed'],
            timeout: ['超时', 'badge-timeout'],
            filtered: ['不可达 / 过滤', 'badge-timeout']
        };

        const frag = document.createDocumentFragment();
        list.forEach(item => {
            const [label, cls] = statusMap[item.status] || [item.status, 'badge-neutral'];
            const tr = document.createElement('tr');
            const svcCls = item.service === 'Unknown' ? 'vendor-muted' : '';
            tr.innerHTML = `
                <td class="mono">${item.port}</td>
                <td class="${svcCls}">${escapeHtml(item.service)}</td>
                <td><span class="badge ${cls}">${label}</span></td>
                <td class="mono">${item.latencyMs !== null && item.latencyMs !== undefined ? `${item.latencyMs} ms` : '-'}</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    exportPortCsv() {
        if (!this.portResults.length) {
            showToast('暂无端口探测结果可导出', 'warning', 2000);
            return;
        }
        const target = document.getElementById('port-target')?.value.trim() || 'ports';
        const rows = [['Target', 'Port', 'Service', 'Status', 'Latency_ms']];
        this.portResults.forEach(r => rows.push([target, r.port, r.service, r.status, r.latencyMs ?? '']));
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`ports-${target.replace(/[^a-zA-Z0-9.-]/g, '_')}-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.portResults.length} 条端口记录`, 'success');
    },

    // --- B. DNS 解析查询 ---
    async runDnsLookup() {
        const host = document.getElementById('dns-host').value.trim();
        const type = document.getElementById('dns-type').value;
        const server = document.getElementById('dns-server').value;
        const btn = document.getElementById('btn-dns-query');
        const tbody = document.getElementById('dns-results-list');
        const meta = document.getElementById('dns-meta-badge');

        if (!host) {
            showToast('请输入域名或 IP 地址', 'warning');
            return;
        }
        Prefs.save({ dnsHost: host });
        if (btn) btn.disabled = true;
        if (meta) meta.textContent = '查询中...';
        if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">正在向 DNS 服务器发起查询...</td></tr>';

        try {
            const res = await window.api.dnsLookup({ host, type, server });
            if (!res || !res.ok) {
                if (meta) meta.textContent = `失败 · ${res?.durationMs ?? 0} ms`;
                if (tbody) {
                    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">查询失败: ${escapeHtml(res?.error || '无记录')}</td></tr>`;
                }
                return;
            }
            if (meta) meta.textContent = `${res.server} · ${res.durationMs} ms · ${res.records.length} 条记录`;
            if (!res.records.length) {
                tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">未找到匹配的 DNS 记录</td></tr>';
                return;
            }

            const frag = document.createDocumentFragment();
            res.records.forEach(rec => {
                const tr = document.createElement('tr');
                const note = rec.ttl !== undefined ? `TTL ${rec.ttl}s` : (rec.extra || '-');
                const isIpv4 = rec.type === 'A';
                tr.innerHTML = `
                    <td><span class="badge badge-type">${escapeHtml(rec.type)}</span></td>
                    <td class="mono break-all">${escapeHtml(rec.value)}</td>
                    <td class="mono">${escapeHtml(note)}</td>
                    <td>
                        <div class="row-actions">
                            <button type="button" class="btn-sm" data-act="copy">复制</button>
                            ${isIpv4 ? '<button type="button" class="btn-sm" data-act="ping">Ping</button><button type="button" class="btn-sm" data-act="port">测端口</button>' : ''}
                        </div>
                    </td>
                `;
                tr.querySelector('[data-act="copy"]').addEventListener('click', () => copyText(rec.value, rec.type));
                if (isIpv4) {
                    tr.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(rec.value));
                    tr.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(rec.value));
                }
                frag.appendChild(tr);
            });
            tbody.innerHTML = '';
            tbody.appendChild(frag);
        } catch (e) {
            if (meta) meta.textContent = '查询异常';
            if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">查询异常: ${escapeHtml(e.message)}</td></tr>`;
        } finally {
            if (btn) btn.disabled = false;
        }
    },

    // --- C. 路由追踪 ---
    setTraceRunning(running) {
        StateManager.traceRunning = Boolean(running);
        const btn = document.getElementById('btn-trace');
        if (btn) {
            btn.textContent = running ? '停止追踪' : '开始追踪';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        UIController.syncGlobalStatus();
    },

    toggleTraceroute() {
        if (!StateManager.traceRunning) {
            const target = document.getElementById('trace-target').value.trim();
            const maxHops = parseInt(document.getElementById('trace-max-hops').value, 10) || 20;
            if (!target) {
                showToast('请输入路由追踪目标地址', 'warning');
                return;
            }
            Prefs.save({ traceTarget: target });
            this.traceHops = [];
            this.renderTraceHops();
            const badge = document.getElementById('trace-status-badge');
            if (badge) badge.textContent = '正在追踪...';
            this.setTraceRunning(true);
            window.api.startTraceroute({ target, maxHops });
        } else {
            window.api.stopTraceroute();
            this.setTraceRunning(false);
        }
    },

    handleTraceHop(hop) {
        if (!hop || !hop.hop) return;
        const idx = this.traceHops.findIndex(h => h.hop === hop.hop);
        if (idx >= 0) this.traceHops[idx] = hop;
        else this.traceHops.push(hop);
        this.traceHops.sort((a, b) => a.hop - b.hop);
        this.renderTraceHops();
    },

    handleTraceStatus(status) {
        if (!status) return;
        const badge = document.getElementById('trace-status-badge');
        if (badge && status.message) badge.textContent = status.message;
        if (status.status !== 'running') {
            this.setTraceRunning(false);
            if (status.status === 'error') showToast(status.message || '路由追踪失败', 'error', 4000);
        }
    },

    renderTraceHops() {
        const tbody = document.getElementById('trace-hops-list');
        if (!tbody) return;
        if (!this.traceHops.length) {
            tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${StateManager.traceRunning ? '正在等待第一跳响应...' : '点击「开始追踪」逐跳分析网络链路延迟'}</td></tr>`;
            return;
        }
        const maxAvg = Math.max(10, ...this.traceHops.map(h => h.avgMs || 0));
        const frag = document.createDocumentFragment();
        this.traceHops.forEach(hop => {
            const tr = document.createElement('tr');
            const rttText = hop.rtts && hop.rtts.length
                ? hop.rtts.map(v => `${v.toFixed(1)} ms`).join(' / ')
                : '* * * (超时)';
            const avgHtml = hop.avgMs !== null
                ? (() => {
                    const pct = Math.min(100, Math.max(4, (hop.avgMs / maxAvg) * 100));
                    const fillCls = hop.avgMs > 150 ? 'bad' : hop.avgMs > 60 ? 'warn' : '';
                    return `<div class="trace-bar-wrap"><span class="mono">${hop.avgMs.toFixed(1)} ms</span><div class="trace-bar-track"><div class="trace-bar-fill ${fillCls}" style="width:${pct.toFixed(0)}%"></div></div></div>`;
                })()
                : '<span class="badge badge-timeout">超时</span>';

            tr.innerHTML = `
                <td class="mono">#${hop.hop}</td>
                <td class="mono ${hop.timeout ? 'vendor-muted' : ''}">${escapeHtml(hop.host)}</td>
                <td class="mono ${hop.timeout ? 'vendor-muted' : ''}">${escapeHtml(rttText)}</td>
                <td>${avgHtml}</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    }
};

// ==================== 11. 全局函数暴露与初始化 ====================
window.NetworkInfoModule = NetworkInfoModule;
window.NetworkScanModule = NetworkScanModule;
window.PingModule = PingModule;
window.ThroughputModule = ThroughputModule;
window.FileTransferModule = FileTransferModule;
window.DiagnosticsModule = DiagnosticsModule;

window.showTab = (id) => UIController.showTab(id);
window.togglePing = () => PingModule.toggle();
window.toggleScan = () => NetworkScanModule.toggle();
window.switchTpMode = (m) => ThroughputModule.switchMode(m);
window.toggleTpServer = () => ThroughputModule.toggleServer();
window.toggleTpClient = () => ThroughputModule.toggleClient();
window.switchTransferMode = (m) => FileTransferModule.switchMode(m);
window.toggleUdtConfig = () => FileTransferModule.toggleUdtConfig();
window.triggerFileSelect = () => FileTransferModule.selectFile();
window.sendFile = () => FileTransferModule.sendFile();
window.cancelSend = () => FileTransferModule.cancelSend();
window.selectSavePath = () => FileTransferModule.selectSavePath();
window.toggleTransferServer = () => FileTransferModule.toggleServer();
window.startTransferServer = () => FileTransferModule.toggleServer();
window.copyIp = (ip) => copyText(ip, 'IP');

document.addEventListener('DOMContentLoaded', () => {
    // 恢复上次使用偏好
    const saved = Prefs.load();
    if (saved.pingTarget) document.getElementById('ping-target').value = saved.pingTarget;
    if (saved.tpClientIp) document.getElementById('tp-client-ip').value = saved.tpClientIp;
    if (saved.tpPort) {
        document.getElementById('tp-server-port').value = saved.tpPort;
        document.getElementById('tp-client-port').value = saved.tpPort;
    }
    if (saved.transferIp) document.getElementById('transfer-target-ip').value = saved.transferIp;
    if (saved.transferPort) document.getElementById('transfer-target-port').value = saved.transferPort;
    if (saved.transferRecvPort) document.getElementById('transfer-recv-port').value = saved.transferRecvPort;
    if (saved.transferSavePath) document.getElementById('transfer-save-path').value = saved.transferSavePath;
    if (saved.portTarget) document.getElementById('port-target').value = saved.portTarget;
    if (saved.portSpec) document.getElementById('port-spec').value = saved.portSpec;
    if (saved.dnsHost) document.getElementById('dns-host').value = saved.dnsHost;
    if (saved.traceTarget) document.getElementById('trace-target').value = saved.traceTarget;

    if (window.api?.getVersion) {
        window.api.getVersion().then(ver => {
            const el = document.getElementById('app-version');
            if (el && ver) el.textContent = `v${ver}`;
        }).catch(() => {});
    }

    UIController.showTab('info');
    ThroughputModule.syncUdpField();
    FileTransferModule.initDropZone();
    NetworkInfoModule.refreshAll();
    PingModule.initChart();
    ThroughputModule.initChart();

    // 快捷键：Enter 触发查询/测试，Ctrl/Cmd + 1~6 切换模块
    document.getElementById('ping-target')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !StateManager.isPinging) PingModule.toggle();
    });
    document.getElementById('dns-host')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') DiagnosticsModule.runDnsLookup();
    });
    document.getElementById('port-target')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !StateManager.portScanning) DiagnosticsModule.togglePortScan();
    });
    document.getElementById('trace-target')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !StateManager.traceRunning) DiagnosticsModule.toggleTraceroute();
    });

    const tabOrder = ['info', 'ping', 'scan', 'throughput', 'transfer', 'diagnostics'];
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
            const idx = Number(e.key) - 1;
            if (idx >= 0 && idx < tabOrder.length) {
                e.preventDefault();
                UIController.showTab(tabOrder[idx]);
            }
        }
    });

    // 绑定后端事件
    window.api.onPingReply((data) => PingModule.handleReply(data));
    window.api.onPingStatus?.((s) => PingModule.handleStatus(s));
    window.api.onScanStatus((data) => NetworkScanModule.handleStatus(data));
    window.api.onScanDeviceFound((device) => NetworkScanModule.addDevice(device));
    window.api.onTpData((speed) => ThroughputModule.handleData(speed));
    window.api.onTpLog((msg) => UIController.log('tp-log', msg));
    window.api.onTpServerStatus?.((s) => ThroughputModule.setServerRunning(s?.running));
    window.api.onTpClientStatus?.((s) => ThroughputModule.setClientRunning(s?.running));
    window.api.onTransferLog((msg) => UIController.log('transfer-log-output', msg));
    window.api.onTransferServerStatus?.((s) => FileTransferModule.setServerRunning(s?.running));
    window.api.onFileSendQueue?.((s) => FileTransferModule.handleQueueStatus(s));

    window.api.onPortResult?.((r) => DiagnosticsModule.handlePortResult(r));
    window.api.onPortStatus?.((s) => DiagnosticsModule.handlePortStatus(s));
    window.api.onTraceHop?.((h) => DiagnosticsModule.handleTraceHop(h));
    window.api.onTraceStatus?.((s) => DiagnosticsModule.handleTraceStatus(s));

    window.api.onUpdaterStatus?.((data) => {
        if (!data) return;
        if (data.state === 'available') showToast(data.message || '发现新版本，正在后台下载…', 'info');
        if (data.state === 'downloaded') showToast(data.message || '新版本已就绪，退出应用时将自动安装', 'success', 8000);
    });

    window.api.onFileSendProgress((data) => FileTransferModule.handleProgress(data, 'send'));
    window.api.onFileTransferProgress((data) => FileTransferModule.handleProgress(data, 'receive'));
    window.api.onFileSendComplete((data) => FileTransferModule.handleComplete(data, 'send'));
    window.api.onFileTransferComplete((data) => FileTransferModule.handleComplete(data, 'receive'));
    window.api.onFileSendError((data) => FileTransferModule.handleError(data));
    window.api.onFileTransferError((data) => FileTransferModule.handleError(data));

    window.api.onFileSendStart?.((data) => {
        const progressDiv = document.getElementById('transfer-progress');
        if (progressDiv) progressDiv.style.display = 'block';
        const bar = document.getElementById('transfer-progress-bar');
        if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
        document.getElementById('transfer-percent').textContent = '0%';
        const statusText = document.getElementById('transfer-status-text');
        if (statusText) {
            statusText.textContent = `正在发送: ${data.fileName || ''}`;
            statusText.style.color = 'var(--text-main)';
        }
    });

    window.api.onFileTransferStart?.((data) => {
        const progressDiv = document.getElementById('transfer-progress');
        if (progressDiv) progressDiv.style.display = 'block';
        const bar = document.getElementById('transfer-progress-bar');
        if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
        document.getElementById('transfer-percent').textContent = '0%';
        const statusText = document.getElementById('transfer-status-text');
        if (statusText) {
            statusText.textContent = `正在接收: ${data.fileName || ''}`;
            statusText.style.color = 'var(--text-main)';
        }
    });

    window.addEventListener('beforeunload', () => {
        window.api?.removeAllListeners?.();
    });
});