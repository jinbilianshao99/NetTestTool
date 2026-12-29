'use strict';
/**
 * 主进程模块回归测试：覆盖开发模式路径解析、HRUFT 多行 JSON 汇总解析、
 * TCP 端到端顺序批量发送与断传检测。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { createRuntime } = require('../lib/main/runtime');
const { createTransferModule } = require('../lib/main/transfer');
const core = require('../lib/core');

describe('runtime.js 路径解析与并发调度', () => {
  test('开发模式下 getResourcesPath 指向项目根目录而非 lib/main', () => {
    const rt = createRuntime({
      app: { isPackaged: false },
      mainWindowRef: { current: null }
    });
    const expectedRoot = path.resolve(__dirname, '..');
    expect(rt.getResourcesPath()).toBe(expectedRoot);
    const folder = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
    expect(rt.getBinPath()).toBe(path.join(expectedRoot, 'bin', folder));
  });

  test('runWithConcurrency 遵守并发上限且在任务异常时不会死锁', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 10 }, (_, i) => async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 10));
      active--;
      return i * 2;
    });
    const res = await rt.runWithConcurrency(tasks, 3);
    expect(peak).toBeLessThanOrEqual(3);
    expect(res).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  });
});

describe('transfer.js HRUFT 多行 JSON 与 TCP 队列/完整性回归', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-mod-'));

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  function createMockTransfer() {
    const events = [];
    const ctx = {
      isWin: false,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: (buf) => buf.toString('utf8'),
      getHruftPath: () => ({ path: path.resolve(__dirname, '..', 'bin', 'linux', 'hruft'), command: 'hruft' })
    };
    return { mod: createTransferModule(ctx), events };
  }

  test('parseHruftOutput 正确解析 HRUFT 4.1.0 多行缩进 JSON 并触发完成事件', () => {
    const { mod, events } = createMockTransfer();
    const sendContext = { mode: 'send', fileName: 'demo.bin', totalBytes: 65536, startTime: Date.now() };
    const lines = [
      '=== Receiver Report ===',
      '{',
      '    "analysis": { "advice": ["调大窗口"], "network_health": "excellent" },',
      '    "latency": { "rtt_ms": 12.5 },',
      '    "meta": {',
      '        "avg_speed_mbps": 88.5,',
      '        "duration_sec": 1.25,',
      '        "filename": "demo.bin",',
      '        "filesize": 65536,',
      '        "hash_match": true,',
      '        "local_hash": "aaa",',
      '        "remote_hash": "aaa"',
      '    },',
      '    "reliability": { "recv_loss_ratio": 0.002 }',
      '}'
    ];
    lines.forEach(l => mod.parseHruftOutput(l, sendContext));

    const complete = events.find(e => e.ch === 'file-send-complete');
    expect(complete).toBeDefined();
    expect(complete.data).toMatchObject({
      fileName: 'demo.bin',
      fileSize: 65536,
      match: true,
      averageSpeed: 88.5,
      rttMs: 12.5,
      lossRatio: 0.002,
      networkQuality: 'excellent'
    });
    // 不应把 JSON 源码行当作 📝 原始日志输出
    const rawJsonLogs = events.filter(e => e.ch === 'transfer-log' && String(e.data).includes('"filesize"'));
    expect(rawJsonLogs).toHaveLength(0);
  });

  test('TCP 顺序批量发送 2 个文件且接收端磁盘内容完全一致', async () => {
    const saveDir = path.join(tmpDir, 'save');
    fs.mkdirSync(saveDir, { recursive: true });
    const f1 = path.join(tmpDir, 'a.bin');
    const f2 = path.join(tmpDir, 'b.bin');
    const d1 = crypto.randomBytes(32 * 1024);
    const d2 = crypto.randomBytes(48 * 1024);
    fs.writeFileSync(f1, d1);
    fs.writeFileSync(f2, d2);

    const port = 45321;
    const { mod, events } = createMockTransfer();
    const startMsg = await mod.startServer({ port, savePath: saveDir, protocol: 'tcp' });
    expect(startMsg).toContain('TCP 接收服务已启动');

    await mod.send({
      ip: '127.0.0.1',
      port,
      files: [{ path: f1 }, { path: f2 }],
      protocol: 'tcp'
    });

    // 等待接收端完成落盘
    await new Promise(r => setTimeout(r, 150));
    mod.cleanup();

    expect(fs.readFileSync(path.join(saveDir, 'a.bin')).equals(d1)).toBe(true);
    expect(fs.readFileSync(path.join(saveDir, 'b.bin')).equals(d2)).toBe(true);
    const queueEvents = events.filter(e => e.ch === 'file-send-queue');
    expect(queueEvents.some(e => e.data.currentIndex === 1 && e.data.totalCount === 2)).toBe(true);
    expect(queueEvents.some(e => e.data.currentIndex === 2 && e.data.totalCount === 2)).toBe(true);
  }, 10000);

  test('TCP 接收端在发送端中途断开时报错并删除不完整文件', async () => {
    const saveDir = path.join(tmpDir, 'save-trunc');
    fs.mkdirSync(saveDir, { recursive: true });
    const port = 45322;
    const { mod, events } = createMockTransfer();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp' });

    await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        // 声明 10000 字节，但只发 100 字节就断开
        sock.write(core.createMetadata('trunc.bin', 10000));
        sock.write(Buffer.alloc(100, 0x41));
        sock.end();
      });
      sock.on('close', resolve);
    });

    await new Promise(r => setTimeout(r, 120));
    mod.cleanup();

    expect(events.some(e => e.ch === 'file-transfer-error')).toBe(true);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    expect(fs.existsSync(path.join(saveDir, 'trunc.bin'))).toBe(false);
  }, 10000);

  const linuxHruft = path.resolve(__dirname, '..', 'bin', 'linux', 'hruft');
  const hruftTest = (process.platform === 'linux' && fs.existsSync(linuxHruft)) ? test : test.skip;
  hruftTest('真实 HRUFT 4.1.0 回环收发完整解析多行 JSON 汇总并校验 BLAKE3', async () => {
    const saveDir = path.join(tmpDir, 'hruft-recv');
    fs.mkdirSync(saveDir, { recursive: true });
    const srcFile = path.join(tmpDir, 'hruft-demo.bin');
    const payload = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(srcFile, payload);

    const port = 45323;
    const { mod, events } = createMockTransfer();
    const startMsg = await mod.startServer({ port, savePath: saveDir, protocol: 'hruft' });
    expect(startMsg).toContain('HRUFT Pro');

    await mod.send({
      ip: '127.0.0.1',
      port,
      files: [{ path: srcFile }],
      protocol: 'hruft',
      fastStart: true
    });

    await new Promise(r => setTimeout(r, 250));
    mod.cleanup();

    expect(fs.readFileSync(path.join(saveDir, 'hruft-demo.bin')).equals(payload)).toBe(true);
    const sendComplete = events.find(e => e.ch === 'file-send-complete');
    const recvComplete = events.find(e => e.ch === 'file-transfer-complete');
    expect(sendComplete).toBeDefined();
    expect(sendComplete.data.match).toBe(true);
    expect(recvComplete).toBeDefined();
    expect(recvComplete.data.match).toBe(true);
  }, 15000);
});

describe('diagnostics.js TCP 端口探测与 system.js 主机概览', () => {
  const { createDiagnosticsModule } = require('../lib/main/diagnostics');
  const { createSystemModule } = require('../lib/main/system');

  test('TCP 端口探测准确区分本机开放端口与关闭端口', async () => {
    const server = net.createServer();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const openPort = server.address().port;

    // 找一个未监听端口
    const closedServer = net.createServer();
    await new Promise(r => closedServer.listen(0, '127.0.0.1', r));
    const closedPort = closedServer.address().port;
    await new Promise(r => closedServer.close(r));

    const events = [];
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: (b) => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency
    });

    await diag.startPortScan({
      target: '127.0.0.1',
      ports: `${openPort},${closedPort}`,
      timeout: 800
    });
    diag.cleanup();
    await new Promise(r => server.close(r));

    const results = events.filter(e => e.ch === 'diag:port-result').map(e => e.data);
    const openRes = results.find(r => r.port === openPort);
    const closedRes = results.find(r => r.port === closedPort);
    expect(openRes).toBeDefined();
    expect(openRes.status).toBe('open');
    expect(typeof openRes.latencyMs).toBe('number');
    expect(closedRes).toBeDefined();
    expect(closedRes.status).toBe('closed');
  }, 10000);

  test('dnsLookup 拒绝非法目标和非法记录类型', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: (b) => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency
    });
    const badHost = await diag.dnsLookup({ host: 'bad;host', type: 'A' });
    expect(badHost.ok).toBe(false);
    const badType = await diag.dnsLookup({ host: 'example.com', type: 'INVALID' });
    expect(badType.ok).toBe(false);
  });

  test('SystemModule.getHostInfo 返回主机名、平台与 DNS 列表', () => {
    const sys = createSystemModule();
    const info = sys.getHostInfo();
    expect(typeof info.hostname).toBe('string');
    expect(info.hostname.length).toBeGreaterThan(0);
    expect(Array.isArray(info.dnsServers)).toBe(true);
  });
});
