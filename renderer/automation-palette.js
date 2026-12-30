(() => {
    'use strict';
    /* 自动化测试方案引擎、测试历史报告库与 Ctrl+K 全局命令面板 */
    const getCore = () => window.NTT;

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
                this.activeRunId = null;
                this.renderResults();
                const card = document.getElementById('auto-progress');
                if (card) card.style.display = 'block';
                const bar = document.getElementById('auto-progress-bar');
                if (bar) { bar.style.width = '0%'; bar.className = 'progress-bar-fill'; }
                const badge = document.getElementById('auto-verdict-badge');
                if (badge) { badge.className = 'badge badge-neutral'; badge.textContent = '执行中'; }
                this.setRunning(true);
                const suitePayload = {
                    name: (document.getElementById('auto-suite-name')?.value || '').trim() || '自动化验收方案',
                    repeat: parseInt(document.getElementById('auto-suite-repeat')?.value, 10) || 1,
                    steps: this.currentSuite.steps
                };
                const res = await window.api.runAutomationSuite(suitePayload);
                if (!res || (!res.ok && !res.cancelled)) {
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
            if (stepRes.runId !== undefined && this.activeRunId !== null && this.activeRunId !== undefined && stepRes.runId !== this.activeRunId) return;
            this.latestResults.push(stepRes);
            this.renderResults();
        },

        handleStatus(status) {
            const { showToast } = getCore();
            if (!status) return;
            if (status.runId !== undefined) {
                if (status.running) this.activeRunId = status.runId;
                else if (this.activeRunId !== null && this.activeRunId !== undefined && status.runId < this.activeRunId) return;
            }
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
                    const isCancelled = status.status === 'cancelled' || status.report.cancelled || status.report.verdict === 'CANCELLED';
                    if (badge) {
                        badge.className = isCancelled
                            ? 'badge badge-timeout'
                            : (status.report.passed ? 'badge badge-open' : 'badge badge-error');
                        badge.textContent = isCancelled ? '已取消' : (status.report.passed ? '验收通过' : '存在未通过');
                    }
                    if (bar) {
                        bar.className = isCancelled
                            ? 'progress-bar-fill'
                            : (status.report.passed ? 'progress-bar-fill done' : 'progress-bar-fill error');
                    }
                    TestHistoryModule.load();
                    showToast(
                        status.message || (isCancelled ? '自动化测试已取消' : '自动化测试完成'),
                        isCancelled ? 'warning' : (status.report.passed ? 'success' : 'warning'),
                        3200
                    );
                } else if (status.status === 'cancelled' || status.status === 'stopped') {
                    if (badge) {
                        badge.className = 'badge badge-timeout';
                        badge.textContent = '已取消';
                    }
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
            tbody.innerHTML = this.latestResults.map(r => {
                const isCancelled = Boolean(r.cancelled || r.status === 'cancelled' || r.verdict === 'CANCELLED');
                const isUnknown = Boolean(r.status === 'unknown' || r.verdict === 'UNKNOWN');
                const badgeCls = (isCancelled || isUnknown) ? 'badge-timeout' : (r.passed ? 'badge-open' : 'badge-error');
                const badgeTxt = isCancelled ? 'CANCELLED' : (isUnknown ? 'UNKNOWN' : (r.passed ? 'PASS' : 'FAIL'));
                return `
                <tr>
                    <td>${escapeHtml(r.name)}${r.round > 1 ? ` <span class="vendor-muted">#${r.round}</span>` : ''}</td>
                    <td class="mono">${escapeHtml(r.target)}</td>
                    <td class="mono">${escapeHtml(r.summary)}</td>
                    <td><span class="badge ${badgeCls}">${badgeTxt}</span></td>
                </tr>`;
            }).join('');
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
                const isCancelled = Boolean(r.cancelled || r.verdict === 'CANCELLED' || r.status === 'cancelled');
                const badgeCls = isCancelled ? 'badge-timeout' : (r.passed ? 'badge-open' : 'badge-error');
                const badgeTxt = isCancelled ? 'CANCELLED' : (r.passed ? 'PASS' : 'FAIL');
                tr.innerHTML = `
                    <td><input type="checkbox" class="history-cmp-chk" value="${escapeHtml(r.id)}"></td>
                    <td><span class="badge badge-type">${escapeHtml(r.category)}</span></td>
                    <td><strong>${escapeHtml(r.title)}</strong><div class="sub-hostname">${escapeHtml(r.summary || '')}</div></td>
                    <td><span class="badge ${badgeCls}">${badgeTxt}</span></td>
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
            const rows = [['Timestamp', 'Category', 'Title', 'Result', 'Summary', 'Metrics']];
            this.records.forEach(r => {
                const verdict = (r.cancelled || r.verdict === 'CANCELLED') ? 'CANCELLED' : (r.passed ? 'PASS' : 'FAIL');
                rows.push([r.timestamp, r.category, r.title, verdict, r.summary || '', JSON.stringify(r.metrics || {})]);
            });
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

            (window.DeviceLibraryModule?.devices || []).slice(0, 12).forEach(d => {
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


    window.AutomationModule = AutomationModule;
    window.TestHistoryModule = TestHistoryModule;
    window.CommandPaletteModule = CommandPaletteModule;
})();
