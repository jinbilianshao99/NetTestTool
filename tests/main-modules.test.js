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
    const isWin = process.platform === 'win32';
    const hruftPath = path.resolve(__dirname, '..', 'bin', isWin ? 'windows' : 'linux', isWin ? 'hruft.exe' : 'hruft');
    const ctx = {
      isWin,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: (buf) => buf.toString('utf8'),
      getHruftPath: () => ({ path: hruftPath, command: isWin ? 'hruft.exe' : 'hruft' })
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

    const ackChunks = [];
    await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        // 声明 10000 字节，但只发 100 字节就断开
        sock.write(core.createMetadata('trunc.bin', 10000));
        sock.write(Buffer.alloc(100, 0x41));
        sock.end();
      });
      sock.on('data', d => ackChunks.push(d));
      sock.on('close', resolve);
    });

    await new Promise(r => setTimeout(r, 80));
    mod.cleanup();

    const ack = core.parseTransferAck(Buffer.concat(ackChunks));
    expect(ack).toMatchObject({ ok: false, code: 'SIZE_MISMATCH' });
    expect(events.some(e => e.ch === 'file-transfer-error')).toBe(true);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    expect(fs.existsSync(path.join(saveDir, 'trunc.bin'))).toBe(false);
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);
  }, 10000);

  const isWinPlatform = process.platform === 'win32';
  const platformHruft = path.resolve(__dirname, '..', 'bin', isWinPlatform ? 'windows' : 'linux', isWinPlatform ? 'hruft.exe' : 'hruft');
  const hruftTest = ((process.platform === 'linux' || isWinPlatform) && fs.existsSync(platformHruft)) ? test : test.skip;
  hruftTest('真实 HRUFT 4.1.0 回环连续批量收发 2 个文件并校验 BLAKE3 与 savedPath', async () => {
    const saveDir = path.join(tmpDir, 'hruft-recv-batch');
    fs.mkdirSync(saveDir, { recursive: true });
    const src1 = path.join(tmpDir, 'hruft-1.bin');
    const src2 = path.join(tmpDir, 'hruft-2.bin');
    const p1 = crypto.randomBytes(64 * 1024);
    const p2 = crypto.randomBytes(48 * 1024);
    fs.writeFileSync(src1, p1);
    fs.writeFileSync(src2, p2);

    const port = 45323;
    const { mod, events } = createMockTransfer();
    const startMsg = await mod.startServer({ port, savePath: saveDir, protocol: 'hruft', udtConfig: { packetSize: 1500 } });
    expect(startMsg).toContain('HRUFT Pro');

    await mod.send({
      ip: '127.0.0.1',
      port,
      files: [{ path: src1 }, { path: src2 }],
      protocol: 'hruft',
      fastStart: true,
      udtConfig: { packetSize: 1500 }
    });

    await new Promise(r => setTimeout(r, 350));
    mod.cleanup();

    expect(fs.readFileSync(path.join(saveDir, 'hruft-1.bin')).equals(p1)).toBe(true);
    expect(fs.readFileSync(path.join(saveDir, 'hruft-2.bin')).equals(p2)).toBe(true);
    const sendCompletes = events.filter(e => e.ch === 'file-send-complete');
    const recvCompletes = events.filter(e => e.ch === 'file-transfer-complete');
    expect(sendCompletes).toHaveLength(2);
    expect(recvCompletes).toHaveLength(2);
    expect(recvCompletes.every(e => e.data.match === true && Boolean(e.data.savedPath))).toBe(true);
  }, 20000);

  test('TCP 接收同名文件时自动编号重命名，不覆盖已有文件', async () => {
    const saveDir = path.join(tmpDir, 'save-dup');
    fs.mkdirSync(saveDir, { recursive: true });
    const existing = Buffer.from('original-content-keep-me');
    fs.writeFileSync(path.join(saveDir, 'dup.txt'), existing);

    const src = path.join(tmpDir, 'dup.txt');
    const incoming = Buffer.from('second-version-payload');
    fs.writeFileSync(src, incoming);

    const port = 45324;
    const { mod, events } = createMockTransfer();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp' });
    await mod.send({ ip: '127.0.0.1', port, files: [{ path: src }], protocol: 'tcp' });
    await new Promise(r => setTimeout(r, 150));
    mod.cleanup();

    expect(fs.readFileSync(path.join(saveDir, 'dup.txt')).equals(existing)).toBe(true);
    expect(fs.readFileSync(path.join(saveDir, 'dup (1).txt')).equals(incoming)).toBe(true);
    const complete = events.find(e => e.ch === 'file-transfer-complete');
    expect(complete.data.fileName).toBe('dup (1).txt');
    expect(complete.data.savedPath).toBe(path.join(saveDir, 'dup (1).txt'));
  }, 10000);
});

describe('diagnostics.js (端口 / DNS / HTTP / WoL) 与 system.js (主机概览 / 监听端口)', () => {
  const http = require('http');
  const dgram = require('dgram');
  const { createDiagnosticsModule } = require('../lib/main/diagnostics');
  const { createSystemModule } = require('../lib/main/system');

  test('TCP 端口探测准确区分本机开放端口与关闭端口', async () => {
    const server = net.createServer();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const openPort = server.address().port;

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

  test('httpCheck 追踪 302 重定向、统计响应体大小与分阶段耗时并拒绝非法 URL', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/old') {
        res.writeHead(302, { Location: '/ok' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Server': 'NetTestMock' });
      res.end('hello-nettest');
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: (b) => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency
    });

    const res = await diag.httpCheck({ url: `http://127.0.0.1:${port}/old`, followRedirects: true });
    const bad = await diag.httpCheck({ url: 'file:///etc/passwd' });
    await new Promise(r => srv.close(r));

    expect(res.ok).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.redirects).toHaveLength(1);
    expect(res.redirects[0].statusCode).toBe(302);
    expect(res.bodyBytes).toBe(Buffer.byteLength('hello-nettest'));
    expect(res.headers.server).toBe('NetTestMock');
    expect(typeof res.timings.totalMs).toBe('number');
    expect(bad.ok).toBe(false);
  }, 10000);

  test('sendWol 真实发送 102 字节魔术包至 UDP 接收端', async () => {
    const udpRecv = dgram.createSocket('udp4');
    const receivedPromise = new Promise(resolve => udpRecv.once('message', msg => resolve(msg)));
    await new Promise(r => udpRecv.bind(0, '127.0.0.1', r));
    const port = udpRecv.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: (b) => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency
    });

    const res = await diag.sendWol({ mac: '11:22:33:44:55:66', broadcast: '127.0.0.1', port });
    const pkt = await receivedPromise;
    udpRecv.close();

    expect(res.ok).toBe(true);
    expect(pkt).toHaveLength(102);
    expect(pkt.equals(core.buildWolPacket('11:22:33:44:55:66'))).toBe(true);
  }, 10000);

  test('SystemModule.getHostInfo 与 getListeningPorts 准确返回本机信息与活跃监听端口', async () => {
    const server = net.createServer();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const listenPort = server.address().port;

    const sys = createSystemModule();
    const info = await sys.getHostInfo();
    expect(typeof info.hostname).toBe('string');
    expect(info.hostname.length).toBeGreaterThan(0);
    expect(Array.isArray(info.dnsServers)).toBe(true);

    const ports = await sys.getListeningPorts();
    await new Promise(r => server.close(r));
    expect(Array.isArray(ports)).toBe(true);
    if (process.platform === 'linux') {
      expect(ports.some(p => p.protocol === 'TCP' && p.port === listenPort)).toBe(true);
    }
  }, 10000);
});

describe('v1.6.0 P0 阻塞问题专项回归证明 (P0-①②③⑤)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-p0-'));

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  function createTransferWithStorage() {
    const events = [];
    const { createStorageModule } = require('../lib/main/storage');
    const storage = createStorageModule({ dataDir: path.join(tmpDir, `store-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`) });
    const ctx = {
      isWin: false,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: (buf) => buf.toString('utf8'),
      getHruftPath: () => ({ path: path.resolve(__dirname, '..', 'bin', 'linux', 'hruft'), command: 'hruft' }),
      storage
    };
    return { mod: createTransferModule(ctx), events, storage };
  }

  test('P0-① 同名文件在 overwrite 策略下中途断传绝不覆盖或删除原有文件，且清理 .part', async () => {
    const saveDir = path.join(tmpDir, 'p0-1-overwrite');
    fs.mkdirSync(saveDir, { recursive: true });
    const existingPath = path.join(saveDir, 'existing.bin');
    const originalData = Buffer.from('KEEP-THIS-EXISTING-FILE-SAFE-1234567890');
    fs.writeFileSync(existingPath, originalData);

    const port = 45331;
    const { mod, events, storage } = createTransferWithStorage();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp', conflictPolicy: 'overwrite' });

    const ackChunks = [];
    await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(core.createMetadata('existing.bin', 50000));
        sock.write(Buffer.alloc(200, 0x55));
        sock.end();
      });
      sock.on('data', d => ackChunks.push(d));
      sock.on('close', resolve);
    });

    await new Promise(r => setTimeout(r, 80));
    mod.cleanup();

    expect(fs.readFileSync(existingPath).equals(originalData)).toBe(true);
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);
    expect(events.some(e => e.ch === 'file-transfer-error')).toBe(true);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    // 失败记录已持久化
    const hist = storage.listTransferHistory();
    expect(hist.length).toBeGreaterThanOrEqual(1);
    expect(hist[0].ok).toBe(false);
  }, 10000);

  test('P0-① conflictPolicy=skip 跳过同名文件并通知发送端失败，不覆盖原文件', async () => {
    const saveDir = path.join(tmpDir, 'p0-1-skip');
    fs.mkdirSync(saveDir, { recursive: true });
    const existingPath = path.join(saveDir, 'same.txt');
    fs.writeFileSync(existingPath, 'original-v1');

    const srcPath = path.join(tmpDir, 'same.txt');
    fs.writeFileSync(srcPath, 'incoming-v2');

    const port = 45332;
    const { mod, events } = createTransferWithStorage();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp', conflictPolicy: 'skip' });
    const ok = await mod.sendTcp('127.0.0.1', port, srcPath);
    await new Promise(r => setTimeout(r, 80));
    mod.cleanup();

    expect(ok).toBe(false);
    expect(fs.readFileSync(existingPath, 'utf8')).toBe('original-v1');
    expect(events.some(e => e.ch === 'file-send-complete')).toBe(false);
    expect(events.some(e => e.ch === 'file-send-error')).toBe(true);
  }, 10000);

  test('P0-② 严格长度校验：声明 3 字节发 10 字节、声明 0 字节发 5 字节均报错；0 字节空文件成功', async () => {
    const saveDir = path.join(tmpDir, 'p0-2-strict');
    fs.mkdirSync(saveDir, { recursive: true });
    const port = 45333;
    const { mod, events } = createTransferWithStorage();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp' });

    const sendRaw = (name, declaredSize, payloadBuf) => new Promise((resolve) => {
      const ackChunks = [];
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(core.createMetadata(name, declaredSize));
        if (payloadBuf.length) sock.write(payloadBuf);
        sock.end();
      });
      sock.on('data', d => ackChunks.push(d));
      sock.on('close', () => resolve(core.parseTransferAck(Buffer.concat(ackChunks))));
    });

    // Case 1: 声明 3 字节，发送 10 字节 -> 必须失败
    const ack1 = await sendRaw('over.bin', 3, Buffer.alloc(10, 0x42));
    expect(ack1).toMatchObject({ ok: false, code: 'SIZE_EXCEEDED' });
    expect(fs.existsSync(path.join(saveDir, 'over.bin'))).toBe(false);

    // Case 2: 声明 0 字节，发送 5 字节 -> 必须失败
    const ack2 = await sendRaw('empty-over.bin', 0, Buffer.from('12345'));
    expect(ack2).toMatchObject({ ok: false, code: 'SIZE_EXCEEDED' });
    expect(fs.existsSync(path.join(saveDir, 'empty-over.bin'))).toBe(false);

    // Case 3: 声明 0 字节，发送 0 字节 -> 合法空文件，应成功
    const ack3 = await sendRaw('real-empty.bin', 0, Buffer.alloc(0));
    expect(ack3).toMatchObject({ ok: true, savedBytes: 0 });
    expect(fs.existsSync(path.join(saveDir, 'real-empty.bin'))).toBe(true);
    expect(fs.statSync(path.join(saveDir, 'real-empty.bin')).size).toBe(0);

    await new Promise(r => setTimeout(r, 80));
    mod.cleanup();
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);
    const completes = events.filter(e => e.ch === 'file-transfer-complete');
    expect(completes).toHaveLength(1);
    expect(completes[0].data.fileName).toBe('real-empty.bin');
  }, 10000);

  test('P0-③ TCP 发送端在 1 MiB 文件发送时遭遇对端立即断开，绝不误报成功', async () => {
    const src1M = path.join(tmpDir, 'one-mib.bin');
    fs.writeFileSync(src1M, crypto.randomBytes(1024 * 1024));

    // 模拟恶意/故障对端：accept 后立即 end/destroy 且不返回任何应用层 ACK
    const rogueServer = net.createServer((sock) => {
      sock.end();
      sock.destroy();
    });
    await new Promise(r => rogueServer.listen(0, '127.0.0.1', r));
    const roguePort = rogueServer.address().port;

    const { mod, events, storage } = createTransferWithStorage();
    const ok = await mod.sendTcp('127.0.0.1', roguePort, src1M);
    mod.cleanup();
    await new Promise(r => rogueServer.close(r));

    expect(ok).toBe(false);
    expect(events.some(e => e.ch === 'file-send-complete')).toBe(false);
    expect(events.some(e => e.ch === 'file-send-error')).toBe(true);
    const hist = storage.listTransferHistory();
    expect(hist.length).toBeGreaterThanOrEqual(1);
    expect(hist[0].ok).toBe(false);
  }, 10000);

  test('P0-⑤ runtime.diagnoseIperf 与 getEnvironmentHealth 在 Linux/Windows 上真实校验内置二进制可运行', () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const health = rt.getEnvironmentHealth();
    expect(health.platform).toBe(process.platform);
    if (process.platform === 'linux' || process.platform === 'win32') {
      expect(health.iperf.ok).toBe(true);
      expect(health.iperf.path).toBeTruthy();
      expect(health.iperf.versionText).toMatch(/iperf version 2/i);
      expect(health.hruft.ok).toBe(true);
    }
  });
});

describe('v1.6.0 P1-P3 模块集成测试 (Storage / Socket 调试 / HTTP POST / 分层诊断 / 自动化方案)', () => {
  const http = require('http');
  const { createStorageModule } = require('../lib/main/storage');
  const { createSocketDebugModule } = require('../lib/main/socket-debug');
  const { createDiagnosticsModule } = require('../lib/main/diagnostics');
  const { createPingModule } = require('../lib/main/ping');
  const { createSystemModule } = require('../lib/main/system');
  const { createAutomationModule } = require('../lib/main/automation');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-pro-'));
  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('P1 storage.js 跨重启持久化设备库、传输历史、测试报告与自动化方案', () => {
    const s1 = createStorageModule({ dataDir: tmpDir });
    const dev = s1.saveDevice({ name: '核心交换机', ip: '192.168.1.2', mac: 'aa:bb:cc:dd:ee:ff', group: '机房' });
    expect(dev.id).toBeTruthy();
    s1.appendTransferHistory({ direction: '发送', fileName: 'fw.bin', fileSize: 4096, ok: false, error: '超时' });
    s1.appendTestHistory({ category: '吞吐量', title: 'TCP 压测', passed: true, summary: '940 Mbps' });
    const suite = s1.saveSuite({ name: '产线验收', repeat: 2, steps: [{ type: 'ping', target: '127.0.0.1' }] });

    // 验证内存缓存防外部篡改隔离（返回深拷贝副本）
    const cached = s1.listDevices();
    cached[0].name = 'MUTATED_IN_CALLER';
    expect(s1.listDevices()[0].name).toBe('核心交换机');

    // 重新实例化以模拟应用重启
    const s2 = createStorageModule({ dataDir: tmpDir });
    expect(s2.listDevices().some(d => d.name === '核心交换机' && d.ip === '192.168.1.2')).toBe(true);
    expect(s2.listTransferHistory()[0]).toMatchObject({ fileName: 'fw.bin', ok: false, error: '超时' });
    expect(s2.listTestHistory()[0]).toMatchObject({ category: '吞吐量', title: 'TCP 压测', passed: true });
    expect(s2.listSuites().some(x => x.id === suite.id && x.repeat === 2)).toBe(true);
  });

  test('P1 socket-debug.js TCP Server + Client 多客户端收发与 HEX 编码，及 UDP 回环收发', async () => {
    const srvEvents = [];
    const cliEvents = [];
    const srvMod = createSocketDebugModule({ safeSend: (ch, data) => srvEvents.push({ ch, data }) });
    const cliMod = createSocketDebugModule({ safeSend: (ch, data) => cliEvents.push({ ch, data }) });

    const port = 45341;
    const startSrv = await srvMod.start({ mode: 'tcp-server', port, localAddress: '127.0.0.1' });
    expect(startSrv.ok).toBe(true);

    const startCli = await cliMod.start({ mode: 'tcp-client', host: '127.0.0.1', port });
    expect(startCli.ok).toBe(true);
    await new Promise(r => setTimeout(r, 60));

    // 客户端发 HEX
    const send1 = await cliMod.send({ payload: '48 45 4C 4C 4F', format: 'hex' });
    expect(send1).toMatchObject({ ok: true, bytes: 5 });
    await new Promise(r => setTimeout(r, 60));

    const srvRx = srvEvents.find(e => e.ch === 'sock:data' && e.data.direction === 'rx');
    expect(srvRx).toBeDefined();
    expect(srvRx.data.utf8).toBe('HELLO');
    expect(srvRx.data.hex).toBe('48 45 4C 4C 4F');

    // 服务端广播回写 UTF-8
    const send2 = await srvMod.send({ payload: 'WORLD', format: 'utf8', appendNewline: 'crlf', targetClientId: 'all' });
    expect(send2.ok).toBe(true);
    await new Promise(r => setTimeout(r, 60));
    const cliRx = cliEvents.find(e => e.ch === 'sock:data' && e.data.direction === 'rx');
    expect(cliRx).toBeDefined();
    expect(cliRx.data.utf8).toBe('WORLD\r\n');

    cliMod.cleanup();
    srvMod.cleanup();

    // UDP 回环收发
    const udpAEvents = [];
    const udpA = createSocketDebugModule({ safeSend: (ch, data) => udpAEvents.push({ ch, data }) });
    const udpB = createSocketDebugModule({ safeSend: () => {} });
    const bindA = await udpA.start({ mode: 'udp', localAddress: '127.0.0.1', localPort: 0 });
    const bindB = await udpB.start({ mode: 'udp', localAddress: '127.0.0.1', localPort: 0 });
    expect(bindA.ok && bindB.ok).toBe(true);

    await udpB.send({ payload: 'AA BB CC', format: 'hex', udpHost: '127.0.0.1', udpPort: bindA.boundPort });
    await new Promise(r => setTimeout(r, 60));
    const udpRx = udpAEvents.find(e => e.ch === 'sock:data' && e.data.direction === 'rx');
    expect(udpRx).toBeDefined();
    expect(udpRx.data.hex).toBe('AA BB CC');

    udpA.cleanup();
    udpB.cleanup();
  }, 10000);

  test('P3 HTTP 调试支持 POST + 自定义 Headers + 请求体与响应预览，P1 分层诊断 + P2 自动化方案端到端通过', async () => {
    const httpSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo-Token': req.headers['x-token'] || '' });
        res.end(JSON.stringify({ method: req.method, received: body }));
      });
    });
    await new Promise(r => httpSrv.listen(0, '127.0.0.1', r));
    const httpPort = httpSrv.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({ safeSend: () => {}, decodeOutput: b => b.toString('utf8'), runWithConcurrency: rt.runWithConcurrency });
    const ping = createPingModule({ safeSend: () => {}, decodeOutput: b => b.toString('utf8') });
    const sys = createSystemModule();
    const storage = createStorageModule({ dataDir: path.join(tmpDir, 'auto-store') });

    // HTTP POST 调试
    const postRes = await diag.httpCheck({
      url: `http://127.0.0.1:${httpPort}/api`,
      method: 'POST',
      headers: 'X-Token: ntt-160\nContent-Type: application/json',
      body: '{"hello":"world"}'
    });
    expect(postRes.ok).toBe(true);
    expect(postRes.statusCode).toBe(200);
    expect(postRes.headers['x-echo-token']).toBe('ntt-160');
    expect(JSON.parse(postRes.bodyPreview)).toEqual({ method: 'POST', received: '{"hello":"world"}' });

    // 一键分层诊断（针对本机 HTTP 端口）
    const layered = await diag.runLayeredDiagnosis(
      { target: '127.0.0.1', port: httpPort },
      { systemModule: sys, pingModule: ping }
    );
    expect(layered.ok).toBe(true);
    expect(layered.steps.some(s => s.layer.includes('TCP 端口') && s.passed === true)).toBe(true);

    // 自动化验收方案（Ping + 开放端口 + HTTP 200）
    const autoEvents = [];
    const auto = createAutomationModule({
      safeSend: (ch, data) => autoEvents.push({ ch, data }),
      pingModule: ping,
      diagnosticsModule: diag,
      throughputModule: { runClientOnce: async () => ({ ok: true, avgMbps: 100, peakMbps: 120 }) },
      storage
    });
    const runRes = await auto.runSuite({
      name: '本机回归验收',
      repeat: 1,
      steps: [
        { name: 'Ping 本机', type: 'ping', target: '127.0.0.1', count: 1, maxAvgMs: 50, maxLossPct: 0 },
        { name: 'HTTP 端口开放', type: 'port', target: '127.0.0.1', port: httpPort, expectOpen: true, timeoutMs: 1000 },
        { name: 'HTTP 200 检测', type: 'http', target: `http://127.0.0.1:${httpPort}/health`, expectStatus: 200, maxTotalMs: 2000 }
      ]
    });

    auto.cleanup();
    ping.cleanup();
    diag.cleanup();
    sys.cleanup();
    await new Promise(r => httpSrv.close(r));

    expect(runRes.ok).toBe(true);
    expect(runRes.report.passed).toBe(true);
    expect(runRes.report.steps).toHaveLength(3);
    expect(runRes.report.steps.every(s => s.passed)).toBe(true);
    expect(storage.listTestHistory()).toHaveLength(1);
    expect(autoEvents.some(e => e.ch === 'auto:status' && e.data.status === 'completed')).toBe(true);
  }, 15000);
});

describe('v1.7.1 三轮复审 P0/P1 修复与故障注入回归矩阵', () => {
  const http = require('http');
  const { Writable } = require('stream');
  const { createStorageModule } = require('../lib/main/storage');
  const { createDiagnosticsModule } = require('../lib/main/diagnostics');
  const { createAutomationModule } = require('../lib/main/automation');
  const { createThroughputModule } = require('../lib/main/throughput');
  const { createSocketDebugModule } = require('../lib/main/socket-debug');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-v171-'));
  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  function createFaultyTransfer(extraCtx = {}) {
    const events = [];
    const storage = createStorageModule({ dataDir: path.join(tmpDir, `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`) });
    const ctx = {
      isWin: false,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: (buf) => buf.toString('utf8'),
      getHruftPath: () => ({ path: path.resolve(__dirname, '..', 'bin', 'linux', 'hruft'), command: 'hruft' }),
      storage,
      ...extraCtx
    };
    return { mod: createTransferModule(ctx), events, storage };
  }

  test('P0-1 故障注入：最后一批刷盘发生 ENOSPC（磁盘满）绝不报告成功 ACK，也不覆盖原有文件', async () => {
    const saveDir = path.join(tmpDir, 'p0-1-enospc');
    fs.mkdirSync(saveDir, { recursive: true });
    const existingPath = path.join(saveDir, 'important.bin');
    const originalContent = Buffer.from('ORIGINAL-SAFE-CONTENT-DO-NOT-CORRUPT');
    fs.writeFileSync(existingPath, originalContent);

    const srcPath = path.join(tmpDir, 'important.bin');
    fs.writeFileSync(srcPath, Buffer.from('0123456789ABCDEF')); // 16 字节

    // 注入故障写流：只向 .part 写入 1 字节，在最后刷盘 _final 时抛出 ENOSPC
    const createWriteStream = (targetPartPath) => {
      let wroteOneByte = false;
      return new Writable({
        write(chunk, _enc, cb) {
          if (!wroteOneByte && chunk.length > 0) {
            fs.writeFileSync(targetPartPath, chunk.subarray(0, 1));
            wroteOneByte = true;
          }
          cb();
        },
        final(cb) {
          const err = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
          cb(err);
        }
      });
    };

    const port = 45401;
    const { mod, events } = createFaultyTransfer({ createWriteStream });
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp', conflictPolicy: 'overwrite' });

    const ok = await mod.sendTcp('127.0.0.1', port, srcPath);
    await new Promise(r => setTimeout(r, 120));
    mod.cleanup();

    // 发送端与接收端均必须判定失败，绝不能误报完成
    expect(ok).toBe(false);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    expect(events.some(e => e.ch === 'file-send-complete')).toBe(false);
    expect(events.some(e => e.ch === 'file-transfer-error' && e.data.code === 'ENOSPC')).toBe(true);
    expect(events.some(e => e.ch === 'file-send-error')).toBe(true);
    // 原文件必须字节级完好无损，.part 临时文件必须被清理
    expect(fs.readFileSync(existingPath).equals(originalContent)).toBe(true);
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);
  }, 10000);

  test('P0-1 故障注入：写盘权限不足 (EACCES) 干净失败并保留原文件', async () => {
    const saveDir = path.join(tmpDir, 'p0-1-eacces');
    fs.mkdirSync(saveDir, { recursive: true });
    const existingPath = path.join(saveDir, 'locked.bin');
    const originalContent = Buffer.from('KEEP-LOCKED-ORIGINAL');
    fs.writeFileSync(existingPath, originalContent);

    const srcPath = path.join(tmpDir, 'locked.bin');
    fs.writeFileSync(srcPath, Buffer.from('new-payload-data'));

    const createWriteStream = () => new Writable({
      write(_chunk, _enc, cb) {
        cb(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
      }
    });

    const port = 45402;
    const { mod, events } = createFaultyTransfer({ createWriteStream });
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp', conflictPolicy: 'overwrite' });

    const ok = await mod.sendTcp('127.0.0.1', port, srcPath);
    await new Promise(r => setTimeout(r, 100));
    mod.cleanup();

    expect(ok).toBe(false);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    expect(events.some(e => e.ch === 'file-transfer-error' && e.data.code === 'EACCES')).toBe(true);
    expect(fs.readFileSync(existingPath).equals(originalContent)).toBe(true);
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);
  }, 10000);

  test('P0-1 故障注入：接收确认超时 (CONFIRM_TIMEOUT) 与中途主动取消均保留原文件并清理 .part', async () => {
    const saveDir = path.join(tmpDir, 'p0-1-confirm-timeout');
    fs.mkdirSync(saveDir, { recursive: true });
    const existingPath = path.join(saveDir, 'need-confirm.bin');
    fs.writeFileSync(existingPath, 'keep-before-confirm');

    const srcPath = path.join(tmpDir, 'need-confirm.bin');
    fs.writeFileSync(srcPath, 'incoming-unconfirmed');

    const port = 45403;
    const { mod, events } = createFaultyTransfer();
    // 开启接收确认且设置 120ms 超时，但不调用 respondConfirm
    await mod.startServer({
      port, savePath: saveDir, protocol: 'tcp',
      conflictPolicy: 'overwrite', requireConfirm: true, confirmTimeoutMs: 120
    });

    const ok = await mod.sendTcp('127.0.0.1', port, srcPath);
    await new Promise(r => setTimeout(r, 120));
    mod.cleanup();

    expect(ok).toBe(false);
    expect(events.some(e => e.ch === 'file-receive-confirm-request')).toBe(true);
    expect(events.some(e => e.ch === 'file-transfer-error' && e.data.code === 'CONFIRM_TIMEOUT')).toBe(true);
    expect(events.some(e => e.ch === 'file-transfer-complete')).toBe(false);
    expect(fs.readFileSync(existingPath, 'utf8')).toBe('keep-before-confirm');
    expect(fs.readdirSync(saveDir).filter(f => f.endsWith('.part'))).toHaveLength(0);

    // 额外验证中途取消：对端故意挂起不发 ACK 时 cancelHruft() 立即中止并返回 false
    const stallSockets = new Set();
    const stallServer = net.createServer((s) => {
      stallSockets.add(s);
      s.on('close', () => stallSockets.delete(s));
    });
    await new Promise(r => stallServer.listen(0, '127.0.0.1', r));
    const stallPort = stallServer.address().port;
    const { mod: cancelMod } = createFaultyTransfer();
    const cancelSendPromise = cancelMod.sendTcp('127.0.0.1', stallPort, srcPath);
    setTimeout(() => cancelMod.cancelHruft(), 120);
    const cancelOk = await cancelSendPromise;
    cancelMod.cleanup();
    stallSockets.forEach(s => s.destroy());
    await new Promise(r => stallServer.close(r));
    expect(cancelOk).toBe(false);
  }, 10000);

  test('TCP 协议版本协商：兼容旧版 v1 元数据并拒绝不兼容的更高版本 v99', async () => {
    const saveDir = path.join(tmpDir, 'p0-proto-neg');
    fs.mkdirSync(saveDir, { recursive: true });
    const port = 45404;
    const { mod } = createFaultyTransfer();
    await mod.startServer({ port, savePath: saveDir, protocol: 'tcp' });

    const rawExchange = (metaObj, payloadBuf) => new Promise((resolve) => {
      const ackChunks = [];
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(Buffer.concat([Buffer.from(JSON.stringify(metaObj) + '\n'), core.MARKER]));
        if (payloadBuf && payloadBuf.length) sock.write(payloadBuf);
        sock.end();
      });
      sock.on('data', d => ackChunks.push(d));
      sock.on('close', () => resolve(core.parseTransferAck(Buffer.concat(ackChunks))));
    });

    // 1. 遗留 v1（无 protocolVersion 字段）正常兼容接收
    const payload = Buffer.from('legacy-v1-ok');
    const ackV1 = await rawExchange({ fileName: 'v1.txt', fileSize: payload.length }, payload);
    expect(ackV1).toMatchObject({ ok: true, protocolVersion: 2, negotiatedVersion: 1, savedBytes: payload.length });
    expect(fs.readFileSync(path.join(saveDir, 'v1.txt')).equals(payload)).toBe(true);

    // 2. 不兼容的高版本 v99 必须被明确拒绝且不落盘
    const ackV99 = await rawExchange({ fileName: 'future.bin', fileSize: 4, protocolVersion: 99 }, Buffer.from('1234'));
    expect(ackV99).toMatchObject({ ok: false, code: 'PROTOCOL_UNSUPPORTED', protocolVersion: 2 });
    expect(fs.existsSync(path.join(saveDir, 'future.bin'))).toBe(false);

    mod.cleanup();
  }, 10000);

  test('P0-2 自动化取消后立即重启：旧方案必为 CANCELLED（绝不误报 PASS），且旧事件绝不污染新运行', async () => {
    const events = [];
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const storage = createStorageModule({ dataDir: path.join(tmpDir, 'auto-p02-store') });

    // 可控延迟的模拟 Ping：支持 AbortSignal，每步耗时 250ms
    const mockPing = {
      probeOnce: (_target, _size, _bindAddr, _timeout, opts = {}) => new Promise((resolve) => {
        const signal = opts && opts.signal;
        if (signal && signal.aborted) {
          return resolve({ ok: false, status: 'cancelled', rtt: null, error: '已取消' });
        }
        const timer = setTimeout(() => {
          resolve({ ok: true, status: 'ok', rtt: 1.5, error: null });
        }, 250);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve({ ok: false, status: 'cancelled', rtt: null, error: '已取消' });
          }, { once: true });
        }
      })
    };

    const auto = createAutomationModule({
      safeSend: (ch, data) => events.push({ ch, data }),
      pingModule: mockPing,
      diagnosticsModule: {},
      throughputModule: {},
      storage,
      registerTask: rt.registerTask
    });

    const suite = {
      name: '两步可控验收',
      repeat: 1,
      steps: [
        { name: '步骤1', type: 'ping', target: '127.0.0.1', count: 1, maxAvgMs: 50, maxLossPct: 0 },
        { name: '步骤2', type: 'ping', target: '127.0.0.1', count: 1, maxAvgMs: 50, maxLossPct: 0 }
      ]
    };

    // 启动运行 A，在步骤 1 执行中立刻停止并马上启动运行 B
    const runAPromise = auto.runSuite(suite);
    await new Promise(r => setTimeout(r, 80));
    auto.stop();
    const runBPromise = auto.runSuite(suite);

    const [resA, resB] = await Promise.all([runAPromise, runBPromise]);
    auto.cleanup();

    // 旧运行 A 必须明确是 CANCELLED，绝不允许报 PASS
    expect(resA.ok).toBe(false);
    expect(resA.cancelled).toBe(true);
    expect(resA.status).toBe('cancelled');
    expect(resA.report.passed).toBe(false);
    expect(resA.report.verdict).toBe('CANCELLED');
    expect(resA.report.status).toBe('cancelled');
    expect(resA.runId).toBeTruthy();

    // 新运行 B 必须完整跑完 2/2 步并 PASS，且 runId 与 A 隔离
    expect(resB.ok).toBe(true);
    expect(resB.cancelled).toBe(false);
    expect(resB.report.passed).toBe(true);
    expect(resB.report.verdict).toBe('PASS');
    expect(resB.report.steps).toHaveLength(2);
    expect(resB.runId).not.toBe(resA.runId);

    // 验证事件时间线：一旦 runB 发出首条事件后，绝不能再出现 runA 的滞后事件
    const firstBIdx = events.findIndex(e => e.data && e.data.runId === resB.runId);
    expect(firstBIdx).toBeGreaterThanOrEqual(0);
    const lateAEvents = events.slice(firstBIdx).filter(e => e.data && e.data.runId === resA.runId);
    expect(lateAEvents).toHaveLength(0);
  }, 10000);

  test('P0-3 HTTP 跨来源自动重定向默认移除 Authorization 与 Cookie 并返回安全提示', async () => {
    let targetReceivedHeaders = null;
    const srvB = http.createServer((req, res) => {
      targetReceivedHeaders = { ...req.headers };
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('reached-B');
    });
    await new Promise(r => srvB.listen(0, '127.0.0.1', r));
    const portB = srvB.address().port;

    const srvA = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${portB}/dest` });
      res.end();
    });
    await new Promise(r => srvA.listen(0, '127.0.0.1', r));
    const portA = srvA.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: b => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency,
      registerTask: rt.registerTask
    });

    const res = await diag.httpCheck({
      url: `http://127.0.0.1:${portA}/start`,
      headers: 'Authorization: Bearer secret-jwt\nCookie: session=xyz\nX-Client: nettest',
      followRedirects: true
    });

    diag.cleanup();
    await new Promise(r => srvA.close(r));
    await new Promise(r => srvB.close(r));

    expect(res.ok).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.redirects).toHaveLength(1);
    expect(res.redirects[0].crossOrigin).toBe(true);
    expect(res.redirects[0].strippedHeaders).toEqual(expect.arrayContaining(['Authorization', 'Cookie']));
    expect(res.securityWarnings.some(w => w.includes('Authorization') && w.includes('Cookie'))).toBe(true);
    // 目标服务 B 绝不能收到原始 Authorization 或 Cookie
    expect(targetReceivedHeaders.authorization).toBeUndefined();
    expect(targetReceivedHeaders.cookie).toBeUndefined();
    expect(targetReceivedHeaders['x-client']).toBe('nettest');
  }, 10000);

  test('P1-1 HTTP 响应体超过 2 MiB 时立即结算截断结果，绝不悬挂 Promise', async () => {
    const bigSockets = new Set();
    const bigSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      // 流式写入 3 MiB 数据
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      let written = 0;
      const pump = () => {
        while (written < 3 * 1024 * 1024 && !res.destroyed) {
          written += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        if (!res.destroyed) res.end();
      };
      pump();
    });
    bigSrv.on('connection', (s) => {
      bigSockets.add(s);
      s.on('close', () => bigSockets.delete(s));
    });
    await new Promise(r => bigSrv.listen(0, '127.0.0.1', r));
    const bigPort = bigSrv.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: b => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency,
      registerTask: rt.registerTask
    });

    const t0 = Date.now();
    const res = await diag.httpCheck({
      url: `http://127.0.0.1:${bigPort}/big`,
      timeout: 500
    });
    const elapsed = Date.now() - t0;

    diag.cleanup();
    bigSockets.forEach(s => s.destroy());
    await new Promise(r => bigSrv.close(r));

    expect(elapsed).toBeLessThan(1500);
    expect(res.ok).toBe(true);
    expect(res.bodyLimitExceeded).toBe(true);
    expect(res.bodyTruncated).toBe(true);
    expect(res.bodyPreview.length).toBeLessThanOrEqual(65536);
    expect(String(res.bodyTruncateReason || '')).toContain('2 MiB');
  }, 10000);

  const isWinPlat = process.platform === 'win32';
  const platformIperfV171 = path.resolve(__dirname, '..', 'bin', isWinPlat ? 'windows' : 'linux', isWinPlat ? 'iperf2.exe' : 'iperf2');
  const iperfTest = ((process.platform === 'linux' || isWinPlat) && fs.existsSync(platformIperfV171)) ? test : test.skip;
  iperfTest('P1-2 「全部停止」可立即终止后台自动化 (emitUi:false) iPerf，且正常压测正确区分样本与官方汇总', async () => {
    const events = [];
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const tp = createThroughputModule({
      isWin: rt.isWin,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: rt.decodeOutput,
      getIperfPath: rt.getIperfPath,
      diagnoseIperf: rt.diagnoseIperf,
      registerTask: rt.registerTask
    });

    const port = 45410;
    await tp.startServer({ port, protocol: 'tcp', version: 'iperf2', bindAddress: '127.0.0.1' });
    await new Promise(r => setTimeout(r, 250));

    // 1. P1-2 验证：启动 5 秒后台 headless iPerf (emitUi:false)，300ms 后触发统一清理 cancelAllTasks()
    const t0 = Date.now();
    const bgPromise = tp.runClientOnce({
      ip: '127.0.0.1', port, protocol: 'tcp', duration: 5, version: 'iperf2'
    }, { emitUi: false });

    await new Promise(r => setTimeout(r, 300));
    expect(tp.getActiveClientCount()).toBe(1);
    rt.cancelAllTasks();
    const bgRes = await bgPromise;
    const stopElapsed = Date.now() - t0;

    expect(bgRes.ok).toBe(false);
    expect(bgRes.cancelled).toBe(true);
    expect(stopElapsed).toBeLessThan(2000);
    expect(tp.getActiveClientCount()).toBe(0);
    // headless 运行不应向 UI 泄漏 tp-metrics
    expect(events.filter(e => e.ch === 'tp-metrics')).toHaveLength(0);

    // 2. 测量口径验证：2 秒真实回环压测，校验返回官方汇总口径而非混合平均
    const okRes = await tp.runClientOnce({
      ip: '127.0.0.1', port, protocol: 'tcp', duration: 2, version: 'iperf2'
    }, { emitUi: false });

    tp.cleanup();
    await new Promise(r => setTimeout(r, 350));
    expect(okRes.ok).toBe(true);
    expect(okRes.avgMbps).toBeGreaterThan(0);
    expect(okRes.peakMbps).toBeGreaterThan(0);
    expect(['summary', 'intervals']).toContain(okRes.metricSource);
  }, 20000);

  test('Socket 调试区分 TCP 接收块数 (chunk) 与 UDP 数据报数 (datagram)', async () => {
    const tcpEvents = [];
    const srv = createSocketDebugModule({ safeSend: (ch, d) => tcpEvents.push({ ch, d }) });
    const cli = createSocketDebugModule({ safeSend: () => {} });
    const port = 45415;
    await srv.start({ mode: 'tcp-server', port, localAddress: '127.0.0.1' });
    await cli.start({ mode: 'tcp-client', host: '127.0.0.1', port });
    await new Promise(r => setTimeout(r, 50));
    await cli.send({ payload: 'PING', format: 'utf8' });
    await new Promise(r => setTimeout(r, 50));
    cli.cleanup();
    srv.cleanup();

    const tcpStat = [...tcpEvents].reverse().find(e => e.ch === 'sock:stats' && e.d.rxBytes > 0);
    expect(tcpStat).toBeDefined();
    expect(tcpStat.d.unitType).toBe('chunk');
    expect(tcpStat.d.rxChunks).toBeGreaterThanOrEqual(1);

    const udpEvents = [];
    const udpRecv = createSocketDebugModule({ safeSend: (ch, d) => udpEvents.push({ ch, d }) });
    const udpSend = createSocketDebugModule({ safeSend: () => {} });
    const b1 = await udpRecv.start({ mode: 'udp', localAddress: '127.0.0.1', localPort: 0 });
    await udpSend.start({ mode: 'udp', localAddress: '127.0.0.1', localPort: 0 });
    await udpSend.send({ payload: 'UDP', format: 'utf8', udpHost: '127.0.0.1', udpPort: b1.boundPort });
    await new Promise(r => setTimeout(r, 50));
    udpSend.cleanup();
    udpRecv.cleanup();

    const udpStat = [...udpEvents].reverse().find(e => e.ch === 'sock:stats' && e.d.rxBytes > 0);
    expect(udpStat).toBeDefined();
    expect(udpStat.d.unitType).toBe('datagram');
  }, 10000);
});

describe('v1.7.2 四轮复审专项回归矩阵 (P0-1 / P0-2 / P1-1 / P1-2 / P1-3 / P2)', () => {
  const http = require('http');
  const { createStorageModule } = require('../lib/main/storage');
  const { createDiagnosticsModule } = require('../lib/main/diagnostics');
  const { createAutomationModule } = require('../lib/main/automation');
  const { createThroughputModule } = require('../lib/main/throughput');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-v172-'));
  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  const isWinPlat172 = process.platform === 'win32';
  const platformIperf172 = path.resolve(__dirname, '..', 'bin', isWinPlat172 ? 'windows' : 'linux', isWinPlat172 ? 'iperf2.exe' : 'iperf2');
  const iperfTest = ((process.platform === 'linux' || isWinPlat172) && fs.existsSync(platformIperf172)) ? test : test.skip;

  iperfTest('P0-1 双向 iPerf 反向端口冲突失败必须判 FAIL；使用独立 -L 端口双向并行成功返回完整 TX 与 RX 聚合', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const tp = createThroughputModule({
      isWin: rt.isWin,
      safeSend: () => {},
      decodeOutput: rt.decodeOutput,
      getIperfPath: rt.getIperfPath,
      diagnoseIperf: rt.diagnoseIperf,
      registerTask: rt.registerTask
    });

    const srvPort = 45501;
    await tp.startServer({ port: srvPort, protocol: 'tcp', version: 'iperf2', bindAddress: '127.0.0.1' });
    await new Promise(r => setTimeout(r, 250));

    // Case A: 回环不指定 -L，反向监听同端口触发冲突或无法建立反向连接，即使退出码 0 也必须判 FAIL
    const failRes = await tp.runClientOnce({
      ip: '127.0.0.1', port: srvPort, protocol: 'tcp', duration: 2, bidirMode: 'dual', version: 'iperf2'
    }, { emitUi: false });

    expect(failRes.ok).toBe(false);
    expect(failRes.status).toBe('failed');
    expect(failRes.rxAvgMbps).toBeNull();
    expect(failRes.missingDirections).toContain('RX');
    expect(String(failRes.error || '')).toContain('双向测试失败');

    // Case B: 指定独立反向监听端口 -L + 2 并行流双向，TX 与 RX 必须全部有效且各自按双流聚合
    const okRes = await tp.runClientOnce({
      ip: '127.0.0.1', port: srvPort, protocol: 'tcp', duration: 2, parallel: 2, bidirMode: 'dual', listenPort: 45502, version: 'iperf2'
    }, { emitUi: false });

    tp.cleanup();
    await new Promise(r => setTimeout(r, 350));

    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe('completed');
    expect(okRes.txAvgMbps).toBeGreaterThan(0);
    expect(okRes.rxAvgMbps).toBeGreaterThan(0);
    expect(okRes.txStreamCount).toBe(2);
    expect(okRes.rxStreamCount).toBe(2);
    expect(okRes.missingDirections).toHaveLength(0);
    if (okRes.sumAvgMbps) {
      // TX + RX 应与双向总 SUM 在合理误差内一致（防止单流覆盖）
      const ratio = (okRes.txAvgMbps + okRes.rxAvgMbps) / okRes.sumAvgMbps;
      expect(ratio).toBeGreaterThan(0.8);
      expect(ratio).toBeLessThan(1.2);
    }
  }, 25000);

  iperfTest('P1-1 后台 1 秒 iPerf 与前台 2 秒 UI iPerf 并发运行，绝不卡死前台 UI 状态', async () => {
    const events = [];
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const tp = createThroughputModule({
      isWin: rt.isWin,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: rt.decodeOutput,
      getIperfPath: rt.getIperfPath,
      diagnoseIperf: rt.diagnoseIperf,
      registerTask: rt.registerTask
    });

    const srvPort = 45505;
    await tp.startServer({ port: srvPort, protocol: 'tcp', version: 'iperf2', bindAddress: '127.0.0.1' });
    await new Promise(r => setTimeout(r, 250));

    // 启动前台 2 秒测速，150ms 后并发启动后台 1 秒测速
    const fgPromise = tp.runClientOnce({
      ip: '127.0.0.1', port: srvPort, protocol: 'tcp', duration: 2, version: 'iperf2'
    }, { emitUi: true });

    await new Promise(r => setTimeout(r, 150));
    const bgPromise = tp.runClientOnce({
      ip: '127.0.0.1', port: srvPort, protocol: 'tcp', duration: 1, version: 'iperf2'
    }, { emitUi: false });

    const [fgRes, bgRes] = await Promise.all([fgPromise, bgPromise]);
    tp.cleanup();
    await new Promise(r => setTimeout(r, 350));

    expect(fgRes.ok).toBe(true);
    expect(bgRes.ok).toBe(true);
    expect(fgRes.taskId).toMatch(/^ui-/);
    expect(bgRes.taskId).toMatch(/^bg-/);

    const statusEvents = events.filter(e => e.ch === 'tp-client-status').map(e => e.data);
    const startEv = statusEvents.find(s => s.running === true);
    const endEv = statusEvents.find(s => s.running === false && s.runId === startEv.runId);
    expect(startEv).toBeDefined();
    expect(endEv).toBeDefined();
    expect(endEv.status).toBe('completed');
    expect(endEv.summary.ok).toBe(true);
  }, 20000);

  iperfTest('P1-2 多流 TX 汇总统计优先使用官方 SUM，绝不退化为最后一条单流速率', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const tp = createThroughputModule({
      isWin: rt.isWin,
      safeSend: () => {},
      decodeOutput: rt.decodeOutput,
      getIperfPath: rt.getIperfPath,
      diagnoseIperf: rt.diagnoseIperf,
      registerTask: rt.registerTask
    });

    const srvPort = 45506;
    await tp.startServer({ port: srvPort, protocol: 'tcp', version: 'iperf2', bindAddress: '127.0.0.1' });
    await new Promise(r => setTimeout(r, 250));

    const res = await tp.runClientOnce({
      ip: '127.0.0.1', port: srvPort, protocol: 'tcp', duration: 2, parallel: 2, version: 'iperf2'
    }, { emitUi: false });

    tp.cleanup();
    await new Promise(r => setTimeout(r, 350));

    expect(res.ok).toBe(true);
    expect(res.txStreamCount).toBe(2);
    expect(res.sumAvgMbps).toBeGreaterThan(0);
    // 单向多流：txAvgMbps 必须严格等于官方汇总 sumAvgMbps，而不是最后一条流的值
    expect(res.txAvgMbps).toBe(res.sumAvgMbps);
    expect(res.avgMbps).toBe(res.sumAvgMbps);
    expect(res.txPeakMbps).toBeGreaterThan(0);
  }, 20000);

  test('P0-2 自动化端口关闭验收：非法主机名判 FAIL，超时/过滤/DNS 失败判 UNKNOWN（绝不假 PASS），仅真实 ECONNREFUSED 判 PASS', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const storage = createStorageModule({ dataDir: path.join(tmpDir, 'auto-p02-v172') });
    const realDiag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: b => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency,
      registerTask: rt.registerTask
    });

    // 准备本机真实关闭端口与真实开放端口
    const openSrv = net.createServer();
    await new Promise(r => openSrv.listen(0, '127.0.0.1', r));
    const openPort = openSrv.address().port;

    const tempSrv = net.createServer();
    await new Promise(r => tempSrv.listen(0, '127.0.0.1', r));
    const closedPort = tempSrv.address().port;
    await new Promise(r => tempSrv.close(r));

    const autoReal = createAutomationModule({
      safeSend: () => {},
      pingModule: {},
      diagnosticsModule: realDiag,
      throughputModule: {},
      storage,
      registerTask: rt.registerTask
    });

    // 1. 非法目标 'invalid hostname !' 期望关闭 -> 必为 FAIL，绝不能假通过
    const invalidRes = await autoReal.runSuite({
      name: '非法主机关闭验收',
      repeat: 1,
      steps: [{ name: '非法主机端口关闭', type: 'port', target: 'invalid hostname !', port: 80, expectOpen: false }]
    });
    expect(invalidRes.report.passed).toBe(false);
    expect(invalidRes.report.verdict).toBe('FAIL');
    expect(invalidRes.report.steps[0]).toMatchObject({ passed: false, verdict: 'FAIL', actualStatus: 'invalid_target' });

    // 2. 真实本机关闭端口 (ECONNREFUSED) 期望关闭 -> 必为 PASS
    const closedRes = await autoReal.runSuite({
      name: '真实关闭端口验收',
      repeat: 1,
      steps: [{ name: '关闭端口验证', type: 'port', target: '127.0.0.1', port: closedPort, expectOpen: false }]
    });
    expect(closedRes.report.passed).toBe(true);
    expect(closedRes.report.verdict).toBe('PASS');
    expect(closedRes.report.steps[0]).toMatchObject({ passed: true, verdict: 'PASS', actualStatus: 'closed' });

    // 3. 真实本机开放端口期望关闭 -> 必为 FAIL
    const openRes = await autoReal.runSuite({
      name: '开放端口误检关闭',
      repeat: 1,
      steps: [{ name: '开放端口非关闭', type: 'port', target: '127.0.0.1', port: openPort, expectOpen: false }]
    });
    expect(openRes.report.passed).toBe(false);
    expect(openRes.report.steps[0]).toMatchObject({ passed: false, verdict: 'FAIL', actualStatus: 'open' });

    // 4. 超时 / 过滤 / DNS 失败期望关闭 -> 必为 UNKNOWN（passed=false），绝不假 PASS
    const mockStatuses = ['timeout', 'filtered', 'dns_error'];
    let idx = 0;
    const autoMock = createAutomationModule({
      safeSend: () => {},
      pingModule: {},
      diagnosticsModule: {
        probeTcpPortOnce: async () => ({ port: 80, service: 'HTTP', status: mockStatuses[idx++], latencyMs: null })
      },
      throughputModule: {},
      storage,
      registerTask: rt.registerTask
    });
    const unkRes = await autoMock.runSuite({
      name: '不确定网络状态关闭验收',
      repeat: 1,
      steps: [
        { name: '超时端口', type: 'port', target: '198.51.100.1', port: 80, expectOpen: false },
        { name: '过滤端口', type: 'port', target: '198.51.100.2', port: 80, expectOpen: false },
        { name: 'DNS失败', type: 'port', target: 'nonexistent.invalid', port: 80, expectOpen: false }
      ]
    });
    expect(unkRes.report.passed).toBe(false);
    expect(unkRes.report.verdict).toBe('FAIL');
    expect(unkRes.report.steps.every(s => s.passed === false && s.verdict === 'UNKNOWN' && s.status === 'unknown')).toBe(true);

    autoReal.cleanup();
    autoMock.cleanup();
    realDiag.cleanup();
    await new Promise(r => openSrv.close(r));
  }, 15000);

  test('P1-3 「全部停止」可完整取消分层诊断：中止网关 Ping 后不再执行目标 Ping 与 TCP 探测，返回 CANCELLED', async () => {
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: b => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency,
      registerTask: rt.registerTask
    });

    const pingCalls = [];
    const mockSystem = {
      getInterfaces: () => [{ name: 'eth0', ip: '192.168.1.10' }],
      getRoutingTable: async () => ({ defaultGateway: { gateway: '192.168.1.1', iface: 'eth0' }, routes: [] })
    };
    const mockPing = {
      probeOnce: (target, _size, _bind, _timeout, opts = {}) => new Promise((resolve) => {
        pingCalls.push(target);
        const signal = opts && opts.signal;
        if (signal && signal.aborted) {
          return resolve({ ok: false, status: 'cancelled', rtt: null, error: '已取消' });
        }
        const timer = setTimeout(() => {
          resolve({ ok: true, status: 'ok', rtt: 2.0, error: null });
        }, 400);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve({ ok: false, status: 'cancelled', rtt: null, error: '已取消' });
          }, { once: true });
        }
      })
    };

    const t0 = Date.now();
    const diagPromise = diag.runLayeredDiagnosis(
      { target: '127.0.0.1', port: 443 },
      { systemModule: mockSystem, pingModule: mockPing }
    );

    await new Promise(r => setTimeout(r, 80));
    rt.cancelAllTasks();
    const res = await diagPromise;
    const elapsed = Date.now() - t0;

    diag.cleanup();

    expect(elapsed).toBeLessThan(350);
    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe('cancelled');
    expect(res.verdict).toBe('CANCELLED');
    expect(res.passed).toBe(false);
    // 取消发生在网关 Ping 阶段，绝不能继续执行目标主机 Ping 或 TCP 端口探测
    expect(pingCalls).toEqual(['192.168.1.1']);
    expect(res.steps.some(s => s.layer.includes('目标主机 ICMP') || s.layer.includes('目标 TCP 端口'))).toBe(false);
  }, 10000);

  test('P2 HTTP 无限 302 循环重定向超过 5 跳必须返回 ok=false 且 code=REDIRECT_LIMIT；恰好 5 跳抵达 200 仍正常通过', async () => {
    const loopSrv = http.createServer((req, res) => {
      if (req.url.startsWith('/loop')) {
        res.writeHead(302, { Location: '/loop' });
        return res.end();
      }
      const m = req.url.match(/^\/step\/(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n < 5) {
          res.writeHead(302, { Location: `/step/${n + 1}` });
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('reached-after-5-hops');
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(r => loopSrv.listen(0, '127.0.0.1', r));
    const port = loopSrv.address().port;

    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const diag = createDiagnosticsModule({
      safeSend: () => {},
      decodeOutput: b => b.toString('utf8'),
      runWithConcurrency: rt.runWithConcurrency,
      registerTask: rt.registerTask
    });

    // 1. 无限 302 循环：第 5 次跳转后仍是 302 -> 明确返回 REDIRECT_LIMIT
    const loopRes = await diag.httpCheck({ url: `http://127.0.0.1:${port}/loop`, followRedirects: true });
    expect(loopRes.ok).toBe(false);
    expect(loopRes.code).toBe('REDIRECT_LIMIT');
    expect(loopRes.redirects).toHaveLength(5);
    expect(String(loopRes.error || '')).toContain('REDIRECT_LIMIT');

    // 2. 合法 5 跳（0->1->2->3->4->5 返回 200）：应正常成功
    const okFiveRes = await diag.httpCheck({ url: `http://127.0.0.1:${port}/step/0`, followRedirects: true });
    expect(okFiveRes.ok).toBe(true);
    expect(okFiveRes.statusCode).toBe(200);
    expect(okFiveRes.redirects).toHaveLength(5);

    diag.cleanup();
    await new Promise(r => loopSrv.close(r));
  }, 10000);
});

describe('v1.7.3 Windows/跨平台 iPerf2 服务端启动与 NTSTATUS 诊断回归', () => {
  const { createThroughputModule } = require('../lib/main/throughput');

  test('formatNativeExitCode 准确识别 Windows 缺 DLL (0xC0000135) 等 NTSTATUS 退出码（含无符号与有符号形式）', () => {
    expect(core.formatNativeExitCode(0xC0000135)).toContain('0xC0000135');
    expect(core.formatNativeExitCode(-1073741515)).toContain('0xC0000135');
    expect(core.formatNativeExitCode(-1073741515)).toContain('DLL');
    expect(core.formatNativeExitCode(0xC000007B)).toContain('0xC000007B');
    expect(core.formatNativeExitCode(0xC0000142)).toContain('0xC0000142');
    expect(core.formatNativeExitCode(0xC0000005)).toContain('0xC0000005');
    expect(core.formatNativeExitCode(1)).toBe('退出码 1');
    expect(core.formatNativeExitCode(0)).toBe('');
  });

  const isWinPlat173 = process.platform === 'win32';
  const platformIperf173 = path.resolve(__dirname, '..', 'bin', isWinPlat173 ? 'windows' : 'linux', isWinPlat173 ? 'iperf2.exe' : 'iperf2');
  const iperfTest173 = ((process.platform === 'linux' || isWinPlat173) && fs.existsSync(platformIperf173)) ? test : test.skip;

  iperfTest173('startServer 真实启动 TCP 与 UDP iPerf2 服务端、接收客户端测速，并正确处理无效绑定地址失败', async () => {
    const events = [];
    const rt = createRuntime({ app: { isPackaged: false }, mainWindowRef: { current: null } });
    const tp = createThroughputModule({
      isWin: rt.isWin,
      safeSend: (ch, data) => events.push({ ch, data }),
      decodeOutput: rt.decodeOutput,
      getIperfPath: rt.getIperfPath,
      diagnoseIperf: rt.diagnoseIperf,
      registerTask: rt.registerTask
    });

    try {
      // 1. TCP 服务端启动 -> 客户端真实压测 -> 手动停止
      const tcpPort = 45601;
      const tcpMsg = await tp.startServer({ port: tcpPort, protocol: 'tcp', version: 'iperf2', bindAddress: '127.0.0.1' });
      expect(tcpMsg).toContain('✅');
      expect(tcpMsg).toContain(String(tcpPort));
      expect(events.some(e => e.ch === 'tp-server-status' && e.data.running === true && e.data.status === 'running')).toBe(true);

      const tcpClientRes = await tp.runClientOnce({
        ip: '127.0.0.1', port: tcpPort, protocol: 'tcp', duration: 1, version: 'iperf2'
      }, { emitUi: false });
      expect(tcpClientRes.ok).toBe(true);
      expect(tcpClientRes.avgMbps).toBeGreaterThan(0);

      tp.stopServer();
      expect(events.some(e => e.ch === 'tp-server-status' && e.data.running === false && e.data.status === 'stopped')).toBe(true);

      // 2. UDP 服务端启动 -> UDP 客户端真实压测
      const udpPort = 45602;
      const udpMsg = await tp.startServer({ port: udpPort, protocol: 'udp', version: 'iperf2', bindAddress: '127.0.0.1' });
      expect(udpMsg).toContain('✅');
      expect(udpMsg).toContain('UDP');

      const udpClientRes = await tp.runClientOnce({
        ip: '127.0.0.1', port: udpPort, protocol: 'udp', bandwidth: 10, duration: 1, version: 'iperf2'
      }, { emitUi: false });
      expect(udpClientRes.ok).toBe(true);
      expect(udpClientRes.avgMbps).toBeGreaterThan(0);
      tp.stopServer();

      // 3. 绑定不可分配地址 -> 服务端必须立即明确报失败，绝不假成功
      events.length = 0;
      const badMsg = await tp.startServer({ port: 45603, protocol: 'tcp', version: 'iperf2', bindAddress: '203.0.113.254' });
      expect(badMsg).toContain('❌');
      expect(events.some(e => e.ch === 'tp-server-status' && e.data.running === false && e.data.status === 'failed')).toBe(true);
    } finally {
      tp.cleanup();
      await new Promise(r => setTimeout(r, 250));
    }
  }, 25000);
});




