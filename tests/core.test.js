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
