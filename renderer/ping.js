(() => {
    'use strict';
    /* 单目标 Ping 曲线（含 P95 延迟）与多主机并行对比 */
    const { CONFIG, StateManager, calcPercentile, showToast, escapeHtml, csvCell, downloadFile, timestampSlug, Prefs, UIController } = window.NTT;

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
        if (status.runId !== undefined) {
            if (status.running) this.activeRunId = status.runId;
            else if (this.activeRunId !== null && this.activeRunId !== undefined && status.runId < this.activeRunId) return;
        }
        this.setRunning(status.running);
        if (!status.running && status.reason === 'completed') {
            showToast('Ping 已完成指定次数测试', 'success');
        } else if (!status.running && (status.reason === 'error' || status.status === 'failed')) {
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
        if (sample.runId !== undefined && this.activeRunId !== null && this.activeRunId !== undefined && sample.runId !== this.activeRunId) return;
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
            this.activeMultiRunId = null;
            this.setMultiRunning(true);
            window.api.startMultiPing({ targets: raw, interval });
        } else {
            window.api.stopMultiPing();
            this.setMultiRunning(false);
        }
    },

    handleMultiStatus(status) {
        if (!status) return;
        if (status.runId !== undefined) {
            if (status.running) this.activeMultiRunId = status.runId;
            else if (this.activeMultiRunId !== null && this.activeMultiRunId !== undefined && status.runId < this.activeMultiRunId) return;
        }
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
        if (res.runId !== undefined && this.activeMultiRunId !== null && this.activeMultiRunId !== undefined && res.runId !== this.activeMultiRunId) return;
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


    window.PingModule = PingModule;
    window.NTT.PingModule = PingModule;
    window.togglePing = () => PingModule.toggle();
})();
