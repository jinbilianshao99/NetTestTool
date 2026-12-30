(() => {
    'use strict';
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
    layeredRunning: false,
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
            window.NetworkInfoModule?.paintAllNicTraffic();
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
        const diagActive = StateManager.layeredRunning || StateManager.portScanning || StateManager.traceRunning;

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
        StateManager.layeredRunning = false;
        window.PingModule?.setRunning(false);
        window.PingModule?.setMultiRunning(false);
        window.StabilityMonitorModule?.setRunning?.(false);
        window.ThroughputModule?.setServerRunning(false);
        window.ThroughputModule?.setClientRunning(false);
        window.FileTransferModule?.setServerRunning(false);
        window.FileTransferModule?.setSendingState(false);
        window.SocketDebugModule?.setRunning?.(false, '未连接');
        window.DiagnosticsModule?.setPortScanning(false);
        window.DiagnosticsModule?.setTraceRunning(false);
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
        window.PingModule?.switchMode('single');
        UIController.showTab('ping');
        showToast(`已填入 Ping 目标: ${ip}`, 'info', 1800);
    },
    toThroughput(ip) {
        ['tp-client-ip', 'tp-ladder-ip', 'tp-compare-ip'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = ip;
        });
        window.ThroughputModule?.switchMode('client');
        UIController.showTab('throughput');
        showToast(`已填入测速目标: ${ip}`, 'info', 1800);
    },
    toTransfer(ip) {
        const input = document.getElementById('transfer-target-ip');
        if (input) input.value = ip;
        window.FileTransferModule?.switchMode('send');
        UIController.showTab('transfer');
        showToast(`已填入文件传输目标: ${ip}`, 'info', 1800);
    },
    toScan(ip) {
        const select = document.getElementById('scan-interface');
        if (select) select.value = ip;
        window.NetworkScanModule?.switchSubTab('discover');
        window.NetworkScanModule?.updateRangePreview();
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
        window.NetworkScanModule?.switchSubTab('discover');
        window.NetworkScanModule?.updateRangePreview();
        UIController.showTab('scan');
        showToast(`已导入子网 ${cidr || ip} 到网段扫描`, 'info', 2200);
    },
    toPortScan(ip) {
        const input = document.getElementById('port-target');
        if (input) input.value = ip;
        window.DiagnosticsModule?.switchSubTab('port');
        UIController.showTab('diagnostics');
        showToast(`已填入端口探测目标: ${ip}`, 'info', 1800);
    }
};


    window.NTT = {
        CONFIG, StateManager,
        debounce, calcPercentile, showToast, escapeHtml, formatBytes, formatRateBps,
        ipToInt, csvCell, downloadFile, timestampSlug, copyText,
        Prefs, ThemeController, UIController, QuickJump
    };
    window.ThemeController = ThemeController;
    window.UIController = UIController;
    window.showTab = (id) => UIController.showTab(id);
    window.copyIp = (ip) => copyText(ip, 'IP');
})();
