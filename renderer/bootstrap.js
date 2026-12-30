(() => {
    'use strict';
    /* 渲染进程统一入口：首屏初始化、全局快捷键与 IPC 事件总线绑定 */

    document.addEventListener('DOMContentLoaded', () => {
        const { Prefs, ThemeController, UIController, StateManager, showToast } = window.NTT;
        const {
            NetworkInfoModule, PingModule, NetworkScanModule,
            ThroughputModule, FileTransferModule, DiagnosticsModule,
            DeviceLibraryModule, StabilityMonitorModule, SocketDebugModule,
            PacketToolsModule, AutomationModule, TestHistoryModule, CommandPaletteModule
        } = window;

        const saved = Prefs.load();
        ThemeController.apply(saved.theme || 'dark', false);
        const setVal = (id, val) => { const el = document.getElementById(id); if (el && val) el.value = val; };
        setVal('ping-target', saved.pingTarget);
        setVal('ping-multi-targets', saved.multiPingTargets);
        setVal('stab-targets', saved.stabTargets);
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
        DeviceLibraryModule.load();
        AutomationModule.loadSuites();
        TestHistoryModule.load();
        PacketToolsModule.runImmediate();

        document.getElementById('ping-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.isPinging) PingModule.toggle(); });
        document.getElementById('ping-multi-targets')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.isMultiPinging) PingModule.toggleMulti(); });
        document.getElementById('dns-host')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runDnsLookup(); });
        document.getElementById('port-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.portScanning) DiagnosticsModule.togglePortScan(); });
        document.getElementById('trace-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !StateManager.traceRunning) DiagnosticsModule.toggleTraceroute(); });
        document.getElementById('layered-target')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runLayered(); });
        document.getElementById('http-url')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.runHttpCheck(); });
        document.getElementById('wol-mac')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') DiagnosticsModule.sendWol(); });
        document.getElementById('sock-send-input')?.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                SocketDebugModule.sendOnce();
            }
        });
        document.getElementById('cmd-palette-input')?.addEventListener('keydown', (e) => CommandPaletteModule.handleKey(e));

        const tabOrder = ['info', 'scan', 'ping', 'throughput', 'transfer', 'socket', 'diagnostics', 'automation'];
        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
                if (e.key.toLowerCase() === 'k') {
                    e.preventDefault();
                    CommandPaletteModule?.toggle();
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
        window.api.onTpData((payload) => ThroughputModule.handleData(payload));
        window.api.onTpLog((msg) => UIController.log('tp-log', msg));
        window.api.onTpMetrics?.((m) => ThroughputModule.handleMetrics(m));
        window.api.onTpBatchResult?.((b) => ThroughputModule.handleBatchResult(b));
        window.api.onTpServerStatus?.((s) => ThroughputModule.handleServerStatus(s));
        window.api.onTpClientStatus?.((s) => ThroughputModule.handleClientStatus(s));
        window.api.onTransferLog((msg) => UIController.log('transfer-log-output', msg));
        window.api.onTransferServerStatus?.((s) => FileTransferModule.setServerRunning(s?.running));
        window.api.onTransferHistoryUpdated?.((e) => FileTransferModule.handleHistoryUpdated(e));
        window.api.onFileReceiveConfirmRequest?.((r) => FileTransferModule.handleConfirmRequest(r));
        window.api.onFileSendQueue?.((s) => FileTransferModule.handleQueueStatus(s));
        window.api.onPortResult?.((r) => DiagnosticsModule.handlePortResult(r));
        window.api.onPortStatus?.((s) => DiagnosticsModule.handlePortStatus(s));
        window.api.onTraceHop?.((h) => DiagnosticsModule.handleTraceHop(h));
        window.api.onTraceStatus?.((s) => DiagnosticsModule.handleTraceStatus(s));

        window.api?.onStabilityStatus?.((s) => StabilityMonitorModule.handleStatus(s));
        window.api?.onStabilityTick?.((t) => StabilityMonitorModule.handleTick(t));
        window.api?.onStabilityEvent?.((e) => StabilityMonitorModule.handleEvent(e));

        window.api?.onSocketStatus?.((s) => SocketDebugModule.handleStatus(s));
        window.api?.onSocketData?.((d) => SocketDebugModule.handleData(d));
        window.api?.onSocketClients?.((list) => SocketDebugModule.handleClients(list));
        window.api?.onSocketStats?.((st) => SocketDebugModule.handleStats(st));
        window.api?.onSocketEvent?.((ev) => SocketDebugModule.handleEvent(ev));

        window.api?.onAutoStatus?.((s) => AutomationModule.handleStatus(s));
        window.api?.onAutoStepResult?.((r) => AutomationModule.handleStepResult(r));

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
})();
