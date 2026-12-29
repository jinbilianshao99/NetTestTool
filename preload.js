/**
 * preload.js - NetTestTool Pro 预加载脚本
 * * 作用：作为渲染进程(前端)与主进程(后端)之间的安全桥梁。
 * 通过 contextBridge.exposeInMainWorld 将安全的 API 暴露给 window.api 对象。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {

  // ========================================================================
  //                          1. 系统与网络信息模块
  // ========================================================================
  /**
   * 获取本机网络接口列表
   * @returns {Promise<Array>} 包含 name, ip, netmask, cidr, mac, ipv6 的对象数组
   */
  getInterfaces: () => ipcRenderer.invoke('net:interfaces'),

  /**
   * 获取主机概览信息 (主机名、平台、系统默认 DNS 服务器)
   * @returns {Promise<Object>}
   */
  getHostInfo: () => ipcRenderer.invoke('net:host-info'),

  /**
   * 获取应用版本号
   * @returns {Promise<string>}
   */
  getVersion: () => ipcRenderer.invoke('app:version'),

  /**
   * 获取系统 ARP 表 (原始文本)
   * @returns {Promise<string>} 原始 ARP 命令输出文本
   */
  getArp: () => ipcRenderer.invoke('net:arp'),

  /**
   * 获取解析后的系统 ARP / 邻居表项
   * @returns {Promise<Array>} [{ ip, mac, iface, state, vendor }]
   */
  getArpEntries: () => ipcRenderer.invoke('net:arp-entries'),


  // ========================================================================
  //                          2. Ping 测试模块
  // ========================================================================
  /**
   * 开始 Ping 测试
   * @param {Object} config - { target: string, interval: number, size: number, count?: number }
   */
  startPing: (config) => ipcRenderer.send('net:ping-start', config),

  /**
   * 停止 Ping 测试
   */
  stopPing: () => ipcRenderer.send('net:ping-stop'),

  /**
   * 监听 Ping 回复日志
   * @param {Function} callback - (text) => void
   */
  onPingReply: (callback) => {
    ipcRenderer.removeAllListeners('ping-reply');
    ipcRenderer.on('ping-reply', (_, text) => callback(text));
  },

  /**
   * 监听 Ping 运行状态变化（含固定次数自动完成）
   */
  onPingStatus: (callback) => {
    ipcRenderer.removeAllListeners('ping-status');
    ipcRenderer.on('ping-status', (_, status) => callback(status));
  },


  // ========================================================================
  //                          3. 网段扫描模块
  // ========================================================================
  /**
   * 开始网段扫描
   * @param {Object} config - { ip: string, timeout: number, netmask?: string }
   */
  startScan: (config) => ipcRenderer.send('net:scan-start', config),

  /**
   * 停止网段扫描
   */
  stopScan: () => ipcRenderer.send('net:scan-stop'),

  /**
   * 监听扫描总体状态更新 (进度、完成、错误)
   * @param {Function} callback - (statusObj) => void
   */
  onScanStatus: (callback) => {
    ipcRenderer.removeAllListeners('scan-status');
    ipcRenderer.on('scan-status', (_, data) => callback(data));
  },

  /**
   * 监听发现新设备事件 (单个设备信息)
   * @param {Function} callback - (deviceObj) => void
   */
  onScanDeviceFound: (callback) => {
    ipcRenderer.removeAllListeners('scan-device-found');
    ipcRenderer.on('scan-device-found', (_, device) => callback(device));
  },


  // ========================================================================
  //                          4. 吞吐量测试模块 (TCP/UDP)
  // ========================================================================
  /**
   * 启动吞吐量测试服务端
   * @param {Object} config - { port: number, protocol: 'tcp'|'udp', version: 'iperf2' }
   * @returns {Promise<string>} 启动结果消息
   */
  startServer: (config) => ipcRenderer.invoke('net:tp-server', config),

  /**
   * 停止服务端
   */
  stopServer: () => ipcRenderer.send('net:tp-server-stop'),

  /**
   * 启动吞吐量测试客户端
   * @param {Object} config - { ip, port, protocol, duration, bandwidth, version, parallel }
   */
  startClient: (config) => ipcRenderer.send('net:tp-client-start', config),

  /**
   * 停止客户端测试
   */
  stopClient: () => ipcRenderer.send('net:tp-stop'),

  /**
   * 监听实时速度数据 (Mbps)
   * @param {Function} callback - (speedStr) => void
   */
  onTpData: (callback) => {
    ipcRenderer.removeAllListeners('tp-data');
    ipcRenderer.on('tp-data', (_, speed) => callback(speed));
  },

  /**
   * 监听吞吐量测试日志
   * @param {Function} callback - (msg) => void
   */
  onTpLog: (callback) => {
    ipcRenderer.removeAllListeners('tp-log');
    ipcRenderer.on('tp-log', (_, msg) => callback(msg));
  },

  /**
   * 监听吞吐量服务端运行状态变化
   */
  onTpServerStatus: (callback) => {
    ipcRenderer.removeAllListeners('tp-server-status');
    ipcRenderer.on('tp-server-status', (_, status) => callback(status));
  },

  /**
   * 监听吞吐量客户端运行状态变化
   */
  onTpClientStatus: (callback) => {
    ipcRenderer.removeAllListeners('tp-client-status');
    ipcRenderer.on('tp-client-status', (_, status) => callback(status));
  },


  // ========================================================================
  //                          5. 文件传输模块 (集成 HRUFT)
  // ========================================================================

  selectSavePath: () => ipcRenderer.invoke('file:select-save-path'),
  selectSendFile: () => ipcRenderer.invoke('file:select-send-file'),
  selectSendFiles: () => ipcRenderer.invoke('file:select-send-files'),

  /**
   * 获取拖拽 File 对象对应的本地真实路径（Electron 32+ sandbox 安全接口）
   */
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

  onTransferLog: (callback) => {
    ipcRenderer.removeAllListeners('transfer-log');
    ipcRenderer.on('transfer-log', (_, msg) => callback(msg));
  },

  onTransferServerStatus: (callback) => {
    ipcRenderer.removeAllListeners('transfer-server-status');
    ipcRenderer.on('transfer-server-status', (_, status) => callback(status));
  },

  onFileSendQueue: (callback) => {
    ipcRenderer.removeAllListeners('file-send-queue');
    ipcRenderer.on('file-send-queue', (_, status) => callback(status));
  },

  onFileSendStart: (callback) => {
    ipcRenderer.removeAllListeners('file-send-start');
    ipcRenderer.on('file-send-start', (_, data) => callback(data));
  },

  onFileSendProgress: (callback) => {
    ipcRenderer.removeAllListeners('file-send-progress');
    ipcRenderer.on('file-send-progress', (_, data) => callback(data));
  },

  onFileSendComplete: (callback) => {
    ipcRenderer.removeAllListeners('file-send-complete');
    ipcRenderer.on('file-send-complete', (_, data) => callback(data));
  },

  onFileSendError: (callback) => {
    ipcRenderer.removeAllListeners('file-send-error');
    ipcRenderer.on('file-send-error', (_, data) => callback(data));
  },

  onFileTransferStart: (callback) => {
    ipcRenderer.removeAllListeners('file-transfer-start');
    ipcRenderer.on('file-transfer-start', (_, data) => callback(data));
  },

  onFileTransferProgress: (callback) => {
    ipcRenderer.removeAllListeners('file-transfer-progress');
    ipcRenderer.on('file-transfer-progress', (_, data) => callback(data));
  },

  onFileTransferComplete: (callback) => {
    ipcRenderer.removeAllListeners('file-transfer-complete');
    ipcRenderer.on('file-transfer-complete', (_, data) => callback(data));
  },

  onFileTransferError: (callback) => {
    ipcRenderer.removeAllListeners('file-transfer-error');
    ipcRenderer.on('file-transfer-error', (_, data) => callback(data));
  },


  // ========================================================================
  //                          6. 网络诊断工具箱 (端口/DNS/路由)
  // ========================================================================
  startPortScan: (config) => ipcRenderer.send('diag:port-start', config),
  stopPortScan: () => ipcRenderer.send('diag:port-stop'),
  onPortResult: (callback) => {
    ipcRenderer.removeAllListeners('diag:port-result');
    ipcRenderer.on('diag:port-result', (_, data) => callback(data));
  },
  onPortStatus: (callback) => {
    ipcRenderer.removeAllListeners('diag:port-status');
    ipcRenderer.on('diag:port-status', (_, status) => callback(status));
  },

  dnsLookup: (config) => ipcRenderer.invoke('diag:dns-lookup', config),

  startTraceroute: (config) => ipcRenderer.send('diag:trace-start', config),
  stopTraceroute: () => ipcRenderer.send('diag:trace-stop'),
  onTraceHop: (callback) => {
    ipcRenderer.removeAllListeners('diag:trace-hop');
    ipcRenderer.on('diag:trace-hop', (_, hop) => callback(hop));
  },
  onTraceStatus: (callback) => {
    ipcRenderer.removeAllListeners('diag:trace-status');
    ipcRenderer.on('diag:trace-status', (_, status) => callback(status));
  },


  // ========================================================================
  //                          7. 应用级控制与更新
  // ========================================================================
  onUpdaterStatus: (callback) => {
    ipcRenderer.removeAllListeners('updater-status');
    ipcRenderer.on('updater-status', (_, data) => callback(data));
  },

  openDevTools: () => ipcRenderer.send('app:devtools'),

  removeAllListeners: () => {
    const channels = [
      'updater-status',
      'ping-reply', 'ping-status',
      'scan-status', 'scan-device-found',
      'tp-data', 'tp-log', 'tp-server-status', 'tp-client-status',
      'transfer-log', 'transfer-server-status', 'file-send-queue',
      'file-send-start', 'file-send-progress', 'file-send-complete', 'file-send-error',
      'file-transfer-start', 'file-transfer-progress', 'file-transfer-complete', 'file-transfer-error',
      'diag:port-result', 'diag:port-status', 'diag:trace-hop', 'diag:trace-status'
    ];
    channels.forEach(ch => ipcRenderer.removeAllListeners(ch));
  }
});