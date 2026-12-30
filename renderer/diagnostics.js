(() => {
    'use strict';
    /* 综合网络诊断（分层排障、端口探测、DNS、路由追踪、HTTP/TLS 调试、子网与 WoL） */
    const { StateManager, showToast, escapeHtml, formatBytes, csvCell, downloadFile, timestampSlug, copyText, Prefs, UIController, QuickJump } = window.NTT;

// ==================== 10. 网络诊断、HTTP 调试与子网/WoL ====================
const DiagnosticsModule = {
    portResults: [],
    portRenderScheduled: false,
    activePortRunId: null,
    traceHops: [],
    activeTraceRunId: null,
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
        StateManager.layeredRunning = true;
        UIController.syncGlobalStatus();
        if (btn) { btn.disabled = true; btn.textContent = '诊断中...'; }
        if (tbody) tbody.innerHTML = '<tr><td colspan="3" class="empty-cell">正在逐层检查本机网卡 → 网关 → DNS → 目标连通性...</td></tr>';
        try {
            const res = await window.api.runLayeredDiagnosis({ target, port });
            const isCancelled = Boolean(res && (res.cancelled || res.status === 'cancelled' || res.verdict === 'CANCELLED'));
            if (isCancelled) {
                if (verdictEl) {
                    verdictEl.style.display = 'block';
                    verdictEl.className = 'env-banner warn';
                    verdictEl.textContent = `🛑 ${res.error || '分层诊断已取消 (CANCELLED)'}`;
                }
                if (tbody) {
                    const partial = Array.isArray(res.steps) ? res.steps : [];
                    tbody.innerHTML = partial.length
                        ? partial.map(s => `
                            <tr>
                                <td class="mono">${escapeHtml(s.layer)}</td>
                                <td><span class="badge ${s.passed ? 'badge-open' : 'badge-error'}">${s.passed ? '正常' : '异常'}</span></td>
                                <td class="mono">${escapeHtml(s.detail)}</td>
                            </tr>
                        `).join('')
                        : '<tr><td colspan="3" class="empty-cell">诊断已取消</td></tr>';
                }
                return;
            }
            if (!res || !res.ok) {
                if (verdictEl) { verdictEl.style.display = 'block'; verdictEl.className = 'env-banner error'; verdictEl.textContent = res?.error || '诊断失败'; }
                if (tbody) tbody.innerHTML = '<tr><td colspan="3" class="empty-cell">诊断未完成</td></tr>';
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
            StateManager.layeredRunning = false;
            UIController.syncGlobalStatus();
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
            this.portResults = [];
            this.activePortRunId = null;
            this.renderPortResults();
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
        if (item.runId !== undefined && this.activePortRunId !== null && item.runId !== this.activePortRunId) return;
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
        if (status.runId !== undefined) {
            if (status.status === 'scanning' || status.status === 'running') this.activePortRunId = status.runId;
            else if (this.activePortRunId !== null && status.runId < this.activePortRunId) return;
        }
        const bar = document.getElementById('port-progress-bar');
        const txt = document.getElementById('port-progress-text');
        const pct = document.getElementById('port-progress-percent');
        if (status.status === 'scanning' || status.status === 'running') {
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
            } else if (status.status === 'stopped' || status.status === 'cancelled') {
                if (txt) { txt.textContent = status.message || '已停止'; txt.style.color = 'var(--warning)'; }
            } else if (status.status === 'error' || status.status === 'failed') {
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
        const statusMap = {
            open: ['开放', 'badge-open'],
            closed: ['关闭 (拒绝)', 'badge-closed'],
            timeout: ['超时', 'badge-timeout'],
            filtered: ['不可达 / 过滤', 'badge-timeout'],
            dns_error: ['DNS 失败', 'badge-error'],
            unreachable: ['主机不可达', 'badge-error'],
            invalid_target: ['非法目标', 'badge-error']
        };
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
            this.traceHops = [];
            this.activeTraceRunId = null;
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
        if (hop.runId !== undefined && this.activeTraceRunId !== null && hop.runId !== this.activeTraceRunId) return;
        const idx = this.traceHops.findIndex(h => h.hop === hop.hop);
        if (idx >= 0) this.traceHops[idx] = hop; else this.traceHops.push(hop);
        this.traceHops.sort((a, b) => a.hop - b.hop);
        this.renderTraceHops();
    },

    handleTraceStatus(status) {
        if (!status) return;
        if (status.runId !== undefined) {
            if (status.status === 'running') this.activeTraceRunId = status.runId;
            else if (this.activeTraceRunId !== null && status.runId < this.activeTraceRunId) return;
        }
        const badge = document.getElementById('trace-status-badge');
        if (badge && status.message) badge.textContent = status.message;
        if (status.missingTool) {
            this.renderTraceHint({ ok: false, hint: status.message });
        }
        if (status.status !== 'running') {
            this.setTraceRunning(false);
            if (status.status === 'error' || status.status === 'failed') showToast(status.message || '路由追踪失败', 'error', 4500);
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

        const secBanner = document.getElementById('http-security-banner');
        const warnings = Array.isArray(res.securityWarnings) ? res.securityWarnings.slice() : [];
        if (res.bodyLimitExceeded && res.bodyTruncateReason) warnings.push(res.bodyTruncateReason);
        if (secBanner) {
            if (warnings.length) {
                secBanner.style.display = 'block';
                secBanner.className = 'env-banner warn';
                secBanner.textContent = `⚠️ ${warnings.join(' ｜ ')}`;
            } else {
                secBanner.style.display = 'none';
            }
        }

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
        document.getElementById('http-res-size').textContent = res.bodyLimitExceeded
            ? `>${formatBytes(res.bodyBytes || 0)} (已截断)`
            : formatBytes(res.bodyBytes || 0);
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
        redirects.forEach((r, idx) => {
            const notes = [];
            if (r.downgraded) notes.push('HTTPS→HTTP降级');
            else if (r.crossOrigin) notes.push('跨来源');
            if (Array.isArray(r.strippedHeaders) && r.strippedHeaders.length) {
                notes.push(`已移除 ${r.strippedHeaders.join(',')}`);
            }
            const suffix = notes.length ? ` [${notes.join(' · ')}]` : '';
            rows.push([`重定向 #${idx + 1} (${r.statusCode})`, `${r.to}${suffix}`]);
        });
        Object.entries(res.headers || {}).forEach(([k, v]) => rows.push([k, v]));
        headersBody.innerHTML = rows.length
            ? rows.map(([k, v]) => `<div class="spec-row"><span class="spec-label">${escapeHtml(k)}</span><span class="spec-value" title="${escapeHtml(v)}">${escapeHtml(v)}</span></div>`).join('')
            : '<div class="spec-row"><span class="spec-label">响应头</span><span class="spec-value vendor-muted">无响应头</span></div>';

        const bodyEl = document.getElementById('http-res-body');
        this.lastHttpRawBody = res.bodyPreview || '';
        this.lastHttpTruncated = Boolean(res.bodyTruncated);
        this.lastHttpTruncateReason = res.bodyTruncateReason || '';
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
        const truncNote = this.lastHttpTruncateReason
            ? `\n\n... (${this.lastHttpTruncateReason})`
            : '\n\n... (已截断，仅展示前 64 KB)';
        bodyEl.textContent = this.lastHttpTruncated
            ? `${formatted}${truncNote}`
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

    window.DiagnosticsModule = DiagnosticsModule;
    window.NTT.DiagnosticsModule = DiagnosticsModule;
})();
