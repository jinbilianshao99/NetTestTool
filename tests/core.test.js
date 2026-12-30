'use strict';
const c = require('../lib/core');

describe('参数校验与输入白名单', () => {
  test('IPv4 合法/非法边界', () => {
    expect(c.isValidIPv4('192.168.1.1')).toBe(true);
    expect(c.isValidIPv4('0.0.0.0')).toBe(true);
    expect(c.isValidIPv4('255.255.255.255')).toBe(true);
    expect(c.isValidIPv4('256.1.1.1')).toBe(false);
    expect(c.isValidIPv4('01.1.1.1')).toBe(false);
    expect(c.isValidIPv4('1.1.1')).toBe(false);
    expect(c.isValidIPv4('1.1.1.1; rm -rf /')).toBe(false);
  });

  test('主机名拒绝 shell 元字符与超长输入', () => {
    expect(c.isValidHost('example.com')).toBe(true);
    expect(c.isValidHost('localhost')).toBe(true);
    expect(c.isValidHost('a'.repeat(254))).toBe(false);
    for (const bad of ['a;id', '$(id)', '`id`', 'a b', 'a|b', 'a&&b', '../x', 'a..b', '-rf']) {
      expect(c.isValidHost(bad)).toBe(false);
      expect(c.isValidTarget(bad)).toBe(false);
    }
  });

  test('端口范围', () => {
    expect(c.isValidPort(1)).toBe(true);
    expect(c.isValidPort(65535)).toBe(true);
    for (const bad of [0, -1, 65536, 1.5, NaN, 'abc', '', null, undefined, '80;id']) {
      expect(c.isValidPort(bad)).toBe(false);
    }
  });

  test('clampInt 把越界/非法值收敛到边界或默认值', () => {
    expect(c.clampInt(5, 1, 10, 3)).toBe(5);
    expect(c.clampInt(-99, 1, 10, 3)).toBe(1);
    expect(c.clampInt(999, 1, 10, 3)).toBe(10);
    expect(c.clampInt(undefined, 1, 10, 3)).toBe(3);
    expect(c.clampInt('abc', 1, 10, 3)).toBe(3);
    expect(c.clampInt(3.9, 1, 10, 3)).toBe(3);
  });
});

describe('命令参数构造（全部为数组，无 shell 拼接）', () => {
  test('Linux/Windows ping 参数', () => {
    expect(c.pingArgs('8.8.8.8', 64, 'linux')).toEqual(['-c', '1', '-s', '64', '-W', '2', '8.8.8.8']);
    expect(c.pingArgs('example.com', 32, 'win32')).toEqual(['-n', '1', '-l', '32', 'example.com']);
    expect(c.pingArgs('8.8.8.8', 999999, 'linux')[3]).toBe('65500');
  });

  test('注入尝试直接抛错，绝不进入命令数组', () => {
    for (const bad of ['8.8.8.8; rm -rf /', '$(curl evil)', 'a && b', 'host`id`']) {
      expect(() => c.pingArgs(bad, 32, 'linux')).toThrow(/无效/);
      expect(() => c.iperfClientArgs({ip: bad, port: 5201, protocol: 'tcp', duration: 5, version: 'iperf2'})).toThrow(/无效/);
      expect(() => c.hruftSendArgs(bad, 5202, '/tmp/f')).toThrow(/无效/);
    }
  });

  test('扫描 ping 参数把超时收敛为整数秒', () => {
    expect(c.scanPingArgs('192.168.1.1', 200, 'linux')).toEqual(['-c', '1', '-W', '1', '-s', '16', '192.168.1.1']);
    expect(c.scanPingArgs('192.168.1.1', 500, 'win32')).toEqual(['-n', '1', '-w', '500', '192.168.1.1']);
    expect(() => c.scanPingArgs('not-an-ip', 500, 'linux')).toThrow(/无效/);
  });

  test('iPerf 服务端/客户端参数', () => {
    expect(c.iperfServerArgs(5201, 'tcp', 'iperf2')).toEqual(['-s', '-p', '5201', '-i', '1']);
    expect(c.iperfServerArgs(5201, 'udp', 'iperf2')).toContain('-u');
    expect(c.iperfServerArgs(5201, 'udp', 'iperf3')).not.toContain('-u');
    expect(c.iperfClientArgs({ip: '10.0.0.1', port: 5201, protocol: 'udp', duration: 10, bandwidth: 50, version: 'iperf2'}))
      .toEqual(['-c', '10.0.0.1', '-p', '5201', '-t', '10', '-i', '1', '-u', '-b', '50M']);
    expect(() => c.iperfClientArgs({ip: '10.0.0.1', port: 0, protocol: 'tcp', duration: 1, version: 'iperf2'})).toThrow(/无效/);
    expect(() => c.iperfServerArgs(5201, 'sctp', 'iperf2')).toThrow(/无效/);
  });

  test('HRUFT 参数与可选配置', () => {
    expect(c.hruftSendArgs('127.0.0.1', 5202, '/tmp/a.bin')).toEqual(['send', '127.0.0.1', '5202', '/tmp/a.bin', '--detailed']);
    expect(c.hruftSendArgs('127.0.0.1', 5202, '/tmp/a.bin', {packetSize: 1400, windowSize: 1048576}))
      .toEqual(['send', '127.0.0.1', '5202', '/tmp/a.bin', '--mss', '1400', '--window', '1048576', '--detailed']);
    expect(c.hruftRecvArgs(5202, '/tmp/out')).toEqual(['recv', '5202', '/tmp/out', '--detailed']);
    expect(() => c.hruftRecvArgs(70000, '/tmp/out')).toThrow(/无效/);
  });
});

describe('文件名安全与 TCP 元数据（路径穿越防御）', () => {
  test('safeFileName 阻断各种穿越与 Windows 保留名', () => {
    expect(c.safeFileName('a.txt')).toBe('a.txt');
    expect(c.safeFileName('../../etc/passwd')).not.toContain('/');
    expect(c.safeFileName('..\\..\\windows\\system32')).not.toContain('\\');
    expect(c.safeFileName('...')).toBe('received.bin');
    expect(c.safeFileName('.hidden')).toBe('hidden');
    expect(c.safeFileName('CON')).toBe('received.bin');
    expect(c.safeFileName('a'.repeat(300))).toHaveLength(255);
    expect(c.safeFileName(null, 'fallback.bin')).toBe('fallback.bin');
  });

  test('createMetadata 生成可被解析的二进制头', () => {
    const buf = c.createMetadata('测试 文件.bin', 1234);
    expect(buf.indexOf(c.MARKER)).toBeGreaterThan(0);
    const parser = c.createMetadataParser();
    const rest = parser.push(buf);
    expect(parser.done).toBe(true);
    expect(parser.meta.fileName).toBe('测试 文件.bin');
    expect(parser.meta.fileSize).toBe(1234);
    expect(rest.length).toBe(0);
  });

  test('标记跨越多个 TCP chunk 时仍能正确拆分', () => {
    const meta = c.createMetadata('split.bin', 10);
    const payload = Buffer.from([0x00, 0xff, 0x80, 0x41, 0x42, 0x00, 0xfe]);
    const stream = Buffer.concat([meta, payload]);
    const parser = c.createMetadataParser();
    let out = Buffer.alloc(0);
    for (let i = 0; i < stream.length; i++) out = Buffer.concat([out, parser.push(stream.subarray(i, i + 1))]);
    expect(parser.done).toBe(true);
    expect(out.equals(payload)).toBe(true);
  });

  test('二进制文件内容含 UTF-8 非法字节时不损坏', () => {
    const payload = Buffer.from([0xc3, 0x28, 0xff, 0x00, 0x80, 0xfe, 0x41]);
    const parser = c.createMetadataParser();
    parser.push(c.createMetadata('bin.dat', payload.length));
    const out = parser.push(payload);
    expect(out.equals(payload)).toBe(true);
  });

  test('恶意文件名在解析阶段即被净化', () => {
    const raw = Buffer.concat([Buffer.from(JSON.stringify({fileName: '../../evil.sh', fileSize: 1}) + '\n'), c.MARKER]);
    const parser = c.createMetadataParser();
    parser.push(raw);
    expect(parser.meta.fileName).not.toContain('/');
    expect(parser.meta.fileName).not.toContain('..');
  });

  test('畸形/过长元数据被拒绝', () => {
    const bad = Buffer.concat([Buffer.from('not-json'), c.MARKER]);
    expect(() => c.createMetadataParser().push(bad)).toThrow(/解析失败/);
    const huge = Buffer.alloc(c.MAX_META_BYTES + c.MARKER.length + 1, 0x41);
    expect(() => c.createMetadataParser().push(huge)).toThrow(/过长/);
    const neg = Buffer.concat([Buffer.from(JSON.stringify({fileName: 'a', fileSize: -1}) + '\n'), c.MARKER]);
    expect(() => c.createMetadataParser().push(neg)).toThrow(/解析失败/);
  });
});

describe('单位换算与输出解析', () => {
  test('toBytes 覆盖 B..TB', () => {
    expect(c.toBytes(1, 'B')).toBe(1);
    expect(c.toBytes(1, 'KB')).toBe(1024);
    expect(c.toBytes(1.5, 'MB')).toBe(1572864);
    expect(c.toBytes(2, 'GB')).toBe(2147483648);
    expect(c.toBytes(1, 'TB')).toBe(1099511627776);
    expect(c.toBytes(-1, 'MB')).toBe(0);
    expect(c.toBytes('x', 'MB')).toBe(0);
  });

  test('formatFileSize 边界', () => {
    expect(c.formatFileSize(0)).toBe('0 B');
    expect(c.formatFileSize(1024)).toBe('1.00 KB');
    expect(c.formatFileSize(1536)).toBe('1.50 KB');
    expect(c.formatFileSize(1048576)).toBe('1.00 MB');
    expect(c.formatFileSize(NaN)).toBe('0 B');
  });

  test('bandwidthToMbps 统一换算 K/M/G/T', () => {
    expect(c.bandwidthToMbps('94.5 Mbits/sec')).toBeCloseTo(94.5);
    expect(c.bandwidthToMbps('1.25 Gbits/sec')).toBeCloseTo(1250);
    expect(c.bandwidthToMbps('950 Kbits/sec')).toBeCloseTo(0.95);
    expect(c.bandwidthToMbps('2 Tbits/sec')).toBeCloseTo(2000000);
    expect(c.bandwidthToMbps('1000000 bits/sec')).toBeCloseTo(1);
    expect(c.bandwidthToMbps('n/a')).toBeNull();
  });

  test('parseIperfLine 从 iperf2/iperf3 数据行提取 Mbps', () => {
    expect(c.parseIperfLine('[  1] 0.00-1.00 sec  11.3 MBytes  94.5 Mbits/sec').speed).toBeCloseTo(94.5);
    expect(c.parseIperfLine('[  5] 1.00-2.00 sec  1.25 GBytes  10.7 Gbits/sec').speed).toBeCloseTo(10700);
    expect(c.parseIperfLine('[  1] 0.00-1.00 sec   128 KBytes  1.05 Mbits/sec  0.012 ms  0/89 (0%)').speed).toBeCloseTo(1.05);
    expect(c.parseIperfLine('-------------------------------------------------').message).toBeNull();
    expect(c.parseIperfLine('Interval       Transfer     Bandwidth').speed).toBeNull();
    expect(c.parseIperfLine('').speed).toBeNull();
    expect(c.parseIperfLine(null).speed).toBeNull();
  });

  test('parseProgressLine 支持 B..TB 与可选速率', () => {
    expect(c.parseProgressLine('[Progress] 42.5% | 4.00 MB / 10.00 MB | Rate: 101.5 Mbps'))
      .toMatchObject({percent: 42.5, currentBytes: 4194304, totalBytes: 10485760, speedMbps: 101.5});
    const tb = c.parseProgressLine('[Progress] 1.0% | 1.00 TB / 2.00 TB');
    expect(tb.totalBytes).toBe(2 * 1024 ** 4);
    expect(tb.speedMbps).toBe(0);
    expect(c.parseProgressLine('[Progress] 7%').percent).toBe(7);
    expect(c.parseProgressLine('no progress')).toBeNull();
    expect(c.parseProgressLine(null)).toBeNull();
  });

  test('formatIperfError 给出友好提示', () => {
    expect(c.formatIperfError('connect: Connection refused')).toContain('连接被拒绝');
    expect(c.formatIperfError('bind: Address already in use')).toContain('端口已被占用');
    expect(c.formatIperfError('  ')).toBeNull();
    expect(c.formatIperfError('some unknown error')).toContain('⚠️');
  });
});

describe('expandSubnet 网段展开', () => {
  test('/24 展开出 254 个可用主机地址', () => {
    const list = c.expandSubnet('192.168.1.10', '255.255.255.0');
    expect(list).toHaveLength(254);
    expect(list[0]).toBe('192.168.1.1');
    expect(list[253]).toBe('192.168.1.254');
    expect(list).not.toContain('192.168.1.0');
    expect(list).not.toContain('192.168.1.255');
  });

  test('/30 只含两个可用地址', () => {
    expect(c.expandSubnet('10.0.0.5', '/30')).toEqual(['10.0.0.5', '10.0.0.6']);
  });

  test('大网段收敛到 IP 所在 /24，避免万级地址盲扫', () => {
    const list = c.expandSubnet('10.1.2.3', '255.255.0.0');
    expect(list).toHaveLength(254);
    expect(list[0]).toBe('10.1.2.1');
    const list8 = c.expandSubnet('10.1.2.3', '/8');
    expect(list8).toHaveLength(254);
    expect(list8[0]).toBe('10.1.2.1');
  });

  test('缺省掩码按 /24；非连续掩码退化 /24；非法值抛错', () => {
    expect(c.expandSubnet('172.16.5.9')).toHaveLength(254);
    expect(c.expandSubnet('172.16.5.9')[0]).toBe('172.16.5.1');
    const weird = c.expandSubnet('192.168.7.20', '255.255.0.255');
    expect(weird).toHaveLength(254);
    expect(weird[0]).toBe('192.168.7.1');
    expect(() => c.expandSubnet('bad-ip', '255.255.255.0')).toThrow(/无效/);
    expect(() => c.expandSubnet('1.2.3.4', '999.0.0.0')).toThrow(/无效/);
    expect(() => c.expandSubnet('1.2.3.4', '/40')).toThrow(/无效/);
  });
});

describe('HRUFT --fast-start 与网段边界', () => {
  test('hruftSendArgs 携带 --fast-start 且位置在 --detailed 前', () => {
    const args = c.hruftSendArgs('127.0.0.1', 5202, '/tmp/a.bin', null, true);
    expect(args).toEqual(['send', '127.0.0.1', '5202', '/tmp/a.bin', '--fast-start', '--detailed']);
  });

  test('expandSubnet /32 只含本机地址', () => {
    expect(c.expandSubnet('10.1.1.5', '/32')).toEqual(['10.1.1.5']);
  });

  test('expandSubnet /31 两个地址都保留（点对点链路）', () => {
    expect(c.expandSubnet('10.0.0.0', '/31')).toEqual(['10.0.0.0', '10.0.0.1']);
  });

  test('expandSubnet 掩码 0.0.0.0 收敛到 /24 而非全互联网扫描', () => {
    const list = c.expandSubnet('192.168.9.9', '0.0.0.0');
    expect(list).toHaveLength(254);
    expect(list[0]).toBe('192.168.9.1');
  });

  test('bandwidthToMbps 与 parseIperfLine 对 Gbps/小数/负号容错', () => {
    expect(c.bandwidthToMbps('999.5 Mbits/sec')).toBeCloseTo(999.5);
    expect(c.parseIperfLine('[  1] 0.00-1.00 sec  1.00 GBytes  8.59 Gbits/sec').speed).toBeCloseTo(8590);
    expect(c.parseIperfLine('no speed here').speed).toBeNull();
  });

  test('formatIperfError 对未知名错误保留原文且带前缀', () => {
    expect(c.formatIperfError('weird failure')).toBe('⚠️ weird failure');
    expect(c.formatIperfError(null)).toBeNull();
    expect(c.formatIperfError('   ')).toBeNull();
  });
});

describe('自动更新状态机 (updaterMessage)', () => {
  test('downloaded 携带版本号与重启提示', () => {
    const r = c.updaterMessage('downloaded', '1.6.0');
    expect(r.state).toBe('downloaded');
    expect(r.version).toBe('1.6.0');
    expect(r.message).toContain('1.6.0');
    expect(r.message).toContain('退出应用');
  });

  test('available 提示后台下载', () => {
    expect(c.updaterMessage('available', '1.6.0').message).toContain('后台下载');
  });

  test('up-to-date 与 error 的提示', () => {
    expect(c.updaterMessage('up-to-date').message).toContain('最新');
    expect(c.updaterMessage('error', 'network down').message).toContain('network down');
  });

  test('未知状态返回空消息且不抛错', () => {
    const r = c.updaterMessage('weird-state');
    expect(r.state).toBe('weird-state');
    expect(r.message).toBe('');
  });
});

describe('新增解析器与辅助函数 (clampNum / Ping RTT / ARP / OUI / 多行 JSON)', () => {
  test('clampNum 保留小数并钳制到边界', () => {
    expect(c.clampNum(0.5, 0.1, 3600, 1)).toBeCloseTo(0.5);
    expect(c.clampNum(0.05, 0.1, 3600, 1)).toBeCloseTo(0.1);
    expect(c.clampNum(9999, 0.1, 3600, 1)).toBe(3600);
    expect(c.clampNum('bad', 0.1, 3600, 1)).toBe(1);
    expect(c.clampNum('', 0.1, 3600, 1)).toBe(1);
  });

  test('parsePingRtt 兼容中英文与亚毫秒输出', () => {
    expect(c.parsePingRtt('64 bytes from 8.8.8.8: icmp_seq=1 ttl=118 time=12.4 ms')).toEqual({ rtt: 12.4, subMs: false });
    expect(c.parsePingRtt('来自 127.0.0.1 的回复: 字节=32 时间<1ms TTL=128')).toEqual({ rtt: 1, subMs: true });
    expect(c.parsePingRtt('Request timed out.')).toEqual({ rtt: null, subMs: false });
  });

  test('lookupVendor 识别常见厂商与随机/虚拟 MAC', () => {
    expect(c.lookupVendor('00:0c:29:11:22:33')).toBe('VMware');
    expect(c.lookupVendor('dc-a6-32-aa-bb-cc')).toBe('Raspberry Pi');
    expect(c.lookupVendor('52:54:00:12:34:56')).toBe('QEMU / KVM');
    expect(c.lookupVendor('f4:cf:e2:aa:bb:cc')).toBe('Cisco');
    // Locally administered unicast MAC (bit1=1, bit0=0)
    expect(c.lookupVendor('da:11:22:33:44:55')).toBe('随机 / 虚拟 MAC');
    expect(c.lookupVendor('Unknown')).toBe('Unknown');
  });

  test('parseArpOutput 同时支持 Linux ip neigh、macOS/Linux arp 与 Windows arp', () => {
    const ipNeigh = [
      '192.168.1.1 dev eth0 lladdr 14:cc:20:aa:bb:cc REACHABLE',
      '192.168.1.2 dev eth0 FAILED'
    ].join('\n');
    const r1 = c.parseArpOutput(ipNeigh);
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ ip: '192.168.1.1', mac: '14:CC:20:AA:BB:CC', iface: 'eth0', vendor: 'TP-Link' });

    const unixArp = '? (10.0.0.1) at 0:c:29:1:2:3 on en0 ifscope [ethernet]';
    const r2 = c.parseArpOutput(unixArp);
    expect(r2).toHaveLength(1);
    expect(r2[0]).toMatchObject({ ip: '10.0.0.1', mac: '00:0C:29:01:02:03', iface: 'en0', vendor: 'VMware' });

    const winArp = [
      'Interface: 192.168.1.10 --- 0x4',
      '  192.168.1.1           14-cc-20-11-22-33     dynamic',
      '  192.168.1.255         ff-ff-ff-ff-ff-ff     static'
    ].join('\r\n');
    const r3 = c.parseArpOutput(winArp);
    expect(r3).toHaveLength(1);
    expect(r3[0]).toMatchObject({ ip: '192.168.1.1', mac: '14:CC:20:11:22:33', vendor: 'TP-Link' });
  });

  test('createJsonBlockExtractor 正确提取 HRUFT 多行缩进 JSON 与单行 JSON', () => {
    const ext = c.createJsonBlockExtractor();
    expect(ext.feed('=== Transfer Summary ===')).toEqual({ type: 'text', line: '=== Transfer Summary ===' });
    expect(ext.feed('{')).toEqual({ type: 'buffering' });
    expect(ext.feed('  "meta": {')).toEqual({ type: 'buffering' });
    expect(ext.feed('    "filename": "a{b}.bin",')).toEqual({ type: 'buffering' });
    expect(ext.feed('    "hash_match": true')).toEqual({ type: 'buffering' });
    expect(ext.feed('  }')).toEqual({ type: 'buffering' });
    const done = ext.feed('}');
    expect(done.type).toBe('json');
    expect(done.data).toEqual({ meta: { filename: 'a{b}.bin', hash_match: true } });
    expect(ext.active).toBe(false);

    // 单行 JSON 也正常提取
    const single = ext.feed('{"type":"progress","percent":50}');
    expect(single).toEqual({ type: 'json', data: { type: 'progress', percent: 50 } });
  });

  test('formatIperfError 对 GLIBC 不兼容给出明确提示', () => {
    expect(c.formatIperfError('libm.so.6: version `GLIBC_2.43\' not found')).toContain('GLIBC');
  });
});

describe('网络诊断与并行流扩展 (端口/DNS/路由追踪/iPerf -P)', () => {
  test('parsePortSpec 支持单端口、列表、区间与去重排序，拒绝非法与超大范围', () => {
    expect(c.parsePortSpec('443, 22, 80, 22')).toEqual([22, 80, 443]);
    expect(c.parsePortSpec('5201-5203, 80')).toEqual([80, 5201, 5202, 5203]);
    expect(() => c.parsePortSpec('')).toThrow(/请输入/);
    expect(() => c.parsePortSpec('0')).toThrow(/无效/);
    expect(() => c.parsePortSpec('100-50')).toThrow(/无效/);
    expect(() => c.parsePortSpec('1-5000')).toThrow(/最多/);
    expect(() => c.parsePortSpec('80;id')).toThrow(/无法识别/);
  });

  test('lookupPortService 识别常见端口服务', () => {
    expect(c.lookupPortService(22)).toBe('SSH');
    expect(c.lookupPortService(5201)).toBe('iPerf');
    expect(c.lookupPortService(5202)).toBe('HRUFT');
    expect(c.lookupPortService(65432)).toBe('Unknown');
  });

  test('isValidDnsRecordType 校验 DNS 记录类型白名单', () => {
    for (const t of ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'PTR', 'ALL', 'a']) {
      expect(c.isValidDnsRecordType(t)).toBe(true);
    }
    expect(c.isValidDnsRecordType('ANY;id')).toBe(false);
  });

  test('tracerouteArgs 构造各平台安全参数数组并防御注入', () => {
    expect(c.tracerouteArgs('8.8.8.8', 20, 'win32')).toEqual({
      cmd: 'tracert', args: ['-d', '-h', '20', '-w', '1000', '8.8.8.8']
    });
    expect(c.tracerouteArgs('1.1.1.1', 15, 'linux', 'traceroute')).toEqual({
      cmd: 'traceroute', args: ['-n', '-m', '15', '-w', '2', '1.1.1.1']
    });
    expect(c.tracerouteArgs('1.1.1.1', 15, 'linux', 'tracepath')).toEqual({
      cmd: 'tracepath', args: ['-n', '-m', '15', '1.1.1.1']
    });
    expect(() => c.tracerouteArgs('1.1.1.1; rm -rf /', 10, 'linux')).toThrow(/无效/);
  });

  test('parseTracerouteLine 解析 Linux/Windows 跳点与超时行', () => {
    const h1 = c.parseTracerouteLine(' 1  192.168.1.1  1.120 ms  0.980 ms  1.050 ms');
    expect(h1).toMatchObject({ hop: 1, host: '192.168.1.1', timeout: false });
    expect(h1.avgMs).toBeCloseTo(1.05, 2);

    const h2 = c.parseTracerouteLine('  2    <1 ms     1 ms     2 ms  10.0.0.1');
    expect(h2).toMatchObject({ hop: 2, host: '10.0.0.1', timeout: false });
    expect(h2.rtts).toEqual([1, 1, 2]);

    const h3 = c.parseTracerouteLine(' 3  * * *');
    expect(h3).toEqual({ hop: 3, host: '*', rtts: [], avgMs: null, timeout: true });

    expect(c.parseTracerouteLine('traceroute to 8.8.8.8, 30 hops max')).toBeNull();
  });

  test('iperfClientArgs 支持 -P 并行流参数且默认 1 时不附加', () => {
    const single = c.iperfClientArgs({ ip: '10.0.0.1', port: 5201, protocol: 'tcp', duration: 5, version: 'iperf2', parallel: 1 });
    expect(single).not.toContain('-P');
    const multi = c.iperfClientArgs({ ip: '10.0.0.1', port: 5201, protocol: 'tcp', duration: 5, version: 'iperf2', parallel: 4 });
    expect(multi.slice(-2)).toEqual(['-P', '4']);
  });
});

describe('第二轮迭代功能与修复 (SUM / HRUFT recv MSS / 防覆盖 / 子网 / WoL / HTTP / 监听端口)', () => {
  test('parseIperfLine 正确识别并标记并行流 [SUM] 行', () => {
    const sum = c.parseIperfLine('[SUM]  0.00-1.00 sec   115 MBytes   964 Mbits/sec');
    expect(sum.isSum).toBe(true);
    expect(sum.speed).toBeCloseTo(964);
    expect(sum.message).toContain('[SUM]');

    const single = c.parseIperfLine('[  3]  0.00-1.00 sec  28.5 MBytes   239 Mbits/sec');
    expect(single.isSum).toBe(false);
    expect(single.speed).toBeCloseTo(239);
  });

  test('hruftRecvArgs 兼容 2 参调用，并支持可选 MSS / Window', () => {
    expect(c.hruftRecvArgs(5202, '/tmp/out')).toEqual(['recv', '5202', '/tmp/out', '--detailed']);
    expect(c.hruftRecvArgs(5202, '/tmp/out', { packetSize: 1400, windowSize: 2097152 }))
      .toEqual(['recv', '5202', '/tmp/out', '--mss', '1400', '--window', '2097152', '--detailed']);
  });

  test('parseTracerouteLine 忽略 Linux tracepath 本机 PMTU 提示行并支持 ? 标记', () => {
    expect(c.parseTracerouteLine(' 1?: [LOCALHOST]                      pmtu 1500')).toBeNull();
    const h = c.parseTracerouteLine(' 1:  192.168.1.1                                          0.612ms');
    expect(h).toMatchObject({ hop: 1, host: '192.168.1.1', timeout: false });
    expect(h.avgMs).toBeCloseTo(0.612, 3);
  });

  test('resolveUniqueFileName 冲突时生成递增后缀避免覆盖并净化路径穿越', () => {
    const existing = new Set(['report.pdf', 'report (1).pdf', 'README']);
    const exists = (n) => existing.has(n);
    expect(c.resolveUniqueFileName('fresh.txt', exists)).toBe('fresh.txt');
    expect(c.resolveUniqueFileName('report.pdf', exists)).toBe('report (2).pdf');
    expect(c.resolveUniqueFileName('README', exists)).toBe('README (1)');
    const sanitized = c.resolveUniqueFileName('../../report.pdf', exists);
    expect(sanitized).not.toContain('/');
    expect(sanitized).not.toContain('..');
  });

  test('calculateSubnet 准确计算 /24、/26、/30、/31、/32 及子网划分', () => {
    const r24 = c.calculateSubnet('192.168.10.35/24');
    expect(r24).toMatchObject({
      cidr: '192.168.10.0/24',
      network: '192.168.10.0',
      broadcast: '192.168.10.255',
      netmask: '255.255.255.0',
      wildcard: '0.0.0.255',
      firstHost: '192.168.10.1',
      lastHost: '192.168.10.254',
      usableHosts: 254,
      totalAddresses: 256,
      ipClass: 'C',
      scope: 'RFC 1918 私有局域网'
    });
    expect(r24.subnets).toHaveLength(4);
    expect(r24.subnets[0].cidr).toBe('192.168.10.0/26');
    expect(r24.subnets[3].cidr).toBe('192.168.10.192/26');

    const rMask = c.calculateSubnet('10.0.0.130', '255.255.255.192');
    expect(rMask).toMatchObject({
      prefix: 26,
      network: '10.0.0.128',
      broadcast: '10.0.0.191',
      usableHosts: 62
    });

    const r31 = c.calculateSubnet('172.16.0.0/31');
    expect(r31).toMatchObject({ usableHosts: 2, firstHost: '172.16.0.0', lastHost: '172.16.0.1' });
    expect(r31.subnets).toHaveLength(0);

    const r32 = c.calculateSubnet('8.8.8.8/32');
    expect(r32).toMatchObject({ usableHosts: 1, firstHost: '8.8.8.8', lastHost: '8.8.8.8', scope: '公网地址' });

    expect(() => c.calculateSubnet('bad-ip/24')).toThrow(/无效/);
    expect(() => c.calculateSubnet('192.168.1.1', '255.0.255.0')).toThrow(/连续/);
    expect(() => c.calculateSubnet('192.168.1.1/33')).toThrow(/0–32/);
  });

  test('buildWolPacket 生成标准 102 字节魔术包并校验 MAC', () => {
    const pkt = c.buildWolPacket('AA:BB:CC:DD:EE:FF');
    expect(pkt).toHaveLength(102);
    expect(pkt.subarray(0, 6).equals(Buffer.alloc(6, 0xff))).toBe(true);
    const macBytes = Buffer.from('aabbccddeeff', 'hex');
    for (let i = 0; i < 16; i++) {
      expect(pkt.subarray(6 + i * 6, 12 + i * 6).equals(macBytes)).toBe(true);
    }
    expect(c.buildWolPacket('aa-bb-cc-dd-ee-ff').equals(pkt)).toBe(true);
    expect(() => c.buildWolPacket('invalid-mac')).toThrow(/无效/);
  });

  test('isValidHttpUrl 仅允许 http/https 协议', () => {
    expect(c.isValidHttpUrl('https://example.com/health')).toBe(true);
    expect(c.isValidHttpUrl('http://127.0.0.1:8080/api')).toBe(true);
    expect(c.isValidHttpUrl('file:///etc/passwd')).toBe(false);
    expect(c.isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(c.isValidHttpUrl('not a url')).toBe(false);
  });

  test('parseListeningPorts 解析 ss / netstat (Linux & Windows) / lsof 输出', () => {
    const ssOut = [
      'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'tcp   LISTEN 0      128    127.0.0.1:5201     0.0.0.0:*         users:(("iperf",pid=4242,fd=3))',
      'udp   UNCONN 0      0      0.0.0.0:5353       0.0.0.0:*         users:(("avahi",pid=88,fd=12))'
    ].join('\n');
    const rSs = c.parseListeningPorts(ssOut);
    expect(rSs).toHaveLength(2);
    expect(rSs[0]).toMatchObject({ protocol: 'TCP', address: '127.0.0.1', port: 5201, service: 'iPerf', pid: '4242', process: 'iperf' });
    expect(rSs[1]).toMatchObject({ protocol: 'UDP', address: '0.0.0.0', port: 5353, pid: '88', process: 'avahi' });

    const winOut = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
      '  TCP    192.168.1.5:50000      1.1.1.1:443            ESTABLISHED     900',
      '  UDP    [::]:5353              *:*                                    1200'
    ].join('\r\n');
    const rWin = c.parseListeningPorts(winOut);
    expect(rWin).toHaveLength(2);
    expect(rWin[0]).toMatchObject({ protocol: 'TCP', port: 445, service: 'SMB', pid: '4' });
    expect(rWin[1]).toMatchObject({ protocol: 'UDP', port: 5353, pid: '1200' });

    const lsofOut = [
      'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
      'node 5512 dev 22u IPv4 0x1234 0t0 TCP 127.0.0.1:3000 (LISTEN)'
    ].join('\n');
    const rLsof = c.parseListeningPorts(lsofOut);
    expect(rLsof).toHaveLength(1);
    expect(rLsof[0]).toMatchObject({ protocol: 'TCP', port: 3000, service: 'Web/Dev', pid: '5512', process: 'node' });
  });
});

describe('v1.6.0 P0 修复与 P1-P3 工具纯函数测试', () => {
  test('describeScanRange & expandSubnet 修复 255.255.255.255 (/32) 边界并报告真实范围', () => {
    expect(c.expandSubnet('192.168.1.5', '255.255.255.255')).toEqual(['192.168.1.5']);
    const d32 = c.describeScanRange('192.168.1.5', '255.255.255.255');
    expect(d32).toMatchObject({
      cidr: '192.168.1.5/32',
      scanCidr: '192.168.1.5/32',
      prefix: 32,
      count: 1,
      firstIp: '192.168.1.5',
      lastIp: '192.168.1.5',
      clamped: false
    });

    const d16 = c.describeScanRange('10.20.30.40', '255.255.0.0');
    expect(d16).toMatchObject({
      cidr: '10.20.0.0/16',
      scanCidr: '10.20.30.0/24',
      prefix: 16,
      count: 254,
      originalHosts: 65534,
      clamped: true
    });
  });

  test('TCP 元数据 SHA-256 扩展与应用层 ACK 编码解析', () => {
    const sha = 'a'.repeat(64);
    const metaBuf = c.createMetadata('check.bin', 1024, { sha256: sha });
    const parser = c.createMetadataParser();
    parser.push(metaBuf);
    expect(parser.meta.sha256).toBe(sha);

    const badSha = Buffer.concat([Buffer.from(JSON.stringify({ fileName: 'x.bin', fileSize: 1, sha256: 'not-hex' }) + '\n'), c.MARKER]);
    const p2 = c.createMetadataParser();
    p2.push(badSha);
    expect(p2.meta.sha256).toBeUndefined();

    const ackBuf = c.createTransferAck({ ok: true, fileName: 'check.bin', savedBytes: 1024, sha256: sha });
    expect(c.parseTransferAck(ackBuf)).toEqual({
      protocolVersion: c.TCP_PROTOCOL_VERSION,
      ok: true,
      fileName: 'check.bin',
      savedBytes: 1024,
      sha256: sha
    });
    expect(c.parseTransferAck(Buffer.from('no-marker'))).toBeNull();
    expect(c.parseTransferAck(Buffer.alloc(0))).toBeNull();
  });

  test('iPerf 源地址绑定 (-B)、双向测试 (-d/-r) 与 UDP 抖动/丢包解析', () => {
    expect(c.iperfServerArgs(5201, 'tcp', 'iperf2', { bindAddress: '192.168.1.10' }))
      .toEqual(['-s', '-p', '5201', '-i', '1', '-B', '192.168.1.10']);
    expect(c.iperfClientArgs({
      ip: '192.168.1.20', port: 5201, protocol: 'tcp', duration: 5,
      version: 'iperf2', parallel: 4, bindAddress: '192.168.1.10', bidirMode: 'dual'
    })).toEqual(['-c', '192.168.1.20', '-p', '5201', '-t', '5', '-i', '1', '-P', '4', '-B', '192.168.1.10', '-d']);
    expect(c.iperfClientArgs({
      ip: '192.168.1.20', port: 5201, protocol: 'tcp', duration: 5,
      version: 'iperf2', bidirMode: 'tradeoff'
    })).toContain('-r');

    const udp = c.parseIperfLine('[  3] 0.00-1.00 sec  1.25 MBytes  10.5 Mbits/sec   0.234 ms    2/  893 (0.22%)');
    expect(udp.speed).toBeCloseTo(10.5);
    expect(udp.jitterMs).toBeCloseTo(0.234);
    expect(udp.lostPackets).toBe(2);
    expect(udp.totalPackets).toBe(893);
    expect(udp.lossPct).toBeCloseTo(0.22);
  });

  test('detectVirtualInterface / parseNicStats / parseRouteTable / extractDefaultGateway', () => {
    expect(c.detectVirtualInterface('docker0', '02:42:ac:11:00:01')).toMatchObject({ isVirtual: true, virtualType: 'Docker / 容器' });
    expect(c.detectVirtualInterface('utun3', '00:00:00:00:00:00')).toMatchObject({ isVirtual: true, virtualType: 'VPN / 隧道' });
    expect(c.detectVirtualInterface('eth0', '00:0c:29:aa:bb:cc')).toMatchObject({ isVirtual: true, virtualType: 'VMware' });
    expect(c.detectVirtualInterface('eth0', '00:1b:21:aa:bb:cc')).toEqual({ isVirtual: false, virtualType: '' });

    const linuxProc = [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '  eth0: 1048576     800    1    0    0     0          0         0   524288     400    2    0    0     0       0          0'
    ].join('\n');
    const stLinux = c.parseNicStats(linuxProc, 'linux');
    expect(stLinux.eth0).toEqual({ rxBytes: 1048576, rxPackets: 800, rxErrors: 1, txBytes: 524288, txPackets: 400, txErrors: 2 });

    const macNetstat = [
      'Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
      'en0   1500  <Link#4>      aa:bb:cc:dd:ee:ff   1200     0     999000      800     1     444000     0'
    ].join('\n');
    const stMac = c.parseNicStats(macNetstat, 'darwin');
    expect(stMac.en0).toMatchObject({ mtu: 1500, rxBytes: 999000, txBytes: 444000, txErrors: 1 });

    const linuxRoutes = c.parseRouteTable([
      'default via 192.168.1.1 dev eth0 proto dhcp metric 100',
      '192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.50 metric 100'
    ].join('\n'));
    expect(linuxRoutes).toHaveLength(2);
    expect(c.extractDefaultGateway(linuxRoutes)).toEqual({ gateway: '192.168.1.1', iface: 'eth0' });

    const winRoutes = c.parseRouteTable('  0.0.0.0   0.0.0.0   10.0.0.1   10.0.0.5   25\r\n');
    expect(c.extractDefaultGateway(winRoutes)).toEqual({ gateway: '10.0.0.1', iface: '10.0.0.5' });

    const macRoutes = c.parseRouteTable('default   172.16.0.1   UGScg   en0\n');
    expect(c.extractDefaultGateway(macRoutes)).toEqual({ gateway: '172.16.0.1', iface: 'en0' });
  });

  test('报文辅助工具：HEX/UTF-8/Base64、字节序、数值解码与标准 CRC 向量', () => {
    expect(c.convertDataFormat('ABC', 'utf8', 'hex')).toEqual({ ok: true, output: '41 42 43', byteLength: 3 });
    expect(c.convertDataFormat('41 42 43', 'hex', 'base64')).toEqual({ ok: true, output: 'QUJD', byteLength: 3 });
    expect(c.convertDataFormat('QUJD', 'base64', 'utf8')).toEqual({ ok: true, output: 'ABC', byteLength: 3 });
    expect(c.convertDataFormat('0x41,0x00,0x42', 'hex', 'ascii')).toEqual({ ok: true, output: 'A.B', byteLength: 3 });
    expect(() => c.parseHexString('ABC')).toThrow(/偶数/);
    expect(() => c.parseHexString('ZZ')).toThrow(/非法/);

    expect(c.swapEndian('01 02 03 04', 2)).toBe('02 01 04 03');
    expect(c.swapEndian('01 02 03 04', 4)).toBe('04 03 02 01');
    expect(() => c.swapEndian('01 02 03', 2)).toThrow(/整数倍/);

    const nums = c.decodeBinaryNumbers('3F 80 00 00');
    expect(nums.float32BE).toBe(1);
    expect(nums.uint16BE).toBe(0x3F80);
    expect(nums.uint16LE).toBe(0x803F);

    // RevEng 标准校验向量 "123456789"
    const std = c.computeChecksums('123456789', 'utf8');
    expect(std).toMatchObject({
      byteLength: 9,
      crc8: '0xF4',
      crc16Modbus: '0x4B37',
      crc16ModbusLE: '37 4B',
      crc16Ccitt: '0x29B1',
      crc32: '0xCBF43926'
    });

    // Modbus RTU 经典读寄存器帧 01 03 00 00 00 02 -> CRC16 0x0BC4 (低字节在前 C4 0B)
    const modbus = c.computeChecksums('01 03 00 00 00 02', 'hex');
    expect(modbus.crc16Modbus).toBe('0x0BC4');
    expect(modbus.crc16ModbusLE).toBe('C4 0B');
  });

  test('generateHtmlReport 严格转义用户输入防止 XSS', () => {
    const html = c.generateHtmlReport({
      title: '<script>alert(1)</script>',
      category: '自动化验收',
      passed: true,
      params: { host: '"><img src=x onerror=alert(1)>' },
      metrics: { 平均延迟: '1.2 ms' },
      steps: [{ name: '<b>Step</b>', target: '127.0.0.1', summary: 'OK', passed: true }],
      logs: ['line1 <script>']
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;&gt;&lt;img');
    expect(html).toContain('通过 (PASS)');
  });

  test('v1.7.0 computePercentile 准确计算 P50 / P95 / P99 与边界输入', () => {
    expect(c.computePercentile([], 95)).toBeNull();
    expect(c.computePercentile([null, NaN], 95)).toBeNull();
    expect(c.computePercentile([12.5], 95)).toBe(12.5);
    const samples = Array.from({ length: 100 }, (_, i) => 100 - i); // 乱序 100..1
    expect(c.computePercentile(samples, 50)).toBe(50);
    expect(c.computePercentile(samples, 95)).toBe(95);
    expect(c.computePercentile(samples, 99)).toBe(99);
  });

  test('v1.7.0 analyzePacketBundle 单次调用完成转码、全套 CRC 与大小端解码', () => {
    const res = c.analyzePacketBundle({ input: '01 03 00 00 00 02', from: 'hex', to: 'base64', wordSize: 2 });
    expect(res.ok).toBe(true);
    expect(res.converted).toEqual({ ok: true, output: 'AQMAAAAC', byteLength: 6 });
    expect(res.checksums.crc16Modbus).toBe('0x0BC4');
    expect(res.checksums.crc16ModbusLE).toBe('C4 0B');
    expect(res.endian.ok).toBe(true);
    expect(res.endian.swapped).toBe('03 01 00 00 02 00');
    expect(res.endian.decoded.uint16BE).toBe(0x0103);

    // UTF-8 标准测试向量 "123456789"（9 字节，不满足 2 字节对齐时 endian.ok=false 但其余结果仍完整）
    const resUtf8 = c.analyzePacketBundle({ input: '123456789', from: 'utf8', to: 'hex', wordSize: 2 });
    expect(resUtf8.ok).toBe(true);
    expect(resUtf8.checksums.crc32).toBe('0xCBF43926');
    expect(resUtf8.endian.ok).toBe(false);
    expect(resUtf8.endian.decoded.byteLength).toBe(9);
  });

  test('v1.7.1 TCP 协议版本协商：v2 默认封装、v1 遗留兼容与非法版本拒绝', () => {
    // 默认发出 v2
    const v2Buf = c.createMetadata('demo.bin', 128);
    const pV2 = c.createMetadataParser();
    pV2.push(v2Buf);
    expect(pV2.done).toBe(true);
    expect(pV2.meta.protocolVersion).toBe(2);
    expect(pV2.meta.legacyProtocol).toBe(false);

    // 遗留 v1（无 protocolVersion 字段）兼容识别
    const v1Buf = Buffer.concat([Buffer.from(JSON.stringify({ fileName: 'old.bin', fileSize: 16 }) + '\n'), c.MARKER]);
    const pV1 = c.createMetadataParser();
    pV1.push(v1Buf);
    expect(pV1.done).toBe(true);
    expect(pV1.meta.protocolVersion).toBe(1);
    expect(pV1.meta.legacyProtocol).toBe(true);

    // 更高版本（如 v99）正常解析出版本号，交由接收端明确返回 PROTOCOL_UNSUPPORTED
    const v99Buf = Buffer.concat([Buffer.from(JSON.stringify({ fileName: 'future.bin', fileSize: 16, protocolVersion: 99 }) + '\n'), c.MARKER]);
    const pV99 = c.createMetadataParser();
    pV99.push(v99Buf);
    expect(pV99.done).toBe(true);
    expect(pV99.meta.protocolVersion).toBe(99);

    // 非法版本号（<= 0）直接解析报错
    const badVer = Buffer.concat([Buffer.from(JSON.stringify({ fileName: 'bad.bin', fileSize: 1, protocolVersion: 0 }) + '\n'), c.MARKER]);
    const pBad = c.createMetadataParser();
    expect(() => pBad.push(badVer)).toThrow(/无效协议版本/);
  });

  test('v1.7.1 prepareRedirectHeaders：同源保留鉴权、跨来源与 HTTPS 降级默认剥离并提示', () => {
    const baseHeaders = {
      Authorization: 'Bearer top-secret',
      'Proxy-Authorization': 'Basic abc',
      Cookie: 'sid=12345',
      'X-Trace': 'ok',
      Host: 'api.example.com',
      'Content-Type': 'application/json'
    };

    // 1. 同源重定向：保留 Authorization & Cookie，移除旧 Host
    const same = c.prepareRedirectHeaders(baseHeaders, 'https://api.example.com/a', 'https://api.example.com/b', 302, 'GET');
    expect(same.crossOrigin).toBe(false);
    expect(same.downgraded).toBe(false);
    expect(same.headers.Authorization).toBe('Bearer top-secret');
    expect(same.headers.Cookie).toBe('sid=12345');
    expect(same.headers.Host).toBeUndefined();
    expect(same.strippedHeaders).toHaveLength(0);
    expect(same.warnings).toHaveLength(0);

    // 2. 跨端口 / 跨来源重定向：自动移除 Authorization / Proxy-Authorization / Cookie 并产出警告
    const cross = c.prepareRedirectHeaders(baseHeaders, 'http://127.0.0.1:8080/a', 'http://127.0.0.1:9090/b', 302, 'POST');
    expect(cross.crossOrigin).toBe(true);
    expect(cross.downgraded).toBe(false);
    expect(cross.method).toBe('GET');
    expect(cross.dropBody).toBe(true);
    expect(cross.headers.Authorization).toBeUndefined();
    expect(cross.headers['Proxy-Authorization']).toBeUndefined();
    expect(cross.headers.Cookie).toBeUndefined();
    expect(cross.headers['Content-Type']).toBeUndefined();
    expect(cross.headers['X-Trace']).toBe('ok');
    expect(cross.strippedHeaders).toEqual(expect.arrayContaining(['Authorization', 'Proxy-Authorization', 'Cookie']));
    expect(cross.warnings.some(w => w.includes('跨来源重定向'))).toBe(true);

    // 3. HTTPS -> HTTP 协议降级：移除敏感头并明确提示降级风险
    const down = c.prepareRedirectHeaders(baseHeaders, 'https://secure.example.com/login', 'http://secure.example.com/next', 307, 'POST');
    expect(down.downgraded).toBe(true);
    expect(down.method).toBe('POST');
    expect(down.dropBody).toBe(false);
    expect(down.headers.Authorization).toBeUndefined();
    expect(down.headers.Cookie).toBeUndefined();
    expect(down.warnings.some(w => w.includes('HTTPS → HTTP'))).toBe(true);
  });

  test('v1.7.1 parseIperfConnectionLine & parseIperfLine：严格区分周期样本、官方最终汇总与 TX/RX 方向', () => {
    expect(c.parseIperfConnectionLine('Server listening on TCP port 15223')).toEqual({ kind: 'listen', port: 15223 });
    expect(c.parseIperfConnectionLine('[  1] local 127.0.0.1 port 34316 connected with 127.0.0.1 port 15221')).toEqual({
      kind: 'connected', streamId: '1', localIp: '127.0.0.1', localPort: 34316, peerIp: '127.0.0.1', peerPort: 15221
    });

    const ctx = {
      txStreamIds: new Set(['1']),
      rxStreamIds: new Set(['2']),
      intervalSec: 1,
      seenNonZeroInterval: false,
      inServerReport: false
    };

    // 第 1 秒 TX 周期样本
    const p1 = c.parseIperfLine('[  1] 0.00-1.00 sec  12.5 MBytes  105 Mbits/sec', ctx);
    expect(p1).toMatchObject({ streamId: '1', direction: 'tx', isInterval: true, isFinalSummary: false, speed: 105 });

    // 第 2 秒 RX 周期样本
    const p2 = c.parseIperfLine('[  2] 1.00-2.00 sec  10.0 MBytes  84.0 Mbits/sec', ctx);
    expect(p2).toMatchObject({ streamId: '2', direction: 'rx', isInterval: true, isFinalSummary: false, speed: 84 });

    // 最终总汇总行（0.00-2.01 sec）：必须判定为 isFinalSummary=true，isInterval=false
    const summaryTx = c.parseIperfLine('[  1] 0.00-2.01 sec  25.0 MBytes  104 Mbits/sec', { ...ctx, seenNonZeroInterval: true });
    expect(summaryTx).toMatchObject({ streamId: '1', direction: 'tx', isInterval: false, isFinalSummary: true, speed: 104 });

    // UDP Server Report 标题与随后 RX 汇总行
    const hdr = c.parseIperfLine('[  1] Server Report:', ctx);
    expect(hdr.isServerReportHeader).toBe(true);
    const udpSrv = c.parseIperfLine('[  1] 0.00-2.00 sec  2.50 MBytes  10.5 Mbits/sec   0.042 ms 0/1786 (0%)', { ...ctx, inServerReport: true });
    expect(udpSrv).toMatchObject({ direction: 'rx', isFinalSummary: true, isInterval: false, lossPct: 0 });
  });

  test('v1.7.2 iperfClientArgs 支持可选 -L 反向监听端口，parseIperfLine 按 streamId 独立追踪周期样本，HTML 报告渲染 UNKNOWN', () => {
    expect(c.iperfClientArgs({
      ip: '127.0.0.1', port: 5201, protocol: 'tcp', duration: 2,
      version: 'iperf2', bidirMode: 'dual', listenPort: 5209
    })).toEqual(['-c', '127.0.0.1', '-p', '5201', '-t', '2', '-i', '1', '-d', '-L', '5209']);

    // tradeoff (-r) 场景：流 1 已出现 1.00-2.00 后，流 2 首个 0.00-1.00 样本仍应识别为周期样本而非最终汇总
    const seen = new Set(['1']);
    const rxFirst = c.parseIperfLine('[  2] 0.00-1.00 sec  2.50 GBytes  21.5 Gbits/sec', {
      txStreamIds: new Set(['1']),
      rxStreamIds: new Set(['2']),
      seenNonZeroStreamIds: seen,
      intervalSec: 1
    });
    expect(rxFirst).toMatchObject({ streamId: '2', direction: 'rx', isInterval: true, isFinalSummary: false });

    const htmlUnknown = c.generateHtmlReport({
      title: '端口关闭验收',
      passed: false,
      steps: [{ name: '端口关闭检查', target: '10.0.0.9:80', summary: '超时', passed: false, status: 'unknown', verdict: 'UNKNOWN' }]
    });
    expect(htmlUnknown).toContain('UNKNOWN');
    expect(htmlUnknown).toContain('未通过 (FAIL)');
  });
});




