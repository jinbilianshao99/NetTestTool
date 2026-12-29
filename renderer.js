/**
 * renderer.js - NetTestTool Pro v1.7.0 核心渲染进程逻辑
 * 配套模块位于 renderer-pro.js（收藏设备库、稳定性监控、Socket 调试、报文工具、自动化与报告、全局命令面板）
 */

// ==================== 1. 全局状态与配置 ====================
const CONFIG = {
    PING_MAX_POINTS: 50,
    TP_MAX_POINTS: 30,
    MAX_LOG_LINES: 500,
    NIC_SPARK_POINTS: 24,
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
    theme: 'dark',
    activeTab: 'info',
    infoTableTab: 'arp',
    nicMonitoring: false,
    isPinging: false,
    isMultiPinging: false,
    stabilityRunning: false,
    pingMode: 'single',
    isScanning: false,
    tpMode: 'server',
    tpServerRunning: false,
    tpClientRunning: false,
    transferMode: 'send',
    transferServerRunning: false,
    transferSending: false,
    socketRunning: false,
    diagSubTab: 'layered',
    portScanning: false,
    traceRunning: false,
    autoRunning: false,
    charts: { ping: null, throughput: null },
    chartDirty: { ping: false, throughput: false },
    pingStats: {
        count: 0, sent: 0, lost: 0, sum: 0,
        min: Infinity, max: 0, last: null,
        jitterSum: 0, jitterCount: 0,
        rttValues: []
    }
};

// ==================== 2. 通用工具函数 ====================
function debounce(fn, wait = 140) {
    let timer = null;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), wait);
    };
}

function calcPercentile(values, percentile) {
    if (!Array.isArray(values) || !values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.ceil((percentile / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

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

function formatRateBps(bytesPerSec) {
    const n = Number(bytesPerSec);
    if (!Number.isFinite(n) || n <= 0) return '0 B/s';
    return `${formatBytes(n)}/s`;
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
        try { return JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEY) || '{}'); }
        catch (e) { return {}; }
    },
    save(patch) {
        try {
            const cur = this.load();
            localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify({ ...cur, ...patch }));
        } catch (e) {}
    }
};

const ThemeController = {
    apply(theme, persist = true) {
        const next = theme === 'light' ? 'light' : 'dark';
        StateManager.theme = next;
        document.documentElement.setAttribute('data-theme', next);
        const btn = document.getElementById('btn-theme-toggle');
        if (btn) {
            btn.title = next === 'light' ? '切换到深色工程主题' : '切换到浅色日间主题';
            btn.innerHTML = next === 'light'
                ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg><span>深色</span>'
                : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg><span>浅色</span>';
        }
        const gridColor = next === 'light' ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.06)';
        const tickColor = next === 'light' ? '#475569' : '#7d8590';
        CONFIG.CHART_COLORS.grid = gridColor;
        CONFIG.CHART_COLORS.tick = tickColor;
        Object.values(StateManager.charts).forEach(chart => {
            if (!chart) return;
            if (chart.options?.scales?.y) {
                chart.options.scales.y.grid.color = gridColor;
                chart.options.scales.y.ticks.color = tickColor;
            }
            chart.update('none');
        });
        if (persist) Prefs.save({ theme: next });
    },
    toggle() {
        this.apply(StateManager.theme === 'dark' ? 'light' : 'dark', true);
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

        if (tabId === 'info') {
            NetworkInfoModule.paintAllNicTraffic();
        } else if (tabId === 'ping' && StateManager.charts.ping) {
            requestAnimationFrame(() => {
                if (StateManager.chartDirty.ping) {
                    StateManager.chartDirty.ping = false;
                    StateManager.charts.ping.update('none');
                }
                StateManager.charts.ping.resize();
            });
        } else if (tabId === 'throughput' && StateManager.charts.throughput) {
            requestAnimationFrame(() => {
                if (StateManager.chartDirty.throughput) {
                    StateManager.chartDirty.throughput = false;
                    StateManager.charts.throughput.update('none');
                }
                StateManager.charts.throughput.resize();
            });
        } else if (tabId === 'automation' && window.TestHistoryModule) {
            window.TestHistoryModule.load();
        }
    },

    syncGlobalStatus() {
        const setDot = (id, running) => {
            const el = document.getElementById(id);
            if (el) el.classList.toggle('running', Boolean(running));
        };
        const pingActive = StateManager.isPinging || StateManager.isMultiPinging || StateManager.stabilityRunning;
        const tpActive = StateManager.tpServerRunning || StateManager.tpClientRunning;
        const transferActive = StateManager.transferServerRunning || StateManager.transferSending;
        const diagActive = StateManager.portScanning || StateManager.traceRunning;

        setDot('dot-info', StateManager.nicMonitoring);
        setDot('dot-scan', StateManager.isScanning);
        setDot('dot-ping', pingActive);
        setDot('dot-throughput', tpActive);
        setDot('dot-transfer', transferActive);
        setDot('dot-socket', StateManager.socketRunning);
        setDot('dot-diagnostics', diagActive);
        setDot('dot-automation', StateManager.autoRunning);

        const activeTasks = [];
        if (StateManager.nicMonitoring) activeTasks.push('网卡监控');
        if (StateManager.isScanning) activeTasks.push('扫描');
        if (pingActive) activeTasks.push('Ping');
        if (tpActive) activeTasks.push('测速');
        if (transferActive) activeTasks.push('传输');
        if (StateManager.socketRunning) activeTasks.push('Socket');
        if (diagActive) activeTasks.push('诊断');
        if (StateManager.autoRunning) activeTasks.push('自动化');

        const dot = document.getElementById('global-status-dot');
        const txt = document.getElementById('global-status-text');
        const stopAllBtn = document.getElementById('btn-stop-all-tasks');
        if (dot) dot.classList.toggle('busy', activeTasks.length > 0);
        if (txt) {
            txt.textContent = activeTasks.length > 0 ? `运行中: ${activeTasks.join(' · ')}` : '系统就绪';
        }
        if (stopAllBtn) {
            stopAllBtn.style.display = activeTasks.length > 0 ? 'inline-flex' : 'none';
        }
    },

    async stopAllTasks() {
        try { await window.api?.stopAllTasks?.(); } catch (e) {}
        if (StateManager.nicMonitoring) {
            StateManager.nicMonitoring = false;
            const nicBtn = document.getElementById('btn-nic-monitor');
            if (nicBtn) { nicBtn.textContent = '开启流量监控'; nicBtn.className = 'btn btn-secondary'; }
        }
        if (StateManager.isScanning) {
            StateManager.isScanning = false;
            const scanBtn = document.getElementById('btn-scan');
            if (scanBtn) { scanBtn.textContent = '开始扫描'; scanBtn.className = 'btn btn-success'; }
        }
        PingModule.setRunning(false);
        PingModule.setMultiRunning(false);
        window.StabilityMonitorModule?.setRunning?.(false);
        ThroughputModule.setServerRunning(false);
        ThroughputModule.setClientRunning(false);
        FileTransferModule.setServerRunning(false);
        FileTransferModule.setSendingState(false);
        window.SocketDebugModule?.setRunning?.(false, '未连接');
        DiagnosticsModule.setPortScanning(false);
        DiagnosticsModule.setTraceRunning(false);
        window.AutomationModule?.setRunning?.(false);
        this.syncGlobalStatus();
        showToast('已停止全部运行中任务', 'info', 2200);
    },

    classifyLogLine(message, explicitType) {
        if (explicitType && explicitType !== 'info') return `log-${explicitType}`;
        const text = String(message || '');
        if (/^[━─]{6,}/.test(text.trim())) return 'log-divider';
        if (/❌|失败|错误|超时/.test(text)) return 'log-error';
        if (/丢包率|UDP 抖动/.test(text)) return 'log-loss';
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
            while (output.childNodes.length > CONFIG.MAX_LOG_LINES) output.removeChild(output.firstChild);
            if (nearBottom) output.scrollTop = output.scrollHeight;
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
            showToast('内容为空', 'warning', 1800);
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
        PingModule.switchMode('single');
        UIController.showTab('ping');
        showToast(`已填入 Ping 目标: ${ip}`, 'info', 1800);
    },
    toThroughput(ip) {
        ['tp-client-ip', 'tp-ladder-ip', 'tp-compare-ip'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = ip;
        });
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
        NetworkScanModule.switchSubTab('discover');
        NetworkScanModule.updateRangePreview();
        UIController.showTab('scan');
    },
    toScanSubnet(ip, netmask, cidr) {
        const select = document.getElementById('scan-interface');
        if (select && ip) {
            let opt = select.querySelector('option[data-custom="1"]');
            if (!opt) {
                opt = document.createElement('option');
                opt.dataset.custom = '1';
                select.appendChild(opt);
            }
            opt.value = ip;
            opt.dataset.netmask = netmask || '';
            opt.textContent = `自定义子网 (${cidr || ip})`;
            select.value = ip;
        }
        NetworkScanModule.switchSubTab('discover');
        NetworkScanModule.updateRangePreview();
        UIController.showTab('scan');
        showToast(`已导入子网 ${cidr || ip} 到网段扫描`, 'info', 2200);
    },
    toPortScan(ip) {
        const input = document.getElementById('port-target');
        if (input) input.value = ip;
        DiagnosticsModule.switchSubTab('port');
        UIController.showTab('diagnostics');
        showToast(`已填入端口探测目标: ${ip}`, 'info', 1800);
    }
};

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
            ThroughputModule.renderEnvBanner(h.iperf);
            DiagnosticsModule.renderTraceHint(h.traceroute);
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
            ThroughputModule.renderLocalAddresses();
            FileTransferModule.renderLocalAddresses();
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
        NetworkScanModule.updateRangePreview();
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
            if (hasMac) row.querySelector('[data-act="wol"]').addEventListener('click', () => DiagnosticsModule.wakeMac(item.mac));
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

// ==================== 6. Ping 测试模块（单目标断点曲线 + 多目标并行） ====================
const PingModule = {
    samples: [],
    multiOrder: [],
    multiStats: new Map(),
    multiRenderScheduled: false,

    switchMode(mode) {
        StateManager.pingMode = mode;
        ['single', 'multi', 'stability'].forEach(m => {
            const panel = document.getElementById(`ping-${m}-panel`);
            if (panel) panel.style.display = m === mode ? 'block' : 'none';
        });
        document.querySelectorAll('#ping .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
        });
        if (mode === 'single' && StateManager.charts.ping) {
            requestAnimationFrame(() => StateManager.charts.ping.resize());
        }
    },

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
                    spanGaps: false,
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
                    y: { beginAtZero: true, grid: { color: CONFIG.CHART_COLORS.grid }, ticks: { color: CONFIG.CHART_COLORS.tick, font: { family: 'monospace', size: 11 } } },
                    x: { display: false }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: (c) => c.parsed.y === null ? ' 超时 / 丢包' : ` ${Number(c.parsed.y).toFixed(2)} ms` } }
                }
            }
        });
    },

    usePreset(target) {
        const input = document.getElementById('ping-target');
        if (input) input.value = target;
        Prefs.save({ pingTarget: target });
        if (StateManager.isPinging) { this.toggle(); this.toggle(); }
    },

    resetStats() {
        this.samples = [];
        this.pingRenderScheduled = false;
        StateManager.pingStats = {
            count: 0, sent: 0, lost: 0, sum: 0,
            min: Infinity, max: 0, last: null,
            jitterSum: 0, jitterCount: 0,
            rttValues: []
        };
        const chart = StateManager.charts.ping;
        if (chart) {
            chart.data.labels.length = 0;
            chart.data.datasets[0].data.length = 0;
            chart.update('none');
        }
        StateManager.chartDirty.ping = false;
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
            const p95 = calcPercentile(s.rttValues, 95);
            const p95Cls = p95 !== null ? (p95 < 60 ? 'good' : p95 < 180 ? 'warn' : 'bad') : '';
            setEl('ping-last', `${s.last.toFixed(1)} ms`, lastCls);
            setEl('ping-avg', `${avg.toFixed(1)} ms`, '');
            setEl('ping-p95', p95 !== null ? `${p95.toFixed(1)} ms` : '- ms', p95Cls);
            setEl('ping-minmax', `${s.min.toFixed(1)} / ${s.max.toFixed(1)}`, '');
            const jitter = s.jitterCount > 0 ? (s.jitterSum / s.jitterCount) : 0;
            setEl('ping-jitter', `${jitter.toFixed(1)} ms`, jitter > 30 ? 'warn' : '');
        } else {
            setEl('ping-last', '- ms', '');
            setEl('ping-avg', '- ms', '');
            setEl('ping-p95', '- ms', '');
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
            if (!config.target) { showToast('请输入 Ping 目标地址', 'warning'); return; }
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
        } else if (!status.running && status.reason === 'error') {
            showToast(status.error || 'Ping 执行出错，请检查日志', 'error', 3600);
        }
    },

    handleReply(data) {
        const text = String(data || '').trim();
        if (text) UIController.log('ping-output', text);
    },

    schedulePingPaint() {
        if (this.pingRenderScheduled) return;
        this.pingRenderScheduled = true;
        requestAnimationFrame(() => {
            this.pingRenderScheduled = false;
            this.renderStats();
            const chart = StateManager.charts.ping;
            if (!chart) return;
            if (StateManager.activeTab === 'ping' && StateManager.pingMode === 'single') {
                StateManager.chartDirty.ping = false;
                chart.update('none');
            } else {
                StateManager.chartDirty.ping = true;
            }
        });
    },

    handleSample(sample) {
        if (!sample) return;
        const stats = StateManager.pingStats;
        const chart = StateManager.charts.ping;
        const label = new Date(sample.timestamp || Date.now()).toLocaleTimeString();

        if (sample.status === 'missing_cmd') {
            showToast(sample.error || '系统缺少 ping 命令', 'error', 4000);
            return;
        }

        stats.sent += 1;
        if (sample.status === 'ok' && sample.rtt !== null && Number.isFinite(sample.rtt)) {
            const ms = Number(sample.rtt);
            stats.count += 1;
            stats.sum += ms;
            if (ms < stats.min) stats.min = ms;
            if (ms > stats.max) stats.max = ms;
            if (stats.last !== null) {
                stats.jitterSum += Math.abs(ms - stats.last);
                stats.jitterCount += 1;
            }
            stats.last = ms;
            stats.rttValues.push(ms);
            if (stats.rttValues.length > 500) stats.rttValues.shift();
            this.samples.push({ seq: stats.sent, time: sample.timestamp, status: 'OK', rttMs: ms });
            if (chart) {
                chart.data.labels.push(label);
                chart.data.datasets[0].data.push(ms);
            }
        } else {
            stats.lost += 1;
            this.samples.push({ seq: stats.sent, time: sample.timestamp, status: String(sample.status || 'TIMEOUT').toUpperCase(), rttMs: '' });
            // 超时或不可达时压入 null，使折线图渲染可见断点
            if (chart) {
                chart.data.labels.push(label);
                chart.data.datasets[0].data.push(null);
            }
        }
        if (this.samples.length > 1000) this.samples.shift();
        if (chart && chart.data.labels.length > CONFIG.PING_MAX_POINTS) {
            chart.data.labels.shift();
            chart.data.datasets[0].data.shift();
        }
        this.schedulePingPaint();
    },

    async saveToHistory() {
        const s = StateManager.pingStats;
        if (!s.sent) { showToast('暂无 Ping 统计可保存', 'warning'); return; }
        const target = document.getElementById('ping-target')?.value.trim() || 'ping';
        const avg = s.count > 0 ? (s.sum / s.count).toFixed(1) : '-';
        const p95Val = calcPercentile(s.rttValues, 95);
        const p95 = p95Val !== null ? p95Val.toFixed(1) : '-';
        const jitter = s.jitterCount > 0 ? (s.jitterSum / s.jitterCount).toFixed(1) : '0.0';
        const lossPct = ((s.lost / s.sent) * 100).toFixed(1);
        await window.api.saveTestHistory({
            category: 'Ping',
            title: `Ping ${target}`,
            passed: Number(lossPct) < 5 && s.count > 0,
            summary: `平均 ${avg} ms · P95 ${p95} ms · 抖动 ${jitter} ms · 丢包 ${lossPct}% (${s.count}/${s.sent})`,
            params: { 目标: target, 包大小: document.getElementById('ping-size')?.value || 32, 间隔秒: document.getElementById('ping-interval')?.value || 1 },
            metrics: { 平均延迟: `${avg} ms`, P95延迟: `${p95} ms`, 最小最大: s.count ? `${s.min.toFixed(1)} / ${s.max.toFixed(1)} ms` : '-', 抖动: `${jitter} ms`, 丢包率: `${lossPct}%` }
        });
        window.TestHistoryModule?.load();
        showToast('已保存到测试历史报告库', 'success');
    },

    exportCsv() {
        if (!this.samples.length) { showToast('暂无 Ping 采样数据可导出', 'warning', 2000); return; }
        const target = document.getElementById('ping-target')?.value.trim() || 'ping';
        const rows = [['Seq', 'Timestamp', 'Target', 'Status', 'RTT_ms']];
        this.samples.forEach(s => rows.push([s.seq, s.time, target, s.status, s.rttMs]));
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`ping-${target.replace(/[^a-zA-Z0-9.-]/g, '_')}-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.samples.length} 条 Ping 记录`, 'success');
    },

    useMultiPreset(targetsStr) {
        const input = document.getElementById('ping-multi-targets');
        if (input) input.value = targetsStr;
        Prefs.save({ multiPingTargets: targetsStr });
        if (StateManager.isMultiPinging) { this.toggleMulti(); this.toggleMulti(); }
    },

    setMultiRunning(running) {
        StateManager.isMultiPinging = Boolean(running);
        const btn = document.getElementById('btn-ping-multi');
        const badge = document.getElementById('ping-multi-badge');
        if (btn) {
            btn.textContent = running ? '停止对比' : '开始对比';
            btn.className = running ? 'btn btn-danger' : 'btn btn-success';
        }
        if (badge && !running) badge.textContent = this.multiOrder.length ? '已停止' : '就绪';
        UIController.syncGlobalStatus();
    },

    toggleMulti() {
        if (!StateManager.isMultiPinging) {
            const raw = (document.getElementById('ping-multi-targets')?.value || '').trim();
            const interval = parseFloat(document.getElementById('ping-multi-interval')?.value) || 1;
            if (!raw) { showToast('请输入至少一个目标地址', 'warning'); return; }
            Prefs.save({ multiPingTargets: raw });
            this.multiOrder = [];
            this.multiStats.clear();
            this.setMultiRunning(true);
            window.api.startMultiPing({ targets: raw, interval });
        } else {
            window.api.stopMultiPing();
            this.setMultiRunning(false);
        }
    },

    handleMultiStatus(status) {
        if (!status) return;
        if (status.error) { this.setMultiRunning(false); showToast(status.error, 'warning', 3200); return; }
        if (status.running && Array.isArray(status.targets)) {
            this.multiOrder = status.targets.slice();
            this.multiStats.clear();
            status.targets.forEach(t => {
                this.multiStats.set(t, { target: t, sent: 0, count: 0, lost: 0, sum: 0, min: Infinity, max: 0, last: null, subMs: false, jitterSum: 0, jitterCount: 0, ok: null, lastErr: '' });
            });
            const badge = document.getElementById('ping-multi-badge');
            if (badge) badge.textContent = `并行监测 ${status.targets.length} 个目标`;
            this.setMultiRunning(true);
            this.renderMultiTable();
            return;
        }
        if (!status.running) this.setMultiRunning(false);
    },

    handleMultiReply(res) {
        if (!res || !res.target) return;
        let s = this.multiStats.get(res.target);
        if (!s) {
            s = { target: res.target, sent: 0, count: 0, lost: 0, sum: 0, min: Infinity, max: 0, last: null, subMs: false, jitterSum: 0, jitterCount: 0, ok: null, lastErr: '' };
            this.multiStats.set(res.target, s);
            if (!this.multiOrder.includes(res.target)) this.multiOrder.push(res.target);
        }
        s.sent += 1;
        if (res.ok && res.rtt !== null && Number.isFinite(res.rtt)) {
            const ms = Number(res.rtt);
            s.count += 1; s.sum += ms;
            if (ms < s.min) s.min = ms;
            if (ms > s.max) s.max = ms;
            if (s.last !== null) { s.jitterSum += Math.abs(ms - s.last); s.jitterCount += 1; }
            s.last = ms; s.subMs = Boolean(res.subMs); s.ok = true; s.lastErr = '';
        } else {
            s.lost += 1; s.ok = false; s.lastErr = res.error || '超时';
        }
        if (!this.multiRenderScheduled) {
            this.multiRenderScheduled = true;
            requestAnimationFrame(() => { this.multiRenderScheduled = false; this.renderMultiTable(); });
        }
    },

    renderMultiTable() {
        const tbody = document.getElementById('ping-multi-list');
        if (!tbody) return;
        if (!this.multiOrder.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">点击「开始对比」并行监测多个目标的延迟与丢包情况</td></tr>';
            return;
        }
        const frag = document.createDocumentFragment();
        this.multiOrder.forEach(target => {
            const s = this.multiStats.get(target);
            if (!s) return;
            const tr = document.createElement('tr');
            const statusHtml = s.ok === null
                ? '<span class="badge badge-neutral">探测中</span>'
                : s.ok
                    ? '<span class="badge badge-open">在线</span>'
                    : `<span class="badge badge-error" title="${escapeHtml(s.lastErr)}">${escapeHtml(s.lastErr || '超时')}</span>`;
            const lastText = s.last !== null ? `${s.subMs ? '<' : ''}${s.last.toFixed(1)} ms` : '-';
            const lastStyle = s.last === null ? '' : s.last < 50 ? 'color:var(--success)' : s.last < 150 ? 'color:var(--warning)' : 'color:var(--danger)';
            const avgText = s.count > 0 ? `${(s.sum / s.count).toFixed(1)} ms` : '-';
            const minMaxText = s.count > 0 ? `${s.min.toFixed(1)} / ${s.max.toFixed(1)} ms` : '- / -';
            const jitterText = s.jitterCount > 0 ? `${(s.jitterSum / s.jitterCount).toFixed(1)} ms` : '-';
            const lossPct = s.sent > 0 ? (s.lost / s.sent) * 100 : 0;
            const lossStyle = s.sent === 0 ? '' : lossPct === 0 ? 'color:var(--success)' : lossPct < 5 ? 'color:var(--warning)' : 'color:var(--danger)';
            tr.innerHTML = `
                <td class="mono">${escapeHtml(s.target)}</td>
                <td>${statusHtml}</td>
                <td class="mono" style="${lastStyle}">${lastText}</td>
                <td class="mono">${avgText}</td>
                <td class="mono">${minMaxText}</td>
                <td class="mono">${jitterText}</td>
                <td class="mono" style="${lossStyle}">${lossPct.toFixed(1)}% (${s.count}/${s.sent})</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = '';
        tbody.appendChild(frag);
    },

    exportMultiCsv() {
        if (!this.multiOrder.length) { showToast('暂无多目标对比数据可导出', 'warning', 2000); return; }
        const rows = [['Target', 'Sent', 'Received', 'Lost', 'Loss_Pct', 'Last_ms', 'Avg_ms', 'Min_ms', 'Max_ms', 'Jitter_ms']];
        this.multiOrder.forEach(t => {
            const s = this.multiStats.get(t);
            if (!s) return;
            rows.push([
                s.target, s.sent, s.count, s.lost,
                s.sent > 0 ? ((s.lost / s.sent) * 100).toFixed(1) : '0.0',
                s.last !== null ? s.last.toFixed(1) : '',
                s.count > 0 ? (s.sum / s.count).toFixed(1) : '',
                s.count > 0 ? s.min.toFixed(1) : '',
                s.count > 0 ? s.max.toFixed(1) : '',
                s.jitterCount > 0 ? (s.jitterSum / s.jitterCount).toFixed(1) : ''
            ]);
        });
        const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\n');
        downloadFile(`multi-ping-${timestampSlug()}.csv`, csv, 'text/csv;charset=utf-8');
        showToast(`已导出 ${this.multiOrder.length} 个目标的对比记录`, 'success');
    }
};

// ==================== 7. 网段扫描模块 ====================
const NetworkScanModule = {
    devices: [],
    renderScheduled: false,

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
        const iface = (NetworkInfoModule.lastInterfaces || []).find(i => i.ip === ip);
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
            const iface = (NetworkInfoModule.lastInterfaces || []).find(i => i.ip === selectedIp);
            const customMask = selectedOpt?.dataset?.netmask || '';
            const config = {
                ip: selectedIp,
                netmask: customMask || (iface ? iface.netmask : undefined),
                timeout: parseInt(document.getElementById('scan-timeout').value, 10) || 250
            };

            this.devices = [];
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
        const progressBar = document.getElementById('scan-progress-bar');
        const progressText = document.getElementById('scan-progress-text');
        const progressPercent = document.getElementById('scan-progress-percent');
        const btn = document.getElementById('btn-scan');

        const resetBtn = () => {
            if (btn) { btn.textContent = '开始扫描'; btn.className = 'btn btn-success'; }
            this.renderDevices();
            UIController.syncGlobalStatus();
        };

        if (data.status === 'scanning') {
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
        } else if (data.status === 'stopped') {
            StateManager.isScanning = false;
            if (progressText) { progressText.textContent = data.message || '扫描已停止'; progressText.style.color = 'var(--warning)'; }
            resetBtn();
        } else if (data.status === 'error') {
            StateManager.isScanning = false;
            if (progressBar) progressBar.className = 'progress-bar-fill error';
            if (progressText) { progressText.textContent = `错误: ${data.error || data.message}`; progressText.style.color = 'var(--danger)'; }
            resetBtn();
        }
    },

    addDevice(device) {
        if (!device || !device.ip) return;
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
            if (hasMac) row.querySelector('[data-act="wol"]').addEventListener('click', () => DiagnosticsModule.wakeMac(device.mac));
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

// ==================== 8. 吞吐量测试模块 (iPerf 2 高级模式) ====================
const ThroughputModule = {
    stats: { count: 0, sum: 0, peak: 0, jitterMs: null, lossPct: null },

    renderEnvBanner(diag) {
        const banner = document.getElementById('tp-env-banner');
        if (!banner || !diag) return;
        if (diag.ok) {
            banner.style.display = 'block';
            banner.className = 'env-banner ok';
            const srcLabel = diag.source === 'system' ? '系统回退' : '随包内置';
            banner.textContent = `✅ iPerf2 引擎就绪 (${srcLabel}): ${diag.versionText || diag.path}${diag.hint ? ` · ${diag.hint}` : ''}`;
        } else {
            banner.style.display = 'block';
            banner.className = 'env-banner error';
            banner.textContent = `❌ iPerf2 环境自检失败: ${diag.error || '不可用'} — ${diag.hint || ''}`;
        }
    },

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
                    y: { beginAtZero: true, grid: { color: CONFIG.CHART_COLORS.grid }, ticks: { color: CONFIG.CHART_COLORS.tick, font: { family: 'monospace', size: 11 } } },
                    x: { display: false }
                },
                plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => ` ${Number(c.parsed.y).toFixed(2)} Mbps` } } }
            }
        });
    },

    renderLocalAddresses() {
        const bar = document.getElementById('tp-local-ips');
        if (!bar) return;
        const ifaces = NetworkInfoModule.lastInterfaces || [];
        const port = document.getElementById('tp-server-port')?.value || '5201';
        if (!ifaces.length) { bar.style.display = 'none'; return; }
        bar.style.display = 'flex';
        bar.innerHTML = '<span class="preset-label">本机地址 (点击复制供客户端连接):</span>';
        ifaces.forEach(i => {
            const btn = document.createElement('button');
            btn.type = 'button'; btn.className = 'chip';
            btn.textContent = `${i.ip}:${port}`; btn.title = `${i.name}`;
            btn.addEventListener('click', () => copyText(i.ip, '本机 IP'));
            bar.appendChild(btn);
        });
    },

    resetMetrics() {
        this.stats = { count: 0, sum: 0, peak: 0, jitterMs: null, lossPct: null };
        const chart = StateManager.charts.throughput;
        if (chart) { chart.data.labels.length = 0; chart.data.datasets[0].data.length = 0; chart.update('none'); }
        document.getElementById('tp-current').textContent = '当前: 0.00 Mbps';
        document.getElementById('tp-avg').textContent = '平均: 0.00 Mbps';
        document.getElementById('tp-peak').textContent = '峰值: 0.00 Mbps';
        const j = document.getElementById('tp-jitter');
        const l = document.getElementById('tp-loss');
        if (j) j.textContent = '抖动: - ms';
        if (l) l.textContent = 'UDP 丢包: -';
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
        ['server', 'client', 'ladder', 'compare'].forEach(m => {
            const el = document.getElementById(`tp-${m}-controls`);
            if (el) el.style.display = m === mode ? 'block' : 'none';
        });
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
        const map = [
            ['btn-tp-client', '停止测试', '开始测试'],
            ['btn-tp-ladder', '停止阶梯', '开始阶梯'],
            ['btn-tp-compare', '停止对比', '开始对比']
        ];
        map.forEach(([id, stopTxt, startTxt]) => {
            const btn = document.getElementById(id);
            if (btn) {
                btn.textContent = running ? stopTxt : startTxt;
                btn.className = running ? 'btn btn-danger' : 'btn btn-success';
            }
        });
        UIController.syncGlobalStatus();
    },

    async toggleServer() {
        if (!StateManager.tpServerRunning) {
            const port = parseInt(document.getElementById('tp-server-port').value, 10);
            const config = {
                port,
                protocol: document.getElementById('tp-server-protocol').value,
                bindAddress: document.getElementById('tp-server-bind')?.value || '',
                version: 'iperf2'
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
                bindAddress: document.getElementById('tp-client-bind')?.value || '',
                bidirMode: document.getElementById('tp-client-bidir')?.value || 'normal',
                version: 'iperf2'
            };
            if (!config.ip) { showToast('请输入目标服务器地址', 'warning'); return; }
            Prefs.save({ tpClientIp: config.ip, tpPort: config.port });
            this.resetMetrics();
            document.getElementById('tp-batch-card').style.display = 'none';
            window.api.startClient(config);
            this.setClientRunning(true);
        } else {
            window.api.stopClient();
            this.setClientRunning(false);
        }
    },

    toggleLadder() {
        if (!StateManager.tpClientRunning) {
            const ip = document.getElementById('tp-ladder-ip')?.value.trim();
            if (!ip) { showToast('请输入目标 UDP 服务端地址', 'warning'); return; }
            this.resetMetrics();
            window.api.startRateLadder({
                ip,
                port: parseInt(document.getElementById('tp-ladder-port')?.value, 10) || 5201,
                steps: document.getElementById('tp-ladder-steps')?.value || '10,50,100,200',
                stepDuration: parseInt(document.getElementById('tp-ladder-dur')?.value, 10) || 3,
                bindAddress: document.getElementById('tp-client-bind')?.value || ''
            });
            this.setClientRunning(true);
        } else {
            window.api.stopClient();
            this.setClientRunning(false);
        }
    },

    toggleCompare() {
        if (!StateManager.tpClientRunning) {
            const ip = document.getElementById('tp-compare-ip')?.value.trim();
            if (!ip) { showToast('请输入目标服务器地址', 'warning'); return; }
            this.resetMetrics();
            window.api.startTpCompare({
                ip,
                port: parseInt(document.getElementById('tp-compare-port')?.value, 10) || 5201,
                bandwidth: parseInt(document.getElementById('tp-compare-bw')?.value, 10) || 100,
                duration: parseInt(document.getElementById('tp-compare-dur')?.value, 10) || 5,
                bindAddress: document.getElementById('tp-client-bind')?.value || ''
            });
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
                chart.data.labels.shift(); chart.data.datasets[0].data.shift();
            }
            if (StateManager.activeTab === 'throughput') {
                StateManager.chartDirty.throughput = false;
                chart.update('none');
            } else {
                StateManager.chartDirty.throughput = true;
            }
        }
        this.stats.count += 1;
        this.stats.sum += speed;
        if (speed > this.stats.peak) this.stats.peak = speed;
        const avg = this.stats.sum / this.stats.count;
        document.getElementById('tp-current').textContent = `当前: ${speed.toFixed(2)} Mbps`;
        document.getElementById('tp-avg').textContent = `平均: ${avg.toFixed(2)} Mbps`;
        document.getElementById('tp-peak').textContent = `峰值: ${this.stats.peak.toFixed(2)} Mbps`;
    },

    handleMetrics(m) {
        if (!m) return;
        if (m.jitterMs !== null && m.jitterMs !== undefined) {
            this.stats.jitterMs = m.jitterMs;
            const j = document.getElementById('tp-jitter');
            if (j) j.textContent = `抖动: ${Number(m.jitterMs).toFixed(3)} ms`;
        }
        if (m.lossPct !== null && m.lossPct !== undefined) {
            this.stats.lossPct = m.lossPct;
            const l = document.getElementById('tp-loss');
            if (l) l.textContent = `UDP 丢包: ${Number(m.lossPct).toFixed(2)}%`;
        }
    },

    handleBatchResult(payload) {
        const card = document.getElementById('tp-batch-card');
        const tbody = document.getElementById('tp-batch-list');
        const title = document.getElementById('tp-batch-title');
        if (!card || !tbody || !payload || !Array.isArray(payload.results)) return;
        card.style.display = 'block';
        if (title) title.textContent = payload.mode === 'ladder' ? 'UDP 速率阶梯测试汇总' : 'TCP vs UDP 对比汇总';
        tbody.innerHTML = payload.results.map(r => `
            <tr>
                <td class="mono">${escapeHtml(r.label)}</td>
                <td><span class="badge badge-type">${escapeHtml(r.protocol || 'UDP')}</span></td>
                <td class="mono">${Number(r.avgMbps || 0).toFixed(2)} Mbps</td>
                <td class="mono">${Number(r.peakMbps || 0).toFixed(2)} Mbps</td>
                <td class="mono">${r.jitterMs !== null && r.jitterMs !== undefined ? `${Number(r.jitterMs).toFixed(3)} ms` : '-'}</td>
                <td class="mono">${r.lossPct !== null && r.lossPct !== undefined ? `${Number(r.lossPct).toFixed(2)}%` : '-'}</td>
                <td><span class="badge ${r.ok ? 'badge-open' : 'badge-error'}">${r.ok ? '完成' : '异常'}</span></td>
            </tr>
        `).join('');
    },

    async saveToHistory() {
        if (!this.stats.count) { showToast('暂无测速数据可保存', 'warning'); return; }
        const avg = (this.stats.sum / this.stats.count).toFixed(2);
        const peak = this.stats.peak.toFixed(2);
        const target = document.getElementById('tp-client-ip')?.value.trim() || '本机服务';
        await window.api.saveTestHistory({
            category: '吞吐量测试',
            title: `iPerf2 吞吐量 (${target})`,
            passed: Number(avg) > 0,
            summary: `平均 ${avg} Mbps · 峰值 ${peak} Mbps${this.stats.lossPct !== null ? ` · 丢包 ${this.stats.lossPct}%` : ''}`,
            params: { 目标: target, 模式: StateManager.tpMode },
            metrics: {
                平均速率: `${avg} Mbps`,
                峰值速率: `${peak} Mbps`,
                UDP抖动: this.stats.jitterMs !== null ? `${this.stats.jitterMs} ms` : '-',
                UDP丢包: this.stats.lossPct !== null ? `${this.stats.lossPct}%` : '-'
            }
        });
        window.TestHistoryModule?.load();
        showToast('测速结果已保存到测试历史报告库', 'success');
    }
};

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
        const ifaces = NetworkInfoModule.lastInterfaces || [];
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

// ==================== 10. 网络诊断、HTTP 调试与子网/WoL ====================
const DiagnosticsModule = {
    portResults: [],
    portRenderScheduled: false,
    traceHops: [],
    lastSubnet: null,

    switchSubTab(mode) {
        StateManager.diagSubTab = mode;
        ['layered', 'port', 'dns', 'trace', 'http', 'tools'].forEach(m => {
            const panel = document.getElementById(`diag-panel-${m}`);
            if (panel) panel.style.display = m === mode ? 'block' : 'none';
        });
        document.querySelectorAll('#diagnostics .mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
        });
        if (mode === 'tools') {
            if (!this.lastSubnet) this.calcSubnet();
            window.PacketToolsModule?.runAll();
        }
    },

    // --- 0. 一键分层诊断 ---
    async runLayered() {
        const target = (document.getElementById('layered-target')?.value || '').trim();
        const port = parseInt(document.getElementById('layered-port')?.value, 10) || null;
        const btn = document.getElementById('btn-layered');
        const verdictEl = document.getElementById('layered-verdict');
        const tbody = document.getElementById('layered-steps-list');
        if (!target) { showToast('请输入诊断目标地址', 'warning'); return; }
        if (btn) { btn.disabled = true; btn.textContent = '诊断中...'; }
        if (tbody) tbody.innerHTML = '<tr><td colspan="3" class="empty-cell">正在逐层检查本机网卡 → 网关 → DNS → 目标连通性...</td></tr>';
        try {
            const res = await window.api.runLayeredDiagnosis({ target, port });
            if (!res || !res.ok) {
                if (verdictEl) { verdictEl.style.display = 'block'; verdictEl.className = 'env-banner error'; verdictEl.textContent = res?.error || '诊断失败'; }
                return;
            }
            if (verdictEl) {
                verdictEl.style.display = 'block';
                verdictEl.className = res.passed ? 'env-banner ok' : 'env-banner error';
                verdictEl.textContent = `${res.passed ? '✅' : '❌'} ${res.verdict}`;
            }
            if (tbody) {
                tbody.innerHTML = (res.steps || []).map(s => `
                    <tr>
                        <td class="mono">${escapeHtml(s.layer)}</td>
                        <td><span class="badge ${s.passed ? 'badge-open' : 'badge-error'}">${s.passed ? '正常' : '异常'}</span></td>
                        <td class="mono">${escapeHtml(s.detail)}</td>
                    </tr>
                `).join('');
            }
        } catch (e) {
            showToast(`诊断出错: ${e.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '一键分层诊断'; }
        }
    },

    // --- A. TCP 端口探测 ---
    usePortPreset(spec) { const input = document.getElementById('port-spec'); if (input) input.value = spec; },

    setPortScanning(running) {
        StateManager.portScanning = Boolean(running);
        const btn = document.getElementById('btn-port-scan');
        if (btn) { btn.textContent = running ? '停止探测' : '开始探测'; btn.className = running ? 'btn btn-danger' : 'btn btn-success'; }
        UIController.syncGlobalStatus();
    },

    togglePortScan() {
        if (!StateManager.portScanning) {
            const target = document.getElementById('port-target').value.trim();
            const ports = document.getElementById('port-spec').value.trim();
            const timeout = parseInt(document.getElementById('port-timeout').value, 10) || 1000;
            if (!target || !ports) { showToast('请填写目标主机与端口列表', 'warning'); return; }
            Prefs.save({ portTarget: target, portSpec: ports });
            this.portResults = []; this.renderPortResults();
            const card = document.getElementById('port-progress'); if (card) card.style.display = 'block';
            const bar = document.getElementById('port-progress-bar'); if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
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
        if (idx >= 0) this.portResults[idx] = item; else this.portResults.push(item);
        this.portResults.sort((a, b) => a.port - b.port);
        if (!this.portRenderScheduled) {
            this.portRenderScheduled = true;
            requestAnimationFrame(() => { this.portRenderScheduled = false; this.renderPortResults(); });
        }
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
        } else {
            this.setPortScanning(false); this.renderPortResults();
            if (status.status === 'completed') {
                if (bar) { bar.style.width = '100%'; bar.className = 'progress-bar-fill done'; }
                if (pct) pct.textContent = '100%';
                if (txt) { txt.textContent = status.message || '探测完成'; txt.style.color = 'var(--success)'; }
                showToast(status.message || '端口探测完成', 'success');
            } else if (status.status === 'stopped') {
                if (txt) { txt.textContent = status.message || '已停止'; txt.style.color = 'var(--warning)'; }
            } else if (status.status === 'error') {
                if (bar) bar.className = 'progress-bar-fill error';
                if (txt) { txt.textContent = status.message || '探测出错'; txt.style.color = 'var(--danger)'; }
                showToast(status.message || '端口探测失败', 'error');
            }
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
            tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${this.portResults.length ? '没有开放的端口' : (StateManager.portScanning ? '正在探测端口...' : '输入目标与端口表达式后点击「开始探测」')}</td></tr>`;
            return;
        }
        const statusMap = { open: ['开放', 'badge-open'], closed: ['关闭 (拒绝)', 'badge-closed'], timeout: ['超时', 'badge-timeout'], filtered: ['不可达 / 过滤', 'badge-timeout'] };
        const frag = document.createDocumentFragment();
        list.forEach(item => {
            const [label, cls] = statusMap[item.status] || [item.status, 'badge-neutral'];
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td class="mono">${item.port}</td>
                <td class="${item.service === 'Unknown' ? 'vendor-muted' : ''}">${escapeHtml(item.service)}</td>
                <td><span class="badge ${cls}">${label}</span></td>
                <td class="mono">${item.latencyMs !== null && item.latencyMs !== undefined ? `${item.latencyMs} ms` : '-'}</td>
            `;
            frag.appendChild(tr);
        });
        tbody.innerHTML = ''; tbody.appendChild(frag);
    },

    exportPortCsv() {
        if (!this.portResults.length) { showToast('暂无端口探测结果可导出', 'warning', 2000); return; }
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
        if (!host) { showToast('请输入域名或 IP 地址', 'warning'); return; }
        Prefs.save({ dnsHost: host });
        if (btn) btn.disabled = true;
        if (meta) meta.textContent = '查询中...';
        if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">正在向 DNS 服务器发起查询...</td></tr>';
        try {
            const res = await window.api.dnsLookup({ host, type, server });
            if (!res || !res.ok) {
                if (meta) meta.textContent = `失败 · ${res?.durationMs ?? 0} ms`;
                if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">查询失败: ${escapeHtml(res?.error || '无记录')}</td></tr>`;
                return;
            }
            if (meta) meta.textContent = `${res.server} · ${res.durationMs} ms · ${res.records.length} 条记录`;
            if (!res.records.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">未找到匹配的 DNS 记录</td></tr>'; return; }
            const frag = document.createDocumentFragment();
            res.records.forEach(rec => {
                const tr = document.createElement('tr');
                const note = rec.ttl !== undefined ? `TTL ${rec.ttl}s` : (rec.extra || '-');
                const isIpv4 = rec.type === 'A';
                tr.innerHTML = `
                    <td><span class="badge badge-type">${escapeHtml(rec.type)}</span></td>
                    <td class="mono break-all">${escapeHtml(rec.value)}</td>
                    <td class="mono">${escapeHtml(note)}</td>
                    <td><div class="row-actions"><button type="button" class="btn-sm" data-act="copy">复制</button>${isIpv4 ? '<button type="button" class="btn-sm" data-act="ping">Ping</button><button type="button" class="btn-sm" data-act="port">测端口</button>' : ''}</div></td>
                `;
                tr.querySelector('[data-act="copy"]').addEventListener('click', () => copyText(rec.value, rec.type));
                if (isIpv4) {
                    tr.querySelector('[data-act="ping"]').addEventListener('click', () => QuickJump.toPing(rec.value));
                    tr.querySelector('[data-act="port"]').addEventListener('click', () => QuickJump.toPortScan(rec.value));
                }
                frag.appendChild(tr);
            });
            tbody.innerHTML = ''; tbody.appendChild(frag);
        } catch (e) {
            if (meta) meta.textContent = '查询异常';
            if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">查询异常: ${escapeHtml(e.message)}</td></tr>`;
        } finally { if (btn) btn.disabled = false; }
    },

    // --- C. 路由追踪 ---
    renderTraceHint(diag) {
        const banner = document.getElementById('trace-hint-banner');
        if (!banner || !diag) return;
        if (!diag.ok && diag.hint) {
            banner.style.display = 'block';
            banner.className = 'env-banner warn';
            banner.textContent = `⚠️ ${diag.hint}`;
        } else {
            banner.style.display = 'none';
        }
    },

    setTraceRunning(running) {
        StateManager.traceRunning = Boolean(running);
        const btn = document.getElementById('btn-trace');
        if (btn) { btn.textContent = running ? '停止追踪' : '开始追踪'; btn.className = running ? 'btn btn-danger' : 'btn btn-success'; }
        UIController.syncGlobalStatus();
    },

    toggleTraceroute() {
        if (!StateManager.traceRunning) {
            const target = document.getElementById('trace-target').value.trim();
            const maxHops = parseInt(document.getElementById('trace-max-hops').value, 10) || 20;
            if (!target) { showToast('请输入路由追踪目标地址', 'warning'); return; }
            Prefs.save({ traceTarget: target });
            this.traceHops = []; this.renderTraceHops();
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
        if (idx >= 0) this.traceHops[idx] = hop; else this.traceHops.push(hop);
        this.traceHops.sort((a, b) => a.hop - b.hop);
        this.renderTraceHops();
    },

    handleTraceStatus(status) {
        if (!status) return;
        const badge = document.getElementById('trace-status-badge');
        if (badge && status.message) badge.textContent = status.message;
        if (status.missingTool) {
            this.renderTraceHint({ ok: false, hint: status.message });
        }
        if (status.status !== 'running') {
            this.setTraceRunning(false);
            if (status.status === 'error') showToast(status.message || '路由追踪失败', 'error', 4500);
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
            const rttText = hop.rtts && hop.rtts.length ? hop.rtts.map(v => `${v.toFixed(1)} ms`).join(' / ') : '* * * (超时)';
            const avgHtml = hop.avgMs !== null
                ? `<div class="trace-bar-wrap"><span class="mono">${hop.avgMs.toFixed(1)} ms</span><div class="trace-bar-track"><div class="trace-bar-fill ${hop.avgMs > 150 ? 'bad' : hop.avgMs > 60 ? 'warn' : ''}" style="width:${Math.min(100, Math.max(4, (hop.avgMs / maxAvg) * 100)).toFixed(0)}%"></div></div></div>`
                : '<span class="badge badge-timeout">超时</span>';
            tr.innerHTML = `<td class="mono">#${hop.hop}</td><td class="mono ${hop.timeout ? 'vendor-muted' : ''}">${escapeHtml(hop.host)}</td><td class="mono ${hop.timeout ? 'vendor-muted' : ''}">${escapeHtml(rttText)}</td><td>${avgHtml}</td>`;
            frag.appendChild(tr);
        });
        tbody.innerHTML = ''; tbody.appendChild(frag);
    },

    // --- D. HTTP / HTTPS 调试与 TLS 证书检测 ---
    async runHttpCheck() {
        const url = (document.getElementById('http-url')?.value || '').trim();
        const method = document.getElementById('http-method')?.value || 'GET';
        const headers = document.getElementById('http-req-headers')?.value || '';
        const body = document.getElementById('http-req-body')?.value || '';
        const followRedirects = Boolean(document.getElementById('http-follow-redirects')?.checked);
        const ignoreCert = Boolean(document.getElementById('http-ignore-cert')?.checked);
        const btn = document.getElementById('btn-http-check');
        const resultArea = document.getElementById('http-result-area');
        const emptyHint = document.getElementById('http-empty-hint');

        if (!url) { showToast('请输入目标 URL', 'warning'); return; }
        Prefs.save({ httpUrl: url });
        if (btn) { btn.disabled = true; btn.textContent = '请求中...'; }
        try {
            const res = await window.api.httpCheck({ url, method, headers, body, followRedirects, ignoreCert });
            if (!res || !res.ok) {
                if (resultArea) resultArea.style.display = 'none';
                if (emptyHint) {
                    emptyHint.style.display = 'block';
                    emptyHint.innerHTML = `<span style="color:var(--danger)">请求失败: ${escapeHtml(res?.error || '未知错误')}</span>`;
                }
                showToast(res?.error || 'HTTP 请求失败', 'error', 3600);
                return;
            }
            this.renderHttpResult(res);
        } catch (e) {
            if (resultArea) resultArea.style.display = 'none';
            if (emptyHint) { emptyHint.style.display = 'block'; emptyHint.innerHTML = `<span style="color:var(--danger)">检测异常: ${escapeHtml(e.message)}</span>`; }
            showToast(`检测异常: ${e.message}`, 'error', 3600);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '发送请求'; }
        }
    },

    renderHttpResult(res) {
        const resultArea = document.getElementById('http-result-area');
        const emptyHint = document.getElementById('http-empty-hint');
        if (emptyHint) emptyHint.style.display = 'none';
        if (resultArea) resultArea.style.display = 'block';

        const t = res.timings || {};
        const statusEl = document.getElementById('http-res-status');
        if (statusEl) {
            statusEl.textContent = `${res.statusCode} ${res.statusMessage || ''}`.trim();
            statusEl.className = `kpi-value ${res.statusCode >= 200 && res.statusCode < 300 ? 'good' : res.statusCode < 500 ? 'warn' : 'bad'}`;
        }
        const totalMs = Number(t.totalMs) || 0;
        const totalEl = document.getElementById('http-res-total');
        if (totalEl) {
            totalEl.textContent = `${totalMs.toFixed(1)} ms`;
            totalEl.className = `kpi-value ${totalMs < 300 ? 'good' : totalMs < 1200 ? 'warn' : 'bad'}`;
        }
        document.getElementById('http-res-ttfb').textContent = `${(Number(t.ttfbMs) || 0).toFixed(1)} ms`;
        document.getElementById('http-res-size').textContent = formatBytes(res.bodyBytes || 0);
        document.getElementById('http-res-ip').textContent = `${res.remoteAddress || '-'} · HTTP/${res.httpVersion || '?'}`;
        const finalUrlEl = document.getElementById('http-res-final-url');
        if (finalUrlEl) { finalUrlEl.textContent = `${res.method || 'GET'} ${res.url || ''}`; finalUrlEl.title = res.url || ''; }

        const phases = [{ label: 'DNS', cls: 'wf-dns', ms: Number(t.dnsMs) || 0 }, { label: 'TCP', cls: 'wf-tcp', ms: Number(t.tcpMs) || 0 }];
        if (res.tls) phases.push({ label: 'TLS', cls: 'wf-tls', ms: Number(t.tlsMs) || 0 });
        phases.push({ label: 'TTFB', cls: 'wf-ttfb', ms: Number(t.ttfbMs) || 0 }, { label: '下载', cls: 'wf-dl', ms: Number(t.downloadMs) || 0 });
        const phaseSum = Math.max(0.1, phases.reduce((acc, p) => acc + p.ms, 0));
        document.getElementById('http-waterfall-bar').innerHTML = phases.filter(p => p.ms > 0)
            .map(p => `<div class="wf-seg ${p.cls}" style="width:${((p.ms / phaseSum) * 100).toFixed(2)}%" title="${p.label}: ${p.ms.toFixed(1)} ms"></div>`).join('');
        document.getElementById('http-waterfall-legend').innerHTML = phases
            .map(p => `<span class="wf-item"><span class="wf-dot ${p.cls}"></span>${p.label} ${p.ms.toFixed(1)} ms</span>`).join('');

        const tlsBadge = document.getElementById('http-tls-badge');
        const tlsBody = document.getElementById('http-tls-body');
        if (!res.tls) {
            tlsBadge.className = 'badge badge-neutral'; tlsBadge.textContent = 'HTTP 明文';
            tlsBody.innerHTML = '<div class="spec-row"><span class="spec-label">传输加密</span><span class="spec-value vendor-muted">未启用 TLS (明文 HTTP)</span></div>';
        } else {
            const cert = res.tls.cert;
            if (!cert) {
                tlsBadge.className = 'badge badge-timeout'; tlsBadge.textContent = res.tls.protocol || 'TLS';
                tlsBody.innerHTML = '<div class="spec-row"><span class="spec-label">证书</span><span class="spec-value">未能读取对端证书</span></div>';
            } else {
                const days = cert.daysRemaining;
                if (!cert.authorized) { tlsBadge.className = 'badge badge-timeout'; tlsBadge.textContent = '未受信任 / 自签名'; }
                else if (days !== null && days <= 0) { tlsBadge.className = 'badge badge-error'; tlsBadge.textContent = '证书已过期'; }
                else if (days !== null && days <= 30) { tlsBadge.className = 'badge badge-timeout'; tlsBadge.textContent = `即将到期 · 剩 ${days} 天`; }
                else { tlsBadge.className = 'badge badge-open'; tlsBadge.textContent = days !== null ? `有效 · 剩 ${days} 天` : '有效'; }
                const rows = [
                    ['协议 / 套件', `${res.tls.protocol || '-'} · ${res.tls.cipher || '-'}`],
                    ['证书主体 (CN)', cert.subject || '-'],
                    ['签发机构', cert.issuer || '-'],
                    ['生效时间', cert.validFrom || '-'],
                    ['到期时间', cert.validTo ? `${cert.validTo}${days !== null ? ` (${days} 天)` : ''}` : '-'],
                    ['校验状态', cert.authorized ? '受信任证书链' : `未通过 (${cert.authError || '已忽略'})`]
                ];
                if (cert.altNames) rows.push(['备用域名 (SAN)', cert.altNames]);
                tlsBody.innerHTML = rows.map(([k, v]) => `<div class="spec-row"><span class="spec-label">${escapeHtml(k)}</span><span class="spec-value" title="${escapeHtml(v)}">${escapeHtml(v)}</span></div>`).join('');
            }
        }

        const redirBadge = document.getElementById('http-redir-badge');
        const headersBody = document.getElementById('http-headers-body');
        const redirects = Array.isArray(res.redirects) ? res.redirects : [];
        redirBadge.className = redirects.length ? 'badge badge-type' : 'badge badge-neutral';
        redirBadge.textContent = redirects.length ? `${redirects.length} 次重定向` : '直连';
        const rows = [];
        redirects.forEach((r, idx) => rows.push([`重定向 #${idx + 1} (${r.statusCode})`, r.to]));
        Object.entries(res.headers || {}).forEach(([k, v]) => rows.push([k, v]));
        headersBody.innerHTML = rows.length
            ? rows.map(([k, v]) => `<div class="spec-row"><span class="spec-label">${escapeHtml(k)}</span><span class="spec-value" title="${escapeHtml(v)}">${escapeHtml(v)}</span></div>`).join('')
            : '<div class="spec-row"><span class="spec-label">响应头</span><span class="spec-value vendor-muted">无响应头</span></div>';

        const bodyEl = document.getElementById('http-res-body');
        this.lastHttpRawBody = res.bodyPreview || '';
        this.lastHttpTruncated = Boolean(res.bodyTruncated);
        this.httpPrettyMode = true;
        if (bodyEl) {
            this.renderHttpBodyText();
        }
    },

    renderHttpBodyText() {
        const bodyEl = document.getElementById('http-res-body');
        const fmtBtn = document.getElementById('btn-http-pretty');
        if (!bodyEl) return;
        const raw = this.lastHttpRawBody || '';
        if (!raw) {
            bodyEl.textContent = '(空响应体)';
            if (fmtBtn) fmtBtn.style.display = 'none';
            return;
        }
        let formatted = raw;
        let isJson = false;
        const trimmed = raw.trim();
        if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !this.lastHttpTruncated) {
            try {
                const parsed = JSON.parse(trimmed);
                isJson = true;
                formatted = this.httpPrettyMode ? JSON.stringify(parsed, null, 2) : raw;
            } catch (e) {}
        }
        if (fmtBtn) {
            fmtBtn.style.display = isJson ? 'inline-flex' : 'none';
            fmtBtn.textContent = this.httpPrettyMode ? '原始文本' : '格式化 JSON';
        }
        bodyEl.textContent = this.lastHttpTruncated
            ? `${formatted}\n\n... (已截断，仅展示前 64 KB)`
            : formatted;
    },

    toggleHttpBodyFormat() {
        this.httpPrettyMode = !this.httpPrettyMode;
        this.renderHttpBodyText();
    },

    // --- E. 子网计算器 & Wake-on-LAN ---
    subnetSeq: 0,
    subnetDebounceTimer: null,

    useSubnetPreset(cidr) {
        const input = document.getElementById('subnet-input');
        const mask = document.getElementById('subnet-mask');
        if (input) input.value = cidr;
        if (mask) mask.value = '';
        this.calcSubnetImmediate();
    },

    calcSubnet() {
        clearTimeout(this.subnetDebounceTimer);
        this.subnetDebounceTimer = setTimeout(() => this.calcSubnetImmediate(), 140);
    },

    async calcSubnetImmediate() {
        const seq = ++this.subnetSeq;
        const input = (document.getElementById('subnet-input')?.value || '').trim();
        const mask = (document.getElementById('subnet-mask')?.value || '').trim();
        const grid = document.getElementById('subnet-result-grid');
        const splitWrap = document.getElementById('subnet-split-wrap');
        const splitBody = document.getElementById('subnet-split-list');
        if (!grid || !window.api?.calcSubnet) return;
        if (!input) { this.lastSubnet = null; grid.innerHTML = ''; if (splitWrap) splitWrap.style.display = 'none'; return; }
        try {
            const res = await window.api.calcSubnet({ input, mask });
            if (seq !== this.subnetSeq) return;
            if (!res || !res.ok || !res.data) {
                this.lastSubnet = null;
                grid.innerHTML = `<div class="error" style="grid-column:1/-1">${escapeHtml(res?.error || '无效的 IP 或子网掩码')}</div>`;
                if (splitWrap) splitWrap.style.display = 'none';
                return;
            }
            const d = res.data;
            this.lastSubnet = d;
            const cells = [
                { label: '标准 CIDR', value: d.cidr, accent: true },
                { label: '网络地址', value: d.network },
                { label: '广播地址', value: d.broadcast },
                { label: '子网掩码', value: d.netmask },
                { label: '反掩码 (Wildcard)', value: d.wildcard },
                { label: '可用主机范围', value: `${d.firstHost} – ${d.lastHost}` },
                { label: '可用主机 / 总数', value: `${d.usableHosts.toLocaleString()} / ${d.totalAddresses.toLocaleString()}` },
                { label: '地址分类', value: `${d.ipClass} 类` },
                { label: '作用域', value: d.scope },
                { label: '二进制掩码', value: d.binaryMask, wide: true }
            ];
            grid.innerHTML = cells.map(c => `
                <div class="spec-row${c.wide ? ' spec-row-wide' : ''}" data-copy="${escapeHtml(c.value)}" title="点击复制: ${escapeHtml(c.value)}" style="cursor:pointer">
                    <span class="spec-label">${escapeHtml(c.label)}</span>
                    <span class="spec-value${c.accent ? ' accent' : ''}">${escapeHtml(c.value)}</span>
                </div>
            `).join('');
            grid.querySelectorAll('[data-copy]').forEach(el => {
                el.addEventListener('click', () => copyText(el.dataset.copy, el.querySelector('.spec-label')?.textContent || ''));
            });
            if (splitWrap && splitBody) {
                if (Array.isArray(d.subnets) && d.subnets.length) {
                    splitWrap.style.display = 'block';
                    const frag = document.createDocumentFragment();
                    d.subnets.forEach(s => {
                        const tr = document.createElement('tr');
                        tr.style.cursor = 'pointer'; tr.title = '点击代入该子网继续细分';
                        tr.innerHTML = `<td class="mono">${escapeHtml(s.cidr)}</td><td class="mono">${escapeHtml(s.range)}</td><td class="mono">${s.usable.toLocaleString()}</td>`;
                        tr.addEventListener('click', () => this.useSubnetPreset(s.cidr));
                        frag.appendChild(tr);
                    });
                    splitBody.innerHTML = ''; splitBody.appendChild(frag);
                } else {
                    splitWrap.style.display = 'none';
                }
            }
        } catch (e) {
            if (seq !== this.subnetSeq) return;
            this.lastSubnet = null;
            grid.innerHTML = `<div class="error" style="grid-column:1/-1">计算失败: ${escapeHtml(e.message)}</div>`;
            if (splitWrap) splitWrap.style.display = 'none';
        }
    },

    sendSubnetToScan() {
        if (!this.lastSubnet) { showToast('请先输入有效的 IPv4 / CIDR 子网', 'warning'); return; }
        QuickJump.toScanSubnet(this.lastSubnet.firstHost, this.lastSubnet.netmask, this.lastSubnet.cidr);
    },

    async sendWol() {
        const mac = (document.getElementById('wol-mac')?.value || '').trim();
        const broadcast = (document.getElementById('wol-broadcast')?.value || '').trim() || '255.255.255.255';
        const port = parseInt(document.getElementById('wol-port')?.value, 10) || 9;
        if (!mac) { showToast('请输入目标设备 MAC 地址', 'warning'); return; }
        Prefs.save({ wolMac: mac });
        try {
            const res = await window.api.sendWol({ mac, broadcast, port });
            showToast(res && res.ok ? (res.message || `已发送唤醒包到 ${mac}`) : (res?.error || '发送唤醒包失败'), res && res.ok ? 'success' : 'error', 3200);
        } catch (e) { showToast(`发送唤醒包异常: ${e.message}`, 'error', 3500); }
    },

    async wakeMac(mac) {
        if (!mac || mac === 'Unknown') { showToast('该设备缺少有效 MAC 地址，无法唤醒', 'warning'); return; }
        const macInput = document.getElementById('wol-mac');
        if (macInput) macInput.value = mac;
        Prefs.save({ wolMac: mac });
        const broadcast = (document.getElementById('wol-broadcast')?.value || '').trim() || '255.255.255.255';
        const port = parseInt(document.getElementById('wol-port')?.value, 10) || 9;
        try {
            const res = await window.api.sendWol({ mac, broadcast, port });
            showToast(res && res.ok ? (res.message || `已向 ${mac} 发送唤醒包`) : (res?.error || '发送失败'), res && res.ok ? 'success' : 'error', 3000);
        } catch (e) { showToast(`发送唤醒包异常: ${e.message}`, 'error', 3500); }
    }
};

// ==================== 11. 全局暴露与初始化 ====================
window.NTT = {
    debounce, showToast, escapeHtml, formatBytes, copyText, csvCell, downloadFile, timestampSlug,
    Prefs, StateManager, ThemeController, UIController, QuickJump, NetworkInfoModule, NetworkScanModule
};

window.ThemeController = ThemeController;
window.UIController = UIController;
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
    const saved = Prefs.load();
    ThemeController.apply(saved.theme || 'dark', false);
    const setVal = (id, val) => { const el = document.getElementById(id); if (el && val) el.value = val; };
    setVal('ping-target', saved.pingTarget);
    setVal('ping-multi-targets', saved.multiPingTargets);
    setVal('tp-client-ip', saved.tpClientIp);
    setVal('tp-ladder-ip', saved.tpClientIp);
    setVal('tp-compare-ip', saved.tpClientIp);
    if (saved.tpPort) {
        ['tp-server-port', 'tp-client-port', 'tp-ladder-port', 'tp-compare-port'].forEach(id => setVal(id, saved.tpPort));
    }
    setVal('transfer-target-ip', saved.transferIp);
    setVal('transfer-target-port', saved.transferPort);
    setVal('transfer-recv-port', saved.transferRecvPort);
    setVal('transfer-save-path', saved.transferSavePath);
    setVal('port-target', saved.portTarget);
    setVal('port-spec', saved.portSpec);
    setVal('dns-host', saved.dnsHost);
    setVal('trace-target', saved.traceTarget);
    setVal('http-url', saved.httpUrl);
    setVal('wol-mac', saved.wolMac);

    if (window.api?.getVersion) {
        window.api.getVersion().then(ver => {
            const el = document.getElementById('app-version');
            if (el && ver) el.textContent = `v${ver}`;
        }).catch(() => {});
    }

    UIController.showTab('info');
    ThroughputModule.syncUdpField();
    FileTransferModule.toggleRecvUdtConfig();
    FileTransferModule.initDropZone();
    FileTransferModule.loadHistory();
    NetworkInfoModule.refreshAll();
    PingModule.initChart();
    ThroughputModule.initChart();

    document.getElementById('ping-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.isPinging) PingModule.toggle(); });
    document.getElementById('ping-multi-targets')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.isMultiPinging) PingModule.toggleMulti(); });
    document.getElementById('dns-host')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runDnsLookup(); });
    document.getElementById('port-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.portScanning) DiagnosticsModule.togglePortScan(); });
    document.getElementById('trace-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.traceRunning) DiagnosticsModule.toggleTraceroute(); });
    document.getElementById('layered-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runLayered(); });
    document.getElementById('http-url')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runHttpCheck(); });
    document.getElementById('wol-mac')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.sendWol(); });

    const tabOrder = ['info', 'scan', 'ping', 'throughput', 'transfer', 'socket', 'diagnostics', 'automation'];
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
            if (e.key.toLowerCase() === 'k') {
                e.preventDefault();
                window.CommandPaletteModule?.toggle();
                return;
            }
            const idx = Number(e.key) - 1;
            if (idx >= 0 && idx < tabOrder.length) {
                e.preventDefault();
                UIController.showTab(tabOrder[idx]);
            }
        }
    });

    window.api.onNicTrafficUpdate?.((snap) => NetworkInfoModule.handleNicTraffic(snap));
    window.api.onPingReply((data) => PingModule.handleReply(data));
    window.api.onPingSample?.((s) => PingModule.handleSample(s));
    window.api.onPingStatus?.((s) => PingModule.handleStatus(s));
    window.api.onMultiPingReply?.((r) => PingModule.handleMultiReply(r));
    window.api.onMultiPingStatus?.((s) => PingModule.handleMultiStatus(s));
    window.api.onScanStatus((data) => NetworkScanModule.handleStatus(data));
    window.api.onScanDeviceFound((device) => NetworkScanModule.addDevice(device));
    window.api.onTpData((speed) => ThroughputModule.handleData(speed));
    window.api.onTpLog((msg) => UIController.log('tp-log', msg));
    window.api.onTpMetrics?.((m) => ThroughputModule.handleMetrics(m));
    window.api.onTpBatchResult?.((b) => ThroughputModule.handleBatchResult(b));
    window.api.onTpServerStatus?.((s) => ThroughputModule.setServerRunning(s?.running));
    window.api.onTpClientStatus?.((s) => ThroughputModule.setClientRunning(s?.running));
    window.api.onTransferLog((msg) => UIController.log('transfer-log-output', msg));
    window.api.onTransferServerStatus?.((s) => FileTransferModule.setServerRunning(s?.running));
    window.api.onTransferHistoryUpdated?.((e) => FileTransferModule.handleHistoryUpdated(e));
    window.api.onFileReceiveConfirmRequest?.((r) => FileTransferModule.handleConfirmRequest(r));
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
    window.api.onFileSendError((data) => FileTransferModule.handleError(data, 'send'));
    window.api.onFileTransferError((data) => FileTransferModule.handleError(data, 'receive'));

    window.api.onFileSendStart?.((data) => FileTransferModule.resetTaskCard('send', `正在发送: ${data.fileName || ''}`));
    window.api.onFileTransferStart?.((data) => FileTransferModule.resetTaskCard('receive', `正在接收: ${data.fileName || ''}`));

    window.addEventListener('beforeunload', () => { window.api?.removeAllListeners?.(); });
});