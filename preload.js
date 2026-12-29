/**
 * preload.js - NetTestTool Pro 预加载脚本
 * 通过 contextBridge.exposeInMainWorld 将安全的 IPC API 暴露给渲染进程。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function bindSingleListener(channel, callback) {
  ipcRenderer.removeAllListeners(channel);
  ipcRenderer.on(channel, (_, data) => callback(data));
}

contextBridge.exposeInMainWorld('api', {

  // ==================== 1. 系统网络信息与网卡监控 ====================
  getVersion: () => ipcRenderer.invoke('app:version'),
  getEnvironmentHealth: () => ipcRenderer.invoke('app:env-health'),
  getInterfaces: () => ipcRenderer.invoke('net:interfaces'),
  getHostInfo: () => ipcRenderer.invoke('net:host-info'),
  getRoutingTable: () => ipcRenderer.invoke('net:routes'),
  sampleNicTraffic: () => ipcRenderer.invoke('net:nic-sample'),
  startNicMonitor: (intervalMs) => ipcRenderer.invoke('net:nic-start', intervalMs),
  stopNicMonitor: () => ipcRenderer.invoke('net:nic-stop'),
  onNicTrafficUpdate: (cb) => bindSingleListener('nic-traffic-update', cb),
  getListeningPorts: () => ipcRenderer.invoke('net:listening-ports'),
  getPublicIp: () => ipcRenderer.invoke('net:public-ip'),
  getArp: () => ipcRenderer.invoke('net:arp'),
  getArpEntries: () => ipcRenderer.invoke('net:arp-entries'),

  // ==================== 2. Ping 与稳定性监控 ====================
  startPing: (config) => ipcRenderer.send('net:ping-start', config),
  stopPing: () => ipcRenderer.send('net:ping-stop'),
  onPingReply: (cb) => bindSingleListener('ping-reply', cb),
  onPingSample: (cb) => bindSingleListener('ping-sample', cb),
  onPingStatus: (cb) => bindSingleListener('ping-status', cb),

  startMultiPing: (config) => ipcRenderer.send('net:ping-multi-start', config),
  stopMultiPing: () => ipcRenderer.send('net:ping-multi-stop'),
  onMultiPingReply: (cb) => bindSingleListener('ping-multi-reply', cb),
  onMultiPingStatus: (cb) => bindSingleListener('ping-multi-status', cb),

  startStability: (config) => ipcRenderer.send('net:stability-start', config),
  stopStability: () => ipcRenderer.send('net:stability-stop'),
  onStabilityStatus: (cb) => bindSingleListener('stability-status', cb),
  onStabilityTick: (cb) => bindSingleListener('stability-tick', cb),
  onStabilityEvent: (cb) => bindSingleListener('stability-event', cb),

  // ==================== 3. 网段扫描 ====================
  previewScanRange: (config) => ipcRenderer.invoke('net:scan-preview', config),
  startScan: (config) => ipcRenderer.send('net:scan-start', config),
  stopScan: () => ipcRenderer.send('net:scan-stop'),
  onScanStatus: (cb) => bindSingleListener('scan-status', cb),
  onScanDeviceFound: (cb) => bindSingleListener('scan-device-found', cb),

  // ==================== 4. 吞吐量测试 (iPerf 2) ====================
  getIperfDiagnostics: () => ipcRenderer.invoke('net:tp-diag'),
  startServer: (config) => ipcRenderer.invoke('net:tp-server', config),
  stopServer: () => ipcRenderer.send('net:tp-server-stop'),
  startClient: (config) => ipcRenderer.send('net:tp-client-start', config),
  startRateLadder: (config) => ipcRenderer.send('net:tp-ladder-start', config),
  startTpCompare: (config) => ipcRenderer.send('net:tp-compare-start', config),
  stopClient: () => ipcRenderer.send('net:tp-stop'),
  onTpData: (cb) => bindSingleListener('tp-data', cb),
  onTpLog: (cb) => bindSingleListener('tp-log', cb),
  onTpMetrics: (cb) => bindSingleListener('tp-metrics', cb),
  onTpBatchResult: (cb) => bindSingleListener('tp-batch-result', cb),
  onTpServerStatus: (cb) => bindSingleListener('tp-server-status', cb),
  onTpClientStatus: (cb) => bindSingleListener('tp-client-status', cb),

  // ==================== 5. 文件传输中心 ====================
  selectSavePath: () => ipcRenderer.invoke('file:select-save-path'),
  selectSendFile: () => ipcRenderer.invoke('file:select-send-file'),
  selectSendFiles: () => ipcRenderer.invoke('file:select-send-files'),
  selectSendFolder: () => ipcRenderer.invoke('file:select-send-folder'),
  expandPaths: (paths) => ipcRenderer.invoke('file:expand-paths', paths),
  confirmReceive: (payload) => ipcRenderer.invoke('file:confirm-receive', payload),
  openFolder: (targetPath) => ipcRenderer.invoke('file:open-folder', targetPath),
  getPathForFile: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file);
      }
      return file && file.path ? file.path : '';
    } catch (e) {
      return '';
    }
  },
  startTransferServer: (config) => ipcRenderer.invoke('file:start-server', config),
  stopTransferServer: () => ipcRenderer.send('file:stop-server'),
  sendFile: (config) => ipcRenderer.send('file:send', config),
  sendFiles: (config) => ipcRenderer.send('file:send', config),
  cancelTransfer: (transferId) => ipcRenderer.send('file:cancel-transfer', transferId),
  onTransferLog: (cb) => bindSingleListener('transfer-log', cb),
  onTransferServerStatus: (cb) => bindSingleListener('transfer-server-status', cb),
  onTransferHistoryUpdated: (cb) => bindSingleListener('transfer-history-updated', cb),
  onFileReceiveConfirmRequest: (cb) => bindSingleListener('file-receive-confirm-request', cb),
  onFileSendQueue: (cb) => bindSingleListener('file-send-queue', cb),
  onFileSendStart: (cb) => bindSingleListener('file-send-start', cb),
  onFileSendProgress: (cb) => bindSingleListener('file-send-progress', cb),
  onFileSendComplete: (cb) => bindSingleListener('file-send-complete', cb),
  onFileSendError: (cb) => bindSingleListener('file-send-error', cb),
  onFileTransferStart: (cb) => bindSingleListener('file-transfer-start', cb),
  onFileTransferProgress: (cb) => bindSingleListener('file-transfer-progress', cb),
  onFileTransferComplete: (cb) => bindSingleListener('file-transfer-complete', cb),
  onFileTransferError: (cb) => bindSingleListener('file-transfer-error', cb),

  // ==================== 6. TCP / UDP 调试助手 ====================
  socketStart: (config) => ipcRenderer.invoke('sock:start', config),
  socketStop: () => ipcRenderer.invoke('sock:stop'),
  socketSend: (config) => ipcRenderer.invoke('sock:send', config),
  socketKickClient: (clientId) => ipcRenderer.invoke('sock:kick', clientId),
  socketResetStats: () => ipcRenderer.send('sock:reset-stats'),
  onSocketStatus: (cb) => bindSingleListener('sock:status', cb),
  onSocketData: (cb) => bindSingleListener('sock:data', cb),
  onSocketClients: (cb) => bindSingleListener('sock:clients', cb),
  onSocketStats: (cb) => bindSingleListener('sock:stats', cb),
  onSocketEvent: (cb) => bindSingleListener('sock:event', cb),

  // ==================== 7. 网络诊断、HTTP 调试与报文辅助 ====================
  startPortScan: (config) => ipcRenderer.send('diag:port-start', config),
  stopPortScan: () => ipcRenderer.send('diag:port-stop'),
  onPortResult: (cb) => bindSingleListener('diag:port-result', cb),
  onPortStatus: (cb) => bindSingleListener('diag:port-status', cb),
  dnsLookup: (config) => ipcRenderer.invoke('diag:dns-lookup', config),
  startTraceroute: (config) => ipcRenderer.send('diag:trace-start', config),
  stopTraceroute: () => ipcRenderer.send('diag:trace-stop'),
  onTraceHop: (cb) => bindSingleListener('diag:trace-hop', cb),
  onTraceStatus: (cb) => bindSingleListener('diag:trace-status', cb),
  runLayeredDiagnosis: (config) => ipcRenderer.invoke('diag:layered', config),
  httpCheck: (config) => ipcRenderer.invoke('diag:http-check', config),
  sendWol: (config) => ipcRenderer.invoke('diag:wol', config),
  calcSubnet: (config) => ipcRenderer.invoke('diag:subnet-calc', config),
  convertFormat: (config) => ipcRenderer.invoke('tool:convert-format', config),
  swapEndian: (config) => ipcRenderer.invoke('tool:endian-swap', config),
  computeChecksum: (config) => ipcRenderer.invoke('tool:checksum', config),
  analyzePacket: (config) => ipcRenderer.invoke('tool:packet-analyze', config),
  generateHtmlReport: (record) => ipcRenderer.invoke('tool:html-report', record),

  // ==================== 8. 本地持久化存储 ====================
  listDevices: () => ipcRenderer.invoke('store:devices-list'),
  saveDevice: (device) => ipcRenderer.invoke('store:devices-save', device),
  deleteDevice: (id) => ipcRenderer.invoke('store:devices-delete', id),
  listTransferHistory: () => ipcRenderer.invoke('store:transfer-history-list'),
  clearTransferHistory: () => ipcRenderer.invoke('store:transfer-history-clear'),
  listTestHistory: () => ipcRenderer.invoke('store:test-history-list'),
  saveTestHistory: (record) => ipcRenderer.invoke('store:test-history-save', record),
  deleteTestHistory: (id) => ipcRenderer.invoke('store:test-history-delete', id),
  clearTestHistory: () => ipcRenderer.invoke('store:test-history-clear'),
  listSuites: () => ipcRenderer.invoke('store:suites-list'),
  saveSuite: (suite) => ipcRenderer.invoke('store:suites-save', suite),
  deleteSuite: (id) => ipcRenderer.invoke('store:suites-delete', id),

  // ==================== 9. 自动化测试 ====================
  runAutomationSuite: (suite) => ipcRenderer.invoke('auto:run', suite),
  stopAutomationSuite: () => ipcRenderer.send('auto:stop'),
  onAutoStatus: (cb) => bindSingleListener('auto:status', cb),
  onAutoStepResult: (cb) => bindSingleListener('auto:step-result', cb),

  // ==================== 10. 应用级控制与清理 ====================
  onUpdaterStatus: (cb) => bindSingleListener('updater-status', cb),
  stopAllTasks: () => ipcRenderer.invoke('app:stop-all'),
  openDevTools: () => ipcRenderer.send('app:devtools'),

  removeAllListeners: () => {
    const channels = [
      'updater-status', 'nic-traffic-update',
      'ping-reply', 'ping-sample', 'ping-status',
      'ping-multi-reply', 'ping-multi-status',
      'stability-status', 'stability-tick', 'stability-event',
      'scan-status', 'scan-device-found',
      'tp-data', 'tp-log', 'tp-metrics', 'tp-batch-result', 'tp-server-status', 'tp-client-status',
      'transfer-log', 'transfer-server-status', 'transfer-history-updated', 'file-receive-confirm-request',
      'file-send-queue', 'file-send-start', 'file-send-progress', 'file-send-complete', 'file-send-error',
      'file-transfer-start', 'file-transfer-progress', 'file-transfer-complete', 'file-transfer-error',
      'sock:status', 'sock:data', 'sock:clients', 'sock:stats', 'sock:event',
      'diag:port-result', 'diag:port-status', 'diag:trace-hop', 'diag:trace-status',
      'auto:status', 'auto:step-result'
    ];
    channels.forEach(ch => ipcRenderer.removeAllListeners(ch));
  }
});