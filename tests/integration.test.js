'use strict';
/** 端到端集成测试：不依赖 Electron，直接跑真实的二进制与真实的 TCP 传输。 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const {spawn, spawnSync} = require('child_process');
const c = require('../lib/core');

const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-test-'));

function listenServer(port) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const server = net.createServer(socket => {
      const parser = c.createMetadataParser();
      let name = null, size = 0, got = 0;
      socket.on('data', chunk => {
        let payload = chunk;
        if (!parser.done) {
          try { payload = parser.push(chunk); } catch (e) { socket.destroy(); reject(e); return; }
          if (!parser.done) return;
          name = parser.meta.fileName;
          size = parser.meta.fileSize;
        }
        got += payload.length;
        if (payload.length) chunks.push(payload);
        if (parser.done && size > 0 && got >= size) {
          socket.end();
          server.close();
          resolve({name, size, data: Buffer.concat(chunks)});
        }
      });
      socket.on('error', reject);
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1');
  });
}

afterAll(() => {
  try { fs.rmSync(tmp, {recursive: true, force: true}); } catch (_) {}
});

describe('TCP 文件传输（真实 socket，二进制完整性）', () => {
  test('256KB 随机二进制 + 中文名，元数据标记跨 chunk 拆分后字节完全一致', async () => {
    const payload = crypto.randomBytes(256 * 1024);
    const fileName = '测试 文件 №1.bin';
    const port = 45201;
    const pending = listenServer(port);
    await new Promise(r => setTimeout(r, 30));
    const meta = c.createMetadata(fileName, payload.length);
    const full = Buffer.concat([meta, payload]);
    const socket = net.connect(port, '127.0.0.1', () => {
      const cut = meta.length - 5;
      socket.write(full.subarray(0, cut));
      setTimeout(() => socket.write(full.subarray(cut, cut + 13)), 5);
      setTimeout(() => socket.write(full.subarray(cut + 13)), 10);
    });
    const result = await pending;
    expect(result.name).toBe(fileName);
    expect(result.size).toBe(payload.length);
    expect(result.data.equals(payload)).toBe(true);
    socket.destroy();
  }, 15000);

  test('逐字节喂入也不损坏含非法 UTF-8 字节的载荷', async () => {
    const payload = Buffer.concat([Buffer.from([0xc3, 0x28, 0xff, 0x00, 0x80, 0xfe]), crypto.randomBytes(4096)]);
    const port = 45204;
    const pending = listenServer(port);
    await new Promise(r => setTimeout(r, 30));
    const full = Buffer.concat([c.createMetadata('bin.dat', payload.length), payload]);
    const socket = net.connect(port, '127.0.0.1');
    let i = 0;
    const sendNext = () => {
      if (i >= full.length) return;
      socket.write(full.subarray(i, i + 1)); i++; setImmediate(sendNext);
    };
    socket.on('connect', sendNext);
    const result = await pending;
    expect(result.data.equals(payload)).toBe(true);
    socket.destroy();
  }, 20000);

  test('恶意文件名经端到端链路仍被限制在安全文件名内', async () => {
    const payload = Buffer.from([1, 2, 3]);
    const raw = Buffer.concat([
      Buffer.from(JSON.stringify({fileName: '../../../etc/evil.sh', fileSize: 3}) + '\n'),
      c.MARKER, Buffer.from('\n'), payload
    ]);
    const port = 45202;
    const pending = listenServer(port);
    await new Promise(r => setTimeout(r, 30));
    const socket = net.connect(port, '127.0.0.1', () => socket.write(raw));
    const result = await pending;
    expect(result.name).not.toContain('/');
    expect(result.name).not.toContain('..');
    expect(result.data.equals(payload)).toBe(true);
    socket.destroy();
  }, 15000);
});

/**
 * 轻量 PE/PE32+ 导入表解析器（纯 Buffer，跨平台可运行）：
 * 用于静态审计 bin/windows/*.exe 导入的 DLL，杜绝误打入依赖 Cygwin/MinGW 外部 DLL 的可执行文件。
 */
function parsePeImportedDlls(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 0x40 || buf.toString('ascii', 0, 2) !== 'MZ') {
    throw new Error(`非有效 MZ 可执行文件: ${filePath}`);
  }
  const peOff = buf.readUInt32LE(0x3C);
  if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') {
    throw new Error(`非有效 PE 头: ${filePath}`);
  }
  const numSections = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const optOff = peOff + 24;
  const magic = buf.readUInt16LE(optOff);
  const isPe64 = magic === 0x20B;
  const dataDirOff = optOff + (isPe64 ? 112 : 96);
  const importRva = buf.readUInt32LE(dataDirOff + 8);
  if (!importRva) return { isPe64, dlls: [] };

  const secOff = optOff + optSize;
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const o = secOff + i * 40;
    sections.push({
      vsize: buf.readUInt32LE(o + 8),
      vaddr: buf.readUInt32LE(o + 12),
      rawSize: buf.readUInt32LE(o + 16),
      rawPtr: buf.readUInt32LE(o + 20)
    });
  }
  const rvaToOff = (rva) => {
    for (const s of sections) {
      const span = Math.max(s.vsize, s.rawSize);
      if (rva >= s.vaddr && rva < s.vaddr + span) return s.rawPtr + (rva - s.vaddr);
    }
    return null;
  };
  const readCString = (off) => {
    let end = off;
    while (end < buf.length && buf[end] !== 0) end++;
    return buf.toString('ascii', off, end);
  };

  const dlls = [];
  let descOff = rvaToOff(importRva);
  while (descOff !== null && descOff + 20 <= buf.length) {
    const nameRva = buf.readUInt32LE(descOff + 12);
    if (!nameRva) break;
    const nameOff = rvaToOff(nameRva);
    if (nameOff !== null) dlls.push(readCString(nameOff));
    descOff += 20;
  }
  return { isPe64, dlls };
}

describe('Windows 随包二进制 PE 依赖静态审计（跨平台执行）', () => {
  const winDir = path.join(root, 'bin', 'windows');
  const BUILTIN_WIN_DLL_RE = /^(kernel32|ws2_32|advapi32|user32|shell32|ole32|msvcrt|ucrtbase|ntdll|bcrypt|crypt32|iphlpapi|secur32|shlwapi|rpcrt4|api-ms-win-[\w-]+)\.dll$/i;

  test('bin/windows/iperf2.exe 为 64 位原生 PE 且零 Cygwin / MinGW 外部 DLL 依赖', () => {
    const exe = path.join(winDir, 'iperf2.exe');
    expect(fs.existsSync(exe)).toBe(true);
    const { isPe64, dlls } = parsePeImportedDlls(exe);
    expect(isPe64).toBe(true);
    expect(dlls.length).toBeGreaterThan(0);
    // 严禁任何 cygwin / cyggcc / cygstdc++ / libgcc / libstdc++ / libwinpthread 外部 DLL
    const externalDlls = dlls.filter(d => !BUILTIN_WIN_DLL_RE.test(d));
    expect(externalDlls).toEqual([]);
  });

  test('bin/windows/hruft.exe 所有非系统 DLL 均已随包附带在 bin/windows/ 目录', () => {
    const exe = path.join(winDir, 'hruft.exe');
    expect(fs.existsSync(exe)).toBe(true);
    const { isPe64, dlls } = parsePeImportedDlls(exe);
    expect(isPe64).toBe(true);
    const missingBundled = dlls
      .filter(d => !BUILTIN_WIN_DLL_RE.test(d))
      .filter(d => !fs.existsSync(path.join(winDir, d)));
    expect(missingBundled).toEqual([]);
  });
});

describe('随包二进制可用性（Linux 与 Windows 均真机实测）', () => {
  const isWin = process.platform === 'win32';
  const isLinux = process.platform === 'linux';
  const isSupportedHost = isLinux || isWin;
  const expectBinaries = process.env.NTT_EXPECT_PLATFORM_BINARIES !== '0' && isSupportedHost;
  const maybeTest = expectBinaries ? test : test.skip;
  const binFolder = isWin ? 'windows' : 'linux';
  const hruftBin = path.join(root, 'bin', binFolder, isWin ? 'hruft.exe' : 'hruft');
  const iperfBin = path.join(root, 'bin', binFolder, isWin ? 'iperf2.exe' : 'iperf2');

  const killChild = (child) => {
    try {
      if (isWin) child.kill();
      else child.kill('SIGKILL');
    } catch (_) {}
  };

  maybeTest('HRUFT 二进制可执行，用法里列出 --fast-start，版本为 4.1.0', done => {
    if (!fs.existsSync(hruftBin)) return done(new Error(`缺少随包 HRUFT 二进制: ${hruftBin}`));
    if (!isWin) fs.chmodSync(hruftBin, 0o755);
    const child = spawn(hruftBin, [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: path.dirname(hruftBin),
      windowsHide: true
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', () => {
      expect(out).toMatch(/HRUFT Pro 4\.1\.0/);
      expect(out).toMatch(/hruft send/);
      expect(out).toMatch(/--fast-start/);
      done();
    });
    child.on('error', done);
  }, 10000);

  maybeTest('HRUFT 二进制真正接受 --fast-start（不是只测参数数组）', done => {
    if (!fs.existsSync(hruftBin)) return done(new Error(`缺少随包 HRUFT 二进制: ${hruftBin}`));
    const payload = path.join(os.tmpdir(), 'ntt-faststart-probe.bin');
    fs.writeFileSync(payload, 'x');
    // 连一个没人监听的端口：参数被接受时进入连接流程并超时/拒绝；
    // 参数不被接受时立刻打印 "Unknown option" 并退出码非 0。
    const child = spawn(hruftBin, ['send', '127.0.0.1', '45997', payload, '--fast-start'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: path.dirname(hruftBin),
      windowsHide: true
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', () => {
      fs.rmSync(payload, {force: true});
      expect(out).not.toMatch(/Unknown option/);
      expect(out).toMatch(/Connecting to|Connect failed|INFO|ERROR/);
      done();
    });
    child.on('error', done);
  }, 15000);

  maybeTest('当前平台 iPerf2 二进制可执行并报告版本 2.x', done => {
    if (!fs.existsSync(iperfBin)) return done(new Error(`缺少随包 iPerf2 二进制: ${iperfBin}`));
    if (!isWin) fs.chmodSync(iperfBin, 0o755);
    const child = spawn(iperfBin, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: path.dirname(iperfBin),
      windowsHide: true
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', (code) => {
      expect(code).toBe(0);
      expect(out).toMatch(/iperf version 2/);
      done();
    });
    child.on('error', done);
  }, 10000);

  maybeTest('iPerf2 本机服务端/客户端真实跑一轮并解析出速率', done => {
    if (!fs.existsSync(iperfBin)) return done(new Error(`缺少随包 iPerf2 二进制: ${iperfBin}`));
    const port = 45203;
    const server = spawn(iperfBin, c.iperfServerArgs(port, 'tcp', 'iperf2', { bindAddress: '127.0.0.1' }), {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: path.dirname(iperfBin),
      windowsHide: true
    });
    server.unref();
    let serverOut = '';
    let clientStarted = false;
    let finished = false;
    const finish = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(fallbackTimer);
      killChild(server);
      done(err);
    };

    const runClient = () => {
      if (clientStarted || finished) return;
      clientStarted = true;
      let clientOut = '';
      const client = spawn(iperfBin, c.iperfClientArgs({
        ip: '127.0.0.1', port, protocol: 'tcp', duration: 1, version: 'iperf2'
      }), {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: path.dirname(iperfBin),
        windowsHide: true
      });
      client.stdout.on('data', d => clientOut += d);
      client.stderr.on('data', d => clientOut += d);
      client.on('close', (code) => {
        try {
          expect(code).toBe(0);
          const speeds = clientOut.split(/\r?\n/).map(l => c.parseIperfLine(l).speed).filter(v => v !== null);
          expect(speeds.length).toBeGreaterThan(0);
          expect(speeds.some(v => v > 0)).toBe(true);
          finish();
        } catch (err) {
          finish(err);
        }
      });
      client.on('error', finish);
    };

    server.stdout.on('data', d => {
      serverOut += d.toString();
      if (/Server listening/i.test(serverOut)) runClient();
    });
    server.stderr.on('data', d => { serverOut += d.toString(); });
    server.on('error', finish);
    server.on('close', (code) => {
      if (!clientStarted && !finished) {
        finish(new Error(`iPerf2 服务端启动前即退出 (code=${code}): ${serverOut}`));
      }
    });
    const fallbackTimer = setTimeout(runClient, 450);
  }, 20000);

  // Windows exe 在有 wine 的 Linux 构建机上也可额外验证；CI 的 Windows runner 直接原生跑上面的真机测试
  const wineAvailable = isLinux && spawnSync('which', ['wine'], {encoding: 'utf8'}).status === 0;
  const wineTest = wineAvailable ? test : test.skip;
  wineTest('Windows HRUFT exe 在 wine 下能启动并接受 --fast-start', done => {
    const exe = path.join(root, 'bin', 'windows', 'hruft.exe');
    for (const dll of ['libc++.dll', 'libunwind.dll', 'libwinpthread-1.dll']) {
      if (!fs.existsSync(path.join(root, 'bin', 'windows', dll))) return done(new Error('缺少 ' + dll));
    }
    const payload = path.join(os.tmpdir(), 'ntt-win-probe.bin');
    fs.writeFileSync(payload, 'x');
    const child = spawn('wine', [exe, 'send', '127.0.0.1', '45996', 'Z:' + payload.replace(/\//g, '\\'), '--fast-start'], {
      stdio: ['ignore', 'pipe', 'pipe'], cwd: path.join(root, 'bin', 'windows')
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', () => {
      fs.rmSync(payload, {force: true});
      expect(out).not.toMatch(/Unknown option/);
      expect(out).toMatch(/HRUFT Pro|Connecting to|Connect failed|INFO|ERROR/);
      done();
    });
    child.on('error', done);
  }, 20000);
});
