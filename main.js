'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');
const core = require('./lib/core');
const { createRuntime } = require('./lib/main/runtime');
const { createStorageModule } = require('./lib/main/storage');
const { createSystemModule } = require('./lib/main/system');
const { createPingModule } = require('./lib/main/ping');
const { createArpModule, createScanModule } = require('./lib/main/scan');
const { createThroughputModule } = require('./lib/main/throughput');
const { createTransferModule, expandPathsToFiles } = require('./lib/main/transfer');
const { createDiagnosticsModule } = require('./lib/main/diagnostics');
const { createSocketDebugModule } = require('./lib/main/socket-debug');
const { createAutomationModule } = require('./lib/main/automation');

const mainWindowRef = { current: null };
const isDev = !app.isPackaged;

const rt = createRuntime({ app, mainWindowRef });
const StorageModule = createStorageModule({ dataDir: app.getPath('userData') });
const sharedCtx = { ...rt, storage: StorageModule };

const SystemInfoModule = createSystemModule(sharedCtx);
const PingModule = createPingModule(sharedCtx);
const ArpModule = createArpModule(sharedCtx);
const ScanModule = createScanModule(sharedCtx);
const ThroughputModule = createThroughputModule(sharedCtx);
const FileTransferModule = createTransferModule(sharedCtx);
const DiagnosticsModule = createDiagnosticsModule(sharedCtx);
const SocketDebugModule = createSocketDebugModule(sharedCtx);
const AutomationModule = createAutomationModule({
    ...sharedCtx,
    pingModule: PingModule,
    diagnosticsModule: DiagnosticsModule,
    throughputModule: ThroughputModule
});

function createWindow() {
    const win = new BrowserWindow({
        width: 1320, height: 880, minWidth: 1060, minHeight: 720,
        show: false,
        backgroundColor: '#0b0f14',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true, nodeIntegration: false, sandbox: true
        }
    });
    mainWindowRef.current = win;
    win.once('ready-to-show', () => win.show());
    win.loadFile('index.html');
    if (isDev) win.webContents.openDevTools();
    win.on('closed', () => { if (mainWindowRef.current === win) mainWindowRef.current = null; });
    console.log('[启动信息]', { isDev, platform: process.platform, binPath: rt.getBinPath(), dataDir: StorageModule.getDataDir() });
}

function setupIpcHandlers() {
    ipcMain.handle('app:version', () => app.getVersion());
    ipcMain.handle('app:env-health', () => rt.getEnvironmentHealth());
    ipcMain.on('app:devtools', () => {
        if (mainWindowRef.current && !mainWindowRef.current.isDestroyed() && isDev) mainWindowRef.current.webContents.openDevTools();
    });

    // 1. 系统网络信息与网卡监控
    ipcMain.handle('net:interfaces', SystemInfoModule.getInterfaces);
    ipcMain.handle('net:host-info', SystemInfoModule.getHostInfo);
    ipcMain.handle('net:routes', SystemInfoModule.getRoutingTable);
    ipcMain.handle('net:nic-sample', SystemInfoModule.sampleNicTraffic);
    ipcMain.handle('net:nic-start', (e, ms) => SystemInfoModule.startNicMonitor(ms));
    ipcMain.handle('net:nic-stop', () => SystemInfoModule.stopNicMonitor());
    ipcMain.handle('net:listening-ports', SystemInfoModule.getListeningPorts);
    ipcMain.handle('net:public-ip', SystemInfoModule.getPublicIp);

    // 2. Ping & 长期稳定性监控
    ipcMain.on('net:ping-start', (e, c) => PingModule.start(c));
    ipcMain.on('net:ping-stop', () => PingModule.stop());
    ipcMain.on('net:ping-multi-start', (e, c) => PingModule.startMulti(c));
    ipcMain.on('net:ping-multi-stop', () => PingModule.stopMulti());
    ipcMain.on('net:stability-start', (e, c) => PingModule.startStability(c));
    ipcMain.on('net:stability-stop', () => PingModule.stopStability());

    // 3. ARP & 网段扫描
    ipcMain.handle('net:arp', ArpModule.getTable);
    ipcMain.handle('net:arp-entries', ArpModule.getEntries);
    ipcMain.handle('net:scan-preview', (e, c) => {
        try {
            const info = core.describeScanRange(c && c.ip, c && c.netmask);
            return { ok: true, data: { ...info, ips: undefined } };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    });
    ipcMain.on('net:scan-start', (e, c) => ScanModule.start(c));
    ipcMain.on('net:scan-stop', () => ScanModule.stop());

    // 4. 吞吐量测试 (iPerf 2 高级模式)
    ipcMain.handle('net:tp-diag', () => ThroughputModule.getDiagnostics());
    ipcMain.handle('net:tp-server', (e, c) => ThroughputModule.startServer(c));
    ipcMain.on('net:tp-server-stop', () => ThroughputModule.stopServer());
    ipcMain.on('net:tp-client-start', (e, c) => ThroughputModule.startClient(c));
    ipcMain.on('net:tp-ladder-start', (e, c) => ThroughputModule.startRateLadder(c));
    ipcMain.on('net:tp-compare-start', (e, c) => ThroughputModule.startCompare(c));
    ipcMain.on('net:tp-stop', () => ThroughputModule.stopClient());

    // 5. 文件传输中心
    ipcMain.handle('file:select-save-path', () => FileTransferModule.selectSavePath(dialog, mainWindowRef));
    ipcMain.handle('file:select-send-file', () => FileTransferModule.selectSendFile(dialog, mainWindowRef, false));
    ipcMain.handle('file:select-send-files', () => FileTransferModule.selectSendFile(dialog, mainWindowRef, true));
    ipcMain.handle('file:select-send-folder', () => FileTransferModule.selectSendFolder(dialog, mainWindowRef));
    ipcMain.handle('file:expand-paths', (e, paths) => expandPathsToFiles(paths, 200));
    ipcMain.handle('file:confirm-receive', (e, c) => FileTransferModule.confirmReceive(c && c.reqId, c && c.accept, c && c.policy));
    ipcMain.handle('file:open-folder', async (e, targetPath) => {
        if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, error: '路径为空' };
        const resolved = path.resolve(targetPath);
        try {
            const st = fs.statSync(resolved);
            if (st.isDirectory()) {
                const err = await shell.openPath(resolved);
                return err ? { ok: false, error: err } : { ok: true };
            }
            shell.showItemInFolder(resolved);
            return { ok: true };
        } catch (err) {
            return { ok: false, error: `路径不存在或不可访问: ${err.message}` };
        }
    });
    ipcMain.handle('file:start-server', (e, c) => FileTransferModule.startServer(c));
    ipcMain.on('file:stop-server', () => FileTransferModule.stopServer());
    ipcMain.on('file:send', (e, c) => FileTransferModule.send(c));
    ipcMain.on('file:cancel-transfer', (e, id) => FileTransferModule.cancelHruft(id));

    // 6. TCP / UDP 调试助手
    ipcMain.handle('sock:start', (e, c) => SocketDebugModule.start(c));
    ipcMain.handle('sock:stop', () => { SocketDebugModule.stop(); return { ok: true }; });
    ipcMain.handle('sock:send', (e, c) => SocketDebugModule.send(c));
    ipcMain.handle('sock:kick', (e, id) => SocketDebugModule.kickClient(id));
    ipcMain.on('sock:reset-stats', () => SocketDebugModule.resetStats());

    // 7. 网络诊断工具箱与报文辅助工具
    ipcMain.on('diag:port-start', (e, c) => DiagnosticsModule.startPortScan(c));
    ipcMain.on('diag:port-stop', () => DiagnosticsModule.stopPortScan());
    ipcMain.handle('diag:dns-lookup', (e, c) => DiagnosticsModule.dnsLookup(c));
    ipcMain.on('diag:trace-start', (e, c) => DiagnosticsModule.startTraceroute(c));
    ipcMain.on('diag:trace-stop', () => DiagnosticsModule.stopTraceroute());
    ipcMain.handle('diag:layered', (e, c) => DiagnosticsModule.runLayeredDiagnosis(c, { systemModule: SystemInfoModule, pingModule: PingModule }));
    ipcMain.handle('diag:http-check', (e, c) => DiagnosticsModule.httpCheck(c));
    ipcMain.handle('diag:wol', (e, c) => DiagnosticsModule.sendWol(c));
    ipcMain.handle('diag:subnet-calc', (e, c) => {
        try { return { ok: true, data: core.calculateSubnet(c && c.input, c && c.mask) }; }
        catch (err) { return { ok: false, error: err.message }; }
    });
    ipcMain.handle('tool:convert-format', (e, c) => {
        try { return core.convertDataFormat(c && c.input, c && c.from, c && c.to); }
        catch (err) { return { ok: false, error: err.message }; }
    });
    ipcMain.handle('tool:endian-swap', (e, c) => {
        try {
            return {
                ok: true,
                swapped: core.swapEndian(c && c.input, c && c.wordSize),
                decoded: core.decodeBinaryNumbers(c && c.input)
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    });
    ipcMain.handle('tool:checksum', (e, c) => {
        try { return { ok: true, data: core.computeChecksums(c && c.input, c && c.encoding) }; }
        catch (err) { return { ok: false, error: err.message }; }
    });
    ipcMain.handle('tool:packet-analyze', (e, c) => {
        try { return core.analyzePacketBundle(c || {}); }
        catch (err) { return { ok: false, error: err.message }; }
    });
    ipcMain.handle('tool:html-report', (e, record) => {
        try { return { ok: true, html: core.generateHtmlReport(record) }; }
        catch (err) { return { ok: false, error: err.message }; }
    });
    ipcMain.handle('app:stop-all', () => {
        cleanupAll();
        return { ok: true };
    });

    // 8. 本地持久化存储（收藏设备 / 传输历史 / 测试历史 / 自动化方案）
    ipcMain.handle('store:devices-list', () => StorageModule.listDevices());
    ipcMain.handle('store:devices-save', (e, d) => StorageModule.saveDevice(d));
    ipcMain.handle('store:devices-delete', (e, id) => StorageModule.deleteDevice(id));
    ipcMain.handle('store:transfer-history-list', () => StorageModule.listTransferHistory());
    ipcMain.handle('store:transfer-history-clear', () => StorageModule.clearTransferHistory());
    ipcMain.handle('store:test-history-list', () => StorageModule.listTestHistory());
    ipcMain.handle('store:test-history-save', (e, r) => StorageModule.appendTestHistory(r));
    ipcMain.handle('store:test-history-delete', (e, id) => StorageModule.deleteTestHistory(id));
    ipcMain.handle('store:test-history-clear', () => StorageModule.clearTestHistory());
    ipcMain.handle('store:suites-list', () => StorageModule.listSuites());
    ipcMain.handle('store:suites-save', (e, s) => StorageModule.saveSuite(s));
    ipcMain.handle('store:suites-delete', (e, id) => StorageModule.deleteSuite(id));

    // 9. 自动化测试引擎
    ipcMain.handle('auto:run', (e, suite) => AutomationModule.runSuite(suite));
    ipcMain.on('auto:stop', () => AutomationModule.stop());
}

function setupAutoUpdater() {
    if (isDev) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-downloaded', info => rt.safeSend('updater-status', core.updaterMessage('downloaded', info && info.version)));
    autoUpdater.on('update-available', info => rt.safeSend('updater-status', core.updaterMessage('available', info && info.version)));
    autoUpdater.on('update-not-available', () => rt.safeSend('updater-status', core.updaterMessage('up-to-date')));
    autoUpdater.on('error', err => { console.warn('[Updater] 检查更新失败:', err && err.message); rt.safeSend('updater-status', core.updaterMessage('error', err && err.message)); });
    autoUpdater.checkForUpdates().catch(err => console.warn('[Updater] 初始化失败:', err && err.message));
}

function cleanupAll() {
    try { rt.cancelAllTasks(); } catch (e) { console.warn('[Cleanup] 取消全局注册任务失败:', e.message); }
    for (const mod of [AutomationModule, ThroughputModule, PingModule, ScanModule, DiagnosticsModule, FileTransferModule, SocketDebugModule, SystemInfoModule]) {
        try { mod.cleanup(); } catch (e) { console.warn('[Cleanup] 清理失败:', e.message); }
    }
}

app.whenReady().then(() => { createWindow(); setupIpcHandlers(); setupAutoUpdater(); });
app.on('window-all-closed', () => { cleanupAll(); if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on('before-quit', cleanupAll);
