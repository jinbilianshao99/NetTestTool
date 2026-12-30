(() => {
    'use strict';
    /* 吞吐量测试（iPerf2 多流、双向分口径、速率阶梯与 TCP/UDP 对比） */
    const { CONFIG, StateManager, showToast, escapeHtml, copyText, Prefs, UIController } = window.NTT;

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
        const ifaces = window.NetworkInfoModule?.lastInterfaces || [];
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

    activeClientRunId: null,
    activeServerRunId: null,

    resetMetrics() {
        this.stats = {
            count: 0, sum: 0, peak: 0, jitterMs: null, lossPct: null,
            txAvgMbps: null, rxAvgMbps: null, finalMbps: null, metricSource: 'intervals'
        };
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

    handleServerStatus(s) {
        if (!s) return;
        if (s.runId !== undefined) {
            if (s.running) this.activeServerRunId = s.runId;
            else if (this.activeServerRunId !== null && s.runId < this.activeServerRunId) return;
        }
        this.setServerRunning(s.running);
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

    handleClientStatus(s) {
        if (!s) return;
        if (s.runId !== undefined) {
            if (s.running) this.activeClientRunId = s.runId;
            else if (this.activeClientRunId !== null && s.runId < this.activeClientRunId) return;
        }
        this.setClientRunning(s.running);
        if (!s.running && s.summary) {
            const sum = s.summary;
            if (sum.txAvgMbps !== null && sum.txAvgMbps !== undefined) this.stats.txAvgMbps = sum.txAvgMbps;
            if (sum.rxAvgMbps !== null && sum.rxAvgMbps !== undefined) this.stats.rxAvgMbps = sum.rxAvgMbps;
            if (sum.avgMbps > 0) {
                this.stats.finalMbps = sum.avgMbps;
                this.stats.metricSource = sum.metricSource || 'summary';
                this.renderAvgLabel();
            }
            if (sum.peakMbps > 0) {
                this.stats.peak = Math.max(this.stats.peak, sum.peakMbps);
                const peakEl = document.getElementById('tp-peak');
                if (peakEl) peakEl.textContent = `峰值: ${this.stats.peak.toFixed(2)} Mbps`;
            }
        }
        if (!s.running && s.status === 'failed') {
            const errMsg = s.error || (s.summary && s.summary.error);
            if (errMsg) showToast(errMsg, 'error', 4500);
        }
    },

    renderAvgLabel() {
        const avgEl = document.getElementById('tp-avg');
        if (!avgEl) return;
        if (this.stats.txAvgMbps !== null && this.stats.rxAvgMbps !== null) {
            avgEl.textContent = `TX ${Number(this.stats.txAvgMbps).toFixed(2)} / RX ${Number(this.stats.rxAvgMbps).toFixed(2)} Mbps`;
            return;
        }
        if (this.stats.finalMbps !== null) {
            const tag = this.stats.metricSource === 'summary' ? '汇总' : '平均';
            avgEl.textContent = `${tag}: ${Number(this.stats.finalMbps).toFixed(2)} Mbps`;
            return;
        }
        const avg = this.stats.count > 0 ? (this.stats.sum / this.stats.count) : 0;
        avgEl.textContent = `平均: ${avg.toFixed(2)} Mbps`;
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
            this.activeClientRunId = null;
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
            this.activeClientRunId = null;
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
            this.activeClientRunId = null;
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

    handleData(payload) {
        const isObj = payload && typeof payload === 'object';
        if (isObj && payload.runId !== undefined && this.activeClientRunId !== null && payload.runId !== this.activeClientRunId && payload.runId !== this.activeServerRunId) {
            return;
        }
        const speed = parseFloat(isObj ? payload.speed : payload);
        const dirTag = isObj && payload.direction && payload.direction !== 'unknown'
            ? (payload.direction === 'rx' ? ' (RX)' : payload.direction === 'sum' ? ' (SUM)' : '')
            : '';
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
        document.getElementById('tp-current').textContent = `当前${dirTag}: ${speed.toFixed(2)} Mbps`;
        this.renderAvgLabel();
        document.getElementById('tp-peak').textContent = `峰值: ${this.stats.peak.toFixed(2)} Mbps`;
    },

    handleMetrics(m) {
        if (!m) return;
        if (m.runId !== undefined && this.activeClientRunId !== null && m.runId !== this.activeClientRunId && m.runId !== this.activeServerRunId) {
            return;
        }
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
        if (m.txAvgMbps !== null && m.txAvgMbps !== undefined) this.stats.txAvgMbps = m.txAvgMbps;
        if (m.rxAvgMbps !== null && m.rxAvgMbps !== undefined) this.stats.rxAvgMbps = m.rxAvgMbps;
        if (m.txFinalMbps !== null && m.txFinalMbps !== undefined) this.stats.txAvgMbps = m.txFinalMbps;
        if (m.rxFinalMbps !== null && m.rxFinalMbps !== undefined) this.stats.rxAvgMbps = m.rxFinalMbps;
        if (m.isFinal && m.finalMbps !== null && m.finalMbps !== undefined && (m.direction === 'sum' || m.direction === 'tx' || this.stats.finalMbps === null)) {
            this.stats.finalMbps = m.finalMbps;
            this.stats.metricSource = 'summary';
        }
        this.renderAvgLabel();
    },

    handleBatchResult(payload) {
        if (payload && payload.runId !== undefined && this.activeClientRunId !== null && payload.runId !== this.activeClientRunId) return;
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
        const hasVal = this.stats.count > 0 || this.stats.finalMbps !== null;
        if (!hasVal) { showToast('暂无测速数据可保存', 'warning'); return; }
        const avg = (this.stats.finalMbps !== null ? this.stats.finalMbps : (this.stats.sum / this.stats.count)).toFixed(2);
        const peak = Math.max(this.stats.peak, Number(avg)).toFixed(2);
        const target = document.getElementById('tp-client-ip')?.value.trim() || '本机服务';
        const metrics = {
            平均速率: `${avg} Mbps`,
            峰值速率: `${peak} Mbps`,
            UDP抖动: this.stats.jitterMs !== null ? `${this.stats.jitterMs} ms` : '-',
            UDP丢包: this.stats.lossPct !== null ? `${this.stats.lossPct}%` : '-'
        };
        if (this.stats.txAvgMbps !== null) metrics['发送速率(TX)'] = `${Number(this.stats.txAvgMbps).toFixed(2)} Mbps`;
        if (this.stats.rxAvgMbps !== null) metrics['接收速率(RX)'] = `${Number(this.stats.rxAvgMbps).toFixed(2)} Mbps`;
        await window.api.saveTestHistory({
            category: '吞吐量测试',
            title: `iPerf2 吞吐量 (${target})`,
            passed: Number(avg) > 0,
            summary: `平均 ${avg} Mbps · 峰值 ${peak} Mbps${this.stats.lossPct !== null ? ` · 丢包 ${this.stats.lossPct}%` : ''}`,
            params: { 目标: target, 模式: StateManager.tpMode },
            metrics
        });
        window.TestHistoryModule?.load();
        showToast('测速结果已保存到测试历史报告库', 'success');
    }
};


    window.ThroughputModule = ThroughputModule;
    window.NTT.ThroughputModule = ThroughputModule;
    window.switchTpMode = (m) => ThroughputModule.switchMode(m);
    window.toggleTpServer = () => ThroughputModule.toggleServer();
    window.toggleTpClient = () => ThroughputModule.toggleClient();
})();
