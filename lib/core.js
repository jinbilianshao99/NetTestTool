'use strict';
/**
 * 与 Electron 无关的纯逻辑：命令构造、参数校验、输出解析、单位换算。
 * 主进程与 Jest 测试共用同一份实现。
 */

const MARKER = Buffer.from('###END_METADATA###');
const MAX_META_BYTES = 64 * 1024;

function isValidIPv4(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 4) return false;
    return parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidHost(value) {
    return typeof value === 'string' && value.length <= 253 &&
        /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value) && !value.includes('..');
}

function isValidTarget(value) {
    return isValidIPv4(value) || isValidHost(value);
}

function isValidPort(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function clampInt(value, min, max, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

function clampNum(value, min, max, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function pingArgs(target, size, platform) {
    if (!isValidTarget(target)) throw new Error('无效的 Ping 目标地址');
    const bytes = clampInt(size, 1, 65500, 32);
    return platform === 'win32'
        ? ['-n', '1', '-l', String(bytes), target]
        : ['-c', '1', '-s', String(bytes), '-W', '2', target];
}

function scanPingArgs(ip, timeoutMs, platform) {
    if (!isValidIPv4(ip)) throw new Error('无效的扫描 IP 地址');
    const ms = clampInt(timeoutMs, 50, 10000, 500);
    return platform === 'win32'
        ? ['-n', '1', '-w', String(ms), ip]
        : ['-c', '1', '-W', String(Math.max(1, Math.ceil(ms / 1000))), '-s', '16', ip];
}

function iperfServerArgs(port, protocol, version, opts) {
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (protocol !== 'tcp' && protocol !== 'udp') throw new Error('无效的协议');
    if (version !== 'iperf2' && version !== 'iperf3') throw new Error('不支持的 iPerf 版本');
    const args = ['-s', '-p', String(port), '-i', '1'];
    if (version === 'iperf2' && protocol === 'udp') args.push('-u');
    if (opts && opts.bindAddress && isValidIPv4(opts.bindAddress)) {
        args.push('-B', opts.bindAddress);
    }
    return args;
}

function iperfClientArgs(config) {
    const { ip, port, protocol, duration, bandwidth, version, parallel, bindAddress, bidirMode, listenPort } = config;
    if (!isValidTarget(ip)) throw new Error('无效的服务器地址');
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (protocol !== 'tcp' && protocol !== 'udp') throw new Error('无效的协议');
    if (version !== 'iperf2' && version !== 'iperf3') throw new Error('不支持的 iPerf 版本');
    const args = ['-c', ip, '-p', String(port), '-t', String(clampInt(duration, 1, 3600, 10)), '-i', '1'];
    if (protocol === 'udp') args.push('-u', '-b', clampInt(bandwidth, 1, 100000, 10) + 'M');
    const streams = clampInt(parallel, 1, 16, 1);
    if (streams > 1) args.push('-P', String(streams));
    if (bindAddress && isValidIPv4(bindAddress)) args.push('-B', bindAddress);
    if (version === 'iperf2') {
        if (bidirMode === 'dual') args.push('-d');
        else if (bidirMode === 'tradeoff') args.push('-r');
        if ((bidirMode === 'dual' || bidirMode === 'tradeoff') && isValidPort(listenPort)) {
            args.push('-L', String(listenPort));
        }
    }
    return args;
}

function hruftSendArgs(ip, port, filePath, udtConfig, fastStart) {
    if (!isValidTarget(ip)) throw new Error('无效的目标地址');
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (typeof filePath !== 'string' || !filePath) throw new Error('无效的文件路径');
    const args = ['send', ip, String(port), filePath];
    if (udtConfig) {
        const mss = clampInt(udtConfig.packetSize, 64, 65535, null);
        const win = clampInt(udtConfig.windowSize, 1024, 1024 * 1024 * 1024, null);
        if (mss) args.push('--mss', String(mss));
        if (win) args.push('--window', String(win));
    }
    if (fastStart) args.push('--fast-start');
    args.push('--detailed');
    return args;
}

function hruftRecvArgs(port, savePath, udtConfig) {
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (typeof savePath !== 'string' || !savePath) throw new Error('无效的保存路径');
    const args = ['recv', String(port), savePath];
    if (udtConfig) {
        const mss = clampInt(udtConfig.packetSize, 64, 65535, null);
        const win = clampInt(udtConfig.windowSize, 1024, 1024 * 1024 * 1024, null);
        if (mss) args.push('--mss', String(mss));
        if (win) args.push('--window', String(win));
    }
    args.push('--detailed');
    return args;
}

function safeFileName(name, fallback) {
    fallback = fallback || 'received.bin';
    if (typeof name !== 'string') return fallback;
    let base = name.slice(0, 255).replace(/[/\\]/g, '_').replace(/\0/g, '');
    base = base.replace(/^\.+/, '').replace(/\.{2,}/g, '_').trim();
    if (!base || base === '.' || base === '..' ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(base)) return fallback;
    return base;
}

const MAX_SCAN_ADDRESSES = 4096;

/**
 * 解析网段扫描范围详情（支持点分十进制与 /CIDR，修复 255.255.255.255 对应 /32 边界）。
 */
function describeScanRange(ip, netmask) {
    const toInt = (str) => {
        const p = String(str).split('.').map(Number);
        if (p.length !== 4 || p.some(x => !(x >= 0 && x <= 255))) return null;
        return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
    };
    const toStr = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    const ipInt = toInt(ip);
    if (ipInt === null) throw new Error('无效的 IP 地址');

    let maskInt = 0xFFFFFF00; // 默认 /24
    let prefix = 24;
    if (netmask) {
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(netmask)) {
            const parsed = toInt(netmask);
            if (parsed === null) throw new Error('无效的子网掩码');
            const inv = (~parsed) >>> 0;
            // 接受所有连续掩码，包括 255.255.255.255 (inv === 0) 与 0.0.0.0
            if (parsed === 0xFFFFFFFF || ((inv + 1) & inv) === 0) {
                maskInt = parsed >>> 0;
                let bits = 0;
                for (let i = 31; i >= 0; i--) {
                    if ((maskInt >>> i) & 1) bits++;
                    else break;
                }
                prefix = bits;
            }
        } else if (/^\/(\d{1,2})$/.test(netmask)) {
            const bits = Number(netmask.slice(1));
            if (!(bits >= 0 && bits <= 32)) throw new Error('无效的前缀长度');
            prefix = bits;
            maskInt = bits === 0 ? 0 : ((0xFFFFFFFF << (32 - bits)) >>> 0);
        }
    }

    const invMask = (~maskInt) >>> 0;
    const hostCount = prefix === 0 ? 4294967296 : (invMask + 1);
    const network = (ipInt & maskInt) >>> 0;
    const realCidr = `${toStr(network)}/${prefix}`;

    if (hostCount <= 256) {
        const start = hostCount > 2 ? ((network + 1) >>> 0) : network;
        const end = hostCount > 2 ? ((network + hostCount - 2) >>> 0) : ((network + hostCount - 1) >>> 0);
        const ips = [];
        for (let n = start; n <= end; n++) ips.push(toStr(n >>> 0));
        return {
            ip,
            cidr: realCidr,
            scanCidr: realCidr,
            netmask: toStr(maskInt),
            prefix,
            firstIp: ips[0] || ip,
            lastIp: ips[ips.length - 1] || ip,
            count: ips.length,
            originalHosts: hostCount > 2 ? hostCount - 2 : hostCount,
            clamped: false,
            ips
        };
    }

    // 大网段：只扫 IP 所在 /24 的 254 个地址
    const slash24 = (ipInt & 0xFFFFFF00) >>> 0;
    const ips = [];
    for (let i = 1; i <= 254; i++) ips.push(toStr((slash24 + i) >>> 0));
    return {
        ip,
        cidr: realCidr,
        scanCidr: `${toStr(slash24)}/24`,
        netmask: toStr(maskInt),
        prefix,
        firstIp: ips[0],
        lastIp: ips[ips.length - 1],
        count: ips.length,
        originalHosts: Math.max(0, hostCount - 2),
        clamped: true,
        ips
    };
}

/**
 * 按 netmask 展开网段为待扫描地址列表。
 * 主机数 <= 256 的网段列出全部可用主机地址（/32 返回本机，/31 保留两端点）；
 * 更大的网段只扫描 IP 所在 /24 的 254 个地址（避免上万地址的盲目扫描）。
 */
function expandSubnet(ip, netmask) {
    return describeScanRange(ip, netmask).ips;
}

const ACK_MARKER = Buffer.from('###END_ACK###');
const TCP_PROTOCOL_VERSION = 2;
const TCP_PROTOCOL_MIN_VERSION = 1;

function createMetadata(fileName, fileSize, extra) {
    const meta = { fileName: safeFileName(fileName), fileSize: fileSize };
    if (extra && extra.protocolVersion !== undefined) {
        if (extra.protocolVersion !== null) {
            meta.protocolVersion = extra.protocolVersion;
        }
    } else {
        meta.protocolVersion = TCP_PROTOCOL_VERSION;
    }
    if (extra && typeof extra.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(extra.sha256)) {
        meta.sha256 = extra.sha256.toLowerCase();
    }
    return Buffer.concat([Buffer.from(JSON.stringify(meta) + '\n', 'utf8'), MARKER]);
}

function createTransferAck(payload) {
    const body = { ...(payload || {}) };
    if (body.protocolVersion === undefined) {
        body.protocolVersion = TCP_PROTOCOL_VERSION;
    }
    return Buffer.concat([Buffer.from(JSON.stringify(body) + '\n', 'utf8'), ACK_MARKER, Buffer.from('\n', 'utf8')]);
}

function parseTransferAck(buf) {
    if (!Buffer.isBuffer(buf) || !buf.length) return null;
    const idx = buf.indexOf(ACK_MARKER);
    if (idx < 0) return null;
    try {
        const text = buf.subarray(0, idx).toString('utf8').trim();
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
            if (parsed.protocolVersion === undefined) {
                parsed.protocolVersion = 1;
            }
        }
        return parsed;
    } catch (e) {
        return null;
    }
}

function createMetadataParser() {
    let buffer = Buffer.alloc(0);
    let done = false;
    let meta = null;
    let remainder = Buffer.alloc(0);
    let failed = false;
    return {
        get done() { return done; },
        get meta() { return meta; },
        get remainder() { return remainder; },
        get failed() { return failed; },
        push(chunk) {
            if (done) return chunk;
            buffer = Buffer.concat([buffer, chunk]);
            const idx = buffer.indexOf(MARKER);
            if (idx < 0) {
                if (buffer.length > MAX_META_BYTES + MARKER.length) {
                    failed = true; done = true;
                    throw new Error('元数据过长');
                }
                return Buffer.alloc(0);
            }
            try {
                const head = buffer.subarray(0, idx).toString('utf8').trim();
                meta = JSON.parse(head);
                if (!Number.isFinite(meta.fileSize) || meta.fileSize < 0) throw new Error('无效文件大小');
                meta.fileName = safeFileName(meta.fileName, 'recv_' + Date.now() + '.bin');
                if (meta.protocolVersion === undefined) {
                    meta.protocolVersion = 1;
                    meta.legacyProtocol = true;
                } else {
                    const pv = Number(meta.protocolVersion);
                    if (!Number.isInteger(pv) || pv < TCP_PROTOCOL_MIN_VERSION) {
                        throw new Error('无效协议版本');
                    }
                    meta.protocolVersion = pv;
                    meta.legacyProtocol = pv < TCP_PROTOCOL_VERSION;
                }
                if (meta.sha256 !== undefined && (typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(meta.sha256))) {
                    delete meta.sha256;
                }
                remainder = buffer.subarray(idx + MARKER.length);
                if (remainder.length && remainder[0] === 0x0a) remainder = remainder.subarray(1);
            } catch (e) {
                failed = true; done = true;
                throw new Error('元数据解析失败: ' + e.message);
            }
            buffer = Buffer.alloc(0);
            done = true;
            return remainder;
        }
    };
}

const UNIT_MULTIPLIERS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

function toBytes(value, unit) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 0;
    return n * (UNIT_MULTIPLIERS[String(unit).toUpperCase()] || 1);
}

function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / (1024 ** i)).toFixed(2) + ' ' + units[i];
}

function bandwidthToMbps(text) {
    if (typeof text !== 'string') return null;
    const m = text.match(/([\d.]+)\s*([KMGT]?)bits?\/sec/i);
    if (!m) return null;
    const value = parseFloat(m[1]);
    if (!Number.isFinite(value)) return null;
    const scale = { '': 1 / 1e6, K: 1 / 1000, M: 1, G: 1000, T: 1e6 }[m[2].toUpperCase()] || 1;
    return value * scale;
}

/**
 * 解析 iPerf 2 连接建立行，用于区分发送流 (TX) 与反向接收流 (RX)：
 * 例: `[  1] local 127.0.0.1 port 34316 connected with 127.0.0.1 port 15221`
 */
function parseIperfConnectionLine(line) {
    if (typeof line !== 'string') return null;
    const trimmed = line.trim();
    const listenMatch = trimmed.match(/Server listening on (?:TCP|UDP)?\s*port\s*(\d+)/i);
    if (listenMatch) {
        return { kind: 'listen', port: parseInt(listenMatch[1], 10) };
    }
    const connMatch = trimmed.match(/\[\s*(\d+)\s*\]\s+local\s+([^\s]+)\s+port\s+(\d+)\s+connected with\s+([^\s]+)\s+port\s+(\d+)/i);
    if (connMatch) {
        return {
            kind: 'connected',
            streamId: connMatch[1],
            localIp: connMatch[2],
            localPort: parseInt(connMatch[3], 10),
            peerIp: connMatch[4],
            peerPort: parseInt(connMatch[5], 10)
        };
    }
    return null;
}

function parseIperfLine(line, context = {}) {
    const empty = {
        message: line,
        speed: null,
        isSum: false,
        streamId: null,
        intervalStart: null,
        intervalEnd: null,
        intervalSpan: null,
        isInterval: false,
        isFinalSummary: false,
        isServerReportHeader: false,
        direction: 'unknown',
        jitterMs: null,
        lostPackets: null,
        totalPackets: null,
        lossPct: null
    };
    if (typeof line !== 'string' || !line.trim()) return empty;
    const trimmed = line.trim();
    if (/^-+$/.test(trimmed)) return { ...empty, message: null };
    if (/Server Report:/i.test(trimmed)) return { ...empty, message: trimmed, isServerReportHeader: true };
    if (/Interval/.test(trimmed) && /Bandwidth/.test(trimmed)) return { ...empty, message: trimmed };

    const dataMatch = trimmed.match(/\[\s*(SUM(?:-\d+)?|\d+)\s*\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.]+\s+\w+Bytes)\s+([\d.]+\s+\w+bits\/sec)/i);
    if (dataMatch) {
        const rawId = dataMatch[1].toUpperCase();
        const isSum = rawId === 'SUM' || rawId.startsWith('SUM-');
        const intervalStart = parseFloat(dataMatch[2]);
        const intervalEnd = parseFloat(dataMatch[3]);
        const intervalSpan = (Number.isFinite(intervalStart) && Number.isFinite(intervalEnd))
            ? Number((intervalEnd - intervalStart).toFixed(3))
            : null;
        const rest = trimmed.slice(dataMatch.index + dataMatch[0].length);
        const udpMatch = rest.match(/([\d.]+)\s*ms\s+(\d+)\s*\/\s*(\d+)\s*\(\s*([\d.]+)%\s*\)/);
        const hasSender = /\bsender\b/i.test(rest) || /\bTX-[CS]\b/i.test(trimmed);
        const hasReceiver = /\breceiver\b/i.test(rest) || /\bRX-[CS]\b/i.test(trimmed);
        const inServerReport = Boolean(context && context.inServerReport);
        const seenNonZero = Boolean(
            (context && context.seenNonZeroStreamIds && context.seenNonZeroStreamIds.has(rawId)) ||
            (context && context.seenNonZeroInterval)
        );
        const expectedInterval = Number(context && context.intervalSec) > 0 ? Number(context.intervalSec) : 1;

        let direction = 'unknown';
        if (hasReceiver || inServerReport || (context && context.rxStreamIds && context.rxStreamIds.has(rawId))) {
            direction = 'rx';
        } else if (hasSender || (context && context.txStreamIds && context.txStreamIds.has(rawId))) {
            direction = 'tx';
        }

        // 区分每秒周期样本与最终总汇总：
        // - iPerf3 sender/receiver 行、UDP Server Report 汇总行
        // - 起点为 0 且跨度显著大于周期采样间隔（如 0.00-2.01 / 0.00-10.00），或已见过非零起点样本后再次出现起点 0
        const isFinalSummary = Boolean(
            hasSender ||
            hasReceiver ||
            inServerReport ||
            (intervalStart === 0 && intervalSpan !== null && (
                intervalSpan > expectedInterval * 1.5 ||
                (seenNonZero && intervalSpan >= expectedInterval * 0.9)
            ))
        );
        const speed = bandwidthToMbps(dataMatch[5]);
        return {
            message: trimmed,
            speed,
            isSum,
            streamId: rawId,
            intervalStart,
            intervalEnd,
            intervalSpan,
            isInterval: speed !== null && !isFinalSummary,
            isFinalSummary,
            isServerReportHeader: false,
            direction,
            jitterMs: udpMatch ? parseFloat(udpMatch[1]) : null,
            lostPackets: udpMatch ? parseInt(udpMatch[2], 10) : null,
            totalPackets: udpMatch ? parseInt(udpMatch[3], 10) : null,
            lossPct: udpMatch ? parseFloat(udpMatch[4]) : null
        };
    }
    return { ...empty, message: trimmed };
}

function parseProgressLine(line) {
    if (typeof line !== 'string') return null;
    const full = line.match(/\[Progress\]\s*([\d.]+)%\s*\|\s*([\d.]+)\s*([KMGT]?B)\s*\/\s*([\d.]+)\s*([KMGT]?B)(?:\s*\|\s*Rate:\s*([\d.]+)\s*Mbps)?/i);
    if (full) {
        const speedMbps = full[6] !== undefined ? parseFloat(full[6]) : 0;
        return {
            percent: parseFloat(full[1]) || 0,
            currentBytes: toBytes(full[2], full[3]),
            totalBytes: toBytes(full[4], full[5]),
            speedMbps: Number.isFinite(speedMbps) ? speedMbps : 0
        };
    }
    const simple = line.match(/\[Progress\]\s*([\d.]+)%/);
    if (simple) return { percent: parseFloat(simple[1]) || 0, currentBytes: 0, totalBytes: 0, speedMbps: 0 };
    return null;
}

/**
 * 从 ping 原始输出中提取延迟毫秒数（兼容中英文 Windows/Linux/macOS）。
 * 返回 { rtt: number | null, subMs: boolean }。
 */
function parsePingRtt(output) {
    if (typeof output !== 'string') return { rtt: null, subMs: false };
    const m = output.match(/(?:time|时间)\s*([=<])\s*([\d.]+)\s*ms/i);
    if (!m) return { rtt: null, subMs: false };
    const val = parseFloat(m[2]);
    if (!Number.isFinite(val)) return { rtt: null, subMs: false };
    return { rtt: val, subMs: m[1] === '<' };
}

/**
 * 常用网卡/路由器/虚拟化/IoT 厂商 OUI 前缀表（前 3 字节大写无分隔符）。
 */
const OUI_VENDORS = {
    // 虚拟化与云
    '000569': 'VMware', '000C29': 'VMware', '001C14': 'VMware', '005056': 'VMware',
    '080027': 'VirtualBox', '525400': 'QEMU / KVM', '00155D': 'Microsoft Hyper-V',
    '00163E': 'Xen / Cloud', '0242AC': 'Docker',
    // Apple
    '000393': 'Apple', '001B63': 'Apple', '002500': 'Apple', '28CFDA': 'Apple',
    '3C0754': 'Apple', 'A483E7': 'Apple', 'ACBC32': 'Apple', 'BC926B': 'Apple',
    'D02598': 'Apple', 'F01898': 'Apple', 'F45C89': 'Apple', 'F8FFC2': 'Apple',
    // Intel / Realtek / Broadcom / Qualcomm / MediaTek
    '001B21': 'Intel', '3C970E': 'Intel', '4851B7': 'Intel', '8C8D28': 'Intel',
    'A4C494': 'Intel', 'D43D7E': 'Intel', 'F48C50': 'Intel',
    '00E04C': 'Realtek', '52544C': 'Realtek', '74DA38': 'Edimax / Realtek',
    '001018': 'Broadcom', 'B827EB': 'Raspberry Pi', 'DCA632': 'Raspberry Pi',
    'E45F01': 'Raspberry Pi', '28CDC1': 'Raspberry Pi', 'D83ADD': 'Raspberry Pi',
    // 路由器与网络设备
    '000AEB': 'TP-Link', '14CC20': 'TP-Link', '50C7BF': 'TP-Link', '60E327': 'TP-Link',
    '98DED0': 'TP-Link', 'B0BE76': 'TP-Link', 'C025E9': 'TP-Link', 'F4F26D': 'TP-Link',
    '001E10': 'Huawei', '00464B': 'Huawei', '2469A5': 'Huawei', '4846FB': 'Huawei',
    '70723C': 'Huawei', '88CEFA': 'Huawei', 'C8D15E': 'Huawei', 'E0247F': 'Huawei',
    '0017DF': 'Cisco', '001E13': 'Cisco', '002699': 'Cisco', 'F4CFE2': 'Cisco',
    '00146C': 'Netgear', '20E52A': 'Netgear', 'A00460': 'Netgear', 'C03F0E': 'Netgear',
    '000C43': 'ASUS / Ralink', '04D4C4': 'ASUS', '1C872C': 'ASUS', '2C4D54': 'ASUS',
    '50465D': 'ASUS', 'AC9E17': 'ASUS',
    '00156D': 'Ubiquiti', '0418D6': 'Ubiquiti', '24A43C': 'Ubiquiti', '788A20': 'Ubiquiti',
    '802AA8': 'Ubiquiti', 'F09FC2': 'Ubiquiti',
    '4C5E0C': 'MikroTik', '64D154': 'MikroTik', 'B869F4': 'MikroTik', 'D4CA6D': 'MikroTik',
    '00179A': 'D-Link', '1C7EE5': 'D-Link', 'C8BE19': 'D-Link',
    // 消费电子与 IoT
    '009EC8': 'Xiaomi', '286C07': 'Xiaomi', '34CE00': 'Xiaomi', '640980': 'Xiaomi',
    '7C1DD9': 'Xiaomi', 'F8A45F': 'Xiaomi',
    '240AC4': 'Espressif (ESP)', '30AEA4': 'Espressif (ESP)', '84CCA8': 'Espressif (ESP)',
    'A4CF12': 'Espressif (ESP)', 'C44F33': 'Espressif (ESP)', 'ECFABC': 'Espressif (ESP)',
    '001132': 'Synology', '9009D0': 'Synology',
    '001422': 'Dell', '18A99B': 'Dell', 'D4BED9': 'Dell',
    '001CC4': 'HP', '3CD92B': 'HP', '9457A5': 'HP',
    '0021CC': 'Lenovo', '54EE75': 'Lenovo', 'C85B76': 'Lenovo',
    '001599': 'Samsung', '5C0A5B': 'Samsung', '8C7712': 'Samsung', 'CC07AB': 'Samsung',
    '3C5AB4': 'Google', '546009': 'Google', 'F4F5D8': 'Google',
    '2857BE': 'Hikvision', '4419B6': 'Hikvision', 'C056E3': 'Hikvision'
};

function normalizeMac(mac) {
    if (typeof mac !== 'string') return '';
    const hex = mac.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (hex.length !== 12) return mac.trim();
    return hex.match(/.{2}/g).join(':');
}

function lookupVendor(mac) {
    if (typeof mac !== 'string') return 'Unknown';
    const hex = mac.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (hex.length < 6) return 'Unknown';
    const prefix = hex.slice(0, 6);
    if (OUI_VENDORS[prefix]) return OUI_VENDORS[prefix];
    // 本地管理地址（LAA，第二十六进制字符的 bit 1 为 1，如随机 MAC / 虚拟网卡）
    const firstByte = parseInt(prefix.slice(0, 2), 16);
    if (Number.isFinite(firstByte) && (firstByte & 0x02) !== 0 && (firstByte & 0x01) === 0) {
        return '随机 / 虚拟 MAC';
    }
    return 'Unknown';
}

/**
 * 解析 `arp -a`（Windows / Linux / macOS）或 `ip neigh` 输出为结构化列表。
 */
function parseArpOutput(text) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const seen = new Set();
    const entries = [];
    const lines = text.split(/\r?\n/);

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;

        // 1. Linux `ip neigh`: 192.168.1.1 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE
        let m = line.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+dev\s+(\S+)\s+lladdr\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s*(.*)$/);
        if (m && isValidIPv4(m[1])) {
            const mac = normalizeMac(m[3]);
            if (!seen.has(m[1])) {
                seen.add(m[1]);
                entries.push({ ip: m[1], mac, iface: m[2], state: (m[4] || '').trim() || 'REACHABLE', vendor: lookupVendor(mac) });
            }
            continue;
        }

        // 2. macOS / Linux `arp -a`: ? (192.168.1.1) at aa:bb:cc:dd:ee:ff [ether] on eth0
        m = line.match(/\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9A-Fa-f]{1,2}(?:[:-][0-9A-Fa-f]{1,2}){5})(?:.*?\bon\s+(\S+))?/i);
        if (m && isValidIPv4(m[1])) {
            const padded = m[2].split(/[:-]/).map(s => s.padStart(2, '0')).join(':').toUpperCase();
            if (!seen.has(m[1])) {
                seen.add(m[1]);
                entries.push({ ip: m[1], mac: padded, iface: m[3] || '-', state: '动态', vendor: lookupVendor(padded) });
            }
            continue;
        }

        // 3. Windows `arp -a`: 192.168.1.1           aa-bb-cc-dd-ee-ff     dynamic / 动态
        m = line.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5})\s+(\S+)/);
        if (m && isValidIPv4(m[1])) {
            const mac = normalizeMac(m[2]);
            if (mac === 'FF:FF:FF:FF:FF:FF') continue;
            if (!seen.has(m[1])) {
                seen.add(m[1]);
                entries.push({ ip: m[1], mac, iface: '-', state: m[3], vendor: lookupVendor(mac) });
            }
        }
    }

    return entries;
}

/**
 * 状态机：从逐行文本流中提取单行或多行缩进 JSON 对象（如 HRUFT v4.1.0 --detailed 汇总）。
 * 返回 { active, feed(line) }：
 * - feed(line) 返回 `{ type: 'json', data }`（完整 JSON）
 * - `{ type: 'buffering' }`（正在累积多行 JSON，不需要当普通日志输出）
 * - `{ type: 'text', line }`（普通文本行）
 */
function createJsonBlockExtractor(maxBytes = 256 * 1024) {
    let capturing = false;
    let depth = 0;
    let inString = false;
    let escape = false;
    let lines = [];
    let size = 0;

    function reset() {
        capturing = false;
        depth = 0;
        inString = false;
        escape = false;
        lines = [];
        size = 0;
    }

    function scanBraces(str) {
        for (let i = 0; i < str.length; i++) {
            const ch = str[i];
            if (escape) { escape = false; continue; }
            if (ch === '\\' && inString) { escape = true; continue; }
            if (ch === '"') { inString = !inString; continue; }
            if (inString) continue;
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
        }
    }

    return {
        get active() { return capturing; },
        reset,
        feed(rawLine) {
            const line = String(rawLine ?? '').trim();
            if (!capturing) {
                if (!line.startsWith('{')) return { type: 'text', line };
                capturing = true;
                depth = 0;
                inString = false;
                escape = false;
                lines = [];
                size = 0;
            }
            lines.push(line);
            size += line.length + 1;
            scanBraces(line);

            if (size > maxBytes || depth < 0) {
                const raw = lines.join('\n');
                reset();
                return { type: 'text', line: raw };
            }
            if (depth === 0) {
                const raw = lines.join('\n');
                reset();
                try {
                    return { type: 'json', data: JSON.parse(raw) };
                } catch (e) {
                    return { type: 'text', line: raw };
                }
            }
            return { type: 'buffering' };
        }
    };
}

/**
 * 自动更新状态 → 面向用户的一行提示。纯函数，供主进程与测试共用。
 */
function updaterMessage(state, version) {
    switch (state) {
        case 'downloaded':
            return { state, version, message: `新版本 ${version || ''} 已就绪，退出应用时将自动安装` };
        case 'available':
            return { state, version, message: '发现新版本，正在后台下载…' };
        case 'up-to-date':
            return { state, version, message: '已是最新版本' };
        case 'error':
            return { state, version, message: `检查更新失败: ${version || '未知错误'}` };
        default:
            return { state: state || 'unknown', version, message: '' };
    }
}

function formatNativeExitCode(code) {
    if (code === null || code === undefined || code === 0) return '';
    const unsigned = (Number(code) >>> 0);
    if (unsigned === 0xC0000135) {
        return '缺少运行时依赖 DLL (0xC0000135 / STATUS_DLL_NOT_FOUND)';
    }
    if (unsigned === 0xC000007B) {
        return '二进制架构或运行时不兼容 (0xC000007B / STATUS_INVALID_IMAGE_FORMAT)';
    }
    if (unsigned === 0xC0000142) {
        return 'DLL 初始化失败 (0xC0000142 / STATUS_DLL_INIT_FAILED)';
    }
    if (unsigned === 0xC0000005) {
        return '程序访问冲突崩溃 (0xC0000005 / STATUS_ACCESS_VIOLATION)';
    }
    return `退出码 ${code}`;
}

function formatIperfError(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const t = text.trim();
    const hints = [
        ['Connection refused', '❌ 连接被拒绝 - 请检查服务端是否已启动'],
        ['No route to host', '❌ 无法到达主机 - 请检查网络连接和IP地址'],
        ['Address already in use', '❌ 端口已被占用 - 请更换端口或关闭占用该端口的程序'],
        ['Permission denied', '❌ 权限不足 - 某些端口可能需要管理员权限或端口已被其他进程独占'],
        ['Cannot assign requested address', '❌ 无法绑定指定的本地地址 - 请检查绑定 IP 是否属于本机网卡'],
        ['expected reverse connect did not occur', '❌ 双向测试反向连接失败 - 请检查对端防火墙或指定独立的反向监听端口 (-L)'],
        ['listener bind failed', '❌ 服务端端口绑定失败 - 请检查端口是否被占用或绑定 IP 是否有效'],
        ['GLIBC_', '❌ 内置 iPerf 与当前系统 GLIBC 版本不兼容 - 请安装系统版 iperf (如 sudo apt install iperf)']
    ];
    for (const pair of hints) if (t.includes(pair[0])) return pair[1];
    return '⚠️ ' + t;
}

const COMMON_PORT_SERVICES = {
    20: 'FTP-Data', 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'SMTP',
    53: 'DNS', 67: 'DHCP', 80: 'HTTP', 110: 'POP3', 123: 'NTP',
    135: 'MSRPC', 139: 'NetBIOS', 143: 'IMAP', 161: 'SNMP', 389: 'LDAP',
    443: 'HTTPS', 445: 'SMB', 465: 'SMTPS', 514: 'Syslog', 554: 'RTSP',
    587: 'SMTP-Sub', 636: 'LDAPS', 873: 'rsync', 993: 'IMAPS', 995: 'POP3S',
    1080: 'SOCKS', 1433: 'MSSQL', 1521: 'Oracle', 1883: 'MQTT', 2049: 'NFS',
    2181: 'ZooKeeper', 2375: 'Docker', 2376: 'Docker-TLS', 3000: 'Web/Dev',
    3128: 'Squid', 3306: 'MySQL', 3389: 'RDP', 4369: 'EPMD', 5000: 'UPnP/Dev',
    5173: 'Vite', 5201: 'iPerf', 5202: 'HRUFT', 5432: 'PostgreSQL',
    5672: 'AMQP', 5900: 'VNC', 6379: 'Redis', 6443: 'K8s-API', 7000: 'FRP',
    8000: 'HTTP-Alt', 8080: 'HTTP-Proxy', 8443: 'HTTPS-Alt', 8888: 'HTTP-Alt',
    9000: 'FastCGI/MinIO', 9090: 'Prometheus', 9200: 'Elasticsearch',
    11211: 'Memcached', 27017: 'MongoDB'
};

function lookupPortService(port) {
    return COMMON_PORT_SERVICES[Number(port)] || 'Unknown';
}

/**
 * 解析端口表达式（如 "22, 80, 443, 8000-8010" 或数组），去重升序返回。
 */
function parsePortSpec(spec, maxPorts = 1024) {
    const set = new Set();
    const tokens = Array.isArray(spec)
        ? spec.map(String)
        : String(spec ?? '').split(/[,;\s]+/).filter(Boolean);

    if (!tokens.length) throw new Error('请输入至少一个端口号或端口范围');

    for (const token of tokens) {
        if (/^\d+$/.test(token)) {
            const p = Number(token);
            if (!isValidPort(p)) throw new Error(`无效端口号: ${token}`);
            set.add(p);
        } else if (/^(\d+)-(\d+)$/.test(token)) {
            const [, aStr, bStr] = token.match(/^(\d+)-(\d+)$/);
            const start = Number(aStr);
            const end = Number(bStr);
            if (!isValidPort(start) || !isValidPort(end) || start > end) {
                throw new Error(`无效端口范围: ${token}`);
            }
            if (set.size + (end - start + 1) > maxPorts) {
                throw new Error(`单次最多探测 ${maxPorts} 个端口`);
            }
            for (let p = start; p <= end; p++) set.add(p);
        } else {
            throw new Error(`无法识别的端口格式: ${token}`);
        }
        if (set.size > maxPorts) throw new Error(`单次最多探测 ${maxPorts} 个端口`);
    }

    return Array.from(set).sort((a, b) => a - b);
}

const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'PTR', 'ALL'];

function isValidDnsRecordType(type) {
    return typeof type === 'string' && DNS_RECORD_TYPES.includes(type.toUpperCase());
}

function tracerouteArgs(target, maxHops, platform, tool) {
    if (!isValidTarget(target)) throw new Error('无效的路由追踪目标地址');
    const hops = clampInt(maxHops, 1, 64, 30);
    if (platform === 'win32') {
        return { cmd: 'tracert', args: ['-d', '-h', String(hops), '-w', '1000', target] };
    }
    if (tool === 'tracepath') {
        return { cmd: 'tracepath', args: ['-n', '-m', String(hops), target] };
    }
    return { cmd: 'traceroute', args: ['-n', '-m', String(hops), '-w', '2', target] };
}

/**
 * 解析 tracert / traceroute / tracepath 单行输出为结构化跳点。
 * 非跳点行（标题、空行）返回 null。
 */
function parseTracerouteLine(rawLine) {
    if (typeof rawLine !== 'string') return null;
    const line = rawLine.trim();
    if (!line) return null;
    // 忽略 Linux tracepath 的本机 PMTU 提示行（如 "1?: [LOCALHOST] pmtu 1500"）
    if (/^\d{1,2}\?:/.test(line) && /\[LOCALHOST\]|pmtu/i.test(line)) return null;

    // 匹配以跳数开头的行（traceroute/tracert: "1  192.168.1.1  1.2 ms ..." 或 tracepath: "1:  192.168.1.1  1.2ms"）
    const head = line.match(/^(\d{1,2})\??:?\s+(.+)$/);
    if (!head) return null;
    const hop = parseInt(head[1], 10);
    if (!Number.isFinite(hop) || hop < 1 || hop > 64) return null;
    const rest = head[2].trim();

    if (/no reply/i.test(rest) || /^(\*\s*){1,4}(Request timed out\.?|请求超时。?)?$/i.test(rest)) {
        return { hop, host: '*', rtts: [], avgMs: null, timeout: true };
    }

    const ipMatch = rest.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
    const host = ipMatch && isValidIPv4(ipMatch[1]) ? ipMatch[1] : (rest.split(/\s+/)[0] || '*');

    const rtts = [];
    const rttRegex = /(?:<\s*)?([\d.]+)\s*ms/gi;
    let m;
    while ((m = rttRegex.exec(rest)) !== null) {
        const val = parseFloat(m[1]);
        if (Number.isFinite(val)) rtts.push(val);
    }

    const avgMs = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : null;
    return { hop, host, rtts, avgMs, timeout: host === '*' && rtts.length === 0 };
}

/**
 * 若目标目录已有同名文件，自动生成 "name (1).ext" 避免静默覆盖。
 */
function resolveUniqueFileName(fileName, existsFn) {
    const clean = safeFileName(fileName);
    if (typeof existsFn !== 'function' || !existsFn(clean)) return clean;
    const dot = clean.lastIndexOf('.');
    const hasExt = dot > 0 && dot < clean.length - 1;
    const stem = hasExt ? clean.slice(0, dot) : clean;
    const ext = hasExt ? clean.slice(dot) : '';
    for (let i = 1; i <= 9999; i++) {
        const candidate = `${stem} (${i})${ext}`;
        if (!existsFn(candidate)) return candidate;
    }
    return `${stem}_${Date.now()}${ext}`;
}

/**
 * IPv4 / CIDR 子网计算器。
 * 支持 calculateSubnet('192.168.1.35/26') 或 calculateSubnet('192.168.1.35', '255.255.255.192') / '/26' / '26'。
 */
function calculateSubnet(ipOrCidr, maskInput) {
    const raw = String(ipOrCidr ?? '').trim();
    if (!raw) throw new Error('请输入 IP 地址或 CIDR (如 192.168.1.1/24)');

    let ipPart = raw;
    let maskPart = maskInput !== undefined && maskInput !== null ? String(maskInput).trim() : '';
    if (raw.includes('/')) {
        const parts = raw.split('/');
        if (parts.length !== 2) throw new Error('无效的 CIDR 格式');
        ipPart = parts[0].trim();
        if (!maskPart) maskPart = '/' + parts[1].trim();
    }
    if (!isValidIPv4(ipPart)) throw new Error('无效的 IPv4 地址');

    const toInt = (str) => {
        const p = str.split('.').map(Number);
        return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
    };
    const toStr = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    const toBin = (n) => [
        ((n >>> 24) & 255).toString(2).padStart(8, '0'),
        ((n >>> 16) & 255).toString(2).padStart(8, '0'),
        ((n >>> 8) & 255).toString(2).padStart(8, '0'),
        (n & 255).toString(2).padStart(8, '0')
    ].join('.');

    let prefix = 24;
    if (maskPart) {
        if (/^\/?\d{1,2}$/.test(maskPart)) {
            prefix = Number(maskPart.replace('/', ''));
            if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
                throw new Error('前缀长度必须在 0–32 之间');
            }
        } else if (isValidIPv4(maskPart)) {
            const mInt = toInt(maskPart);
            const inv = (~mInt) >>> 0;
            if (mInt !== 0xFFFFFFFF && ((inv + 1) & inv) !== 0) {
                throw new Error('子网掩码不是连续的有效掩码');
            }
            let bits = 0;
            for (let i = 31; i >= 0; i--) {
                if ((mInt >>> i) & 1) bits++;
                else break;
            }
            prefix = bits;
        } else {
            throw new Error('无效的子网掩码或前缀长度');
        }
    }

    const ipInt = toInt(ipPart);
    const maskInt = prefix === 0 ? 0 : ((0xFFFFFFFF << (32 - prefix)) >>> 0);
    const wildcardInt = (~maskInt) >>> 0;
    const networkInt = (ipInt & maskInt) >>> 0;
    const broadcastInt = (networkInt | wildcardInt) >>> 0;
    const totalAddresses = prefix === 0 ? 4294967296 : (wildcardInt + 1);
    const usableHosts = prefix === 32 ? 1 : prefix === 31 ? 2 : Math.max(0, totalAddresses - 2);
    const firstHostInt = prefix >= 31 ? networkInt : ((networkInt + 1) >>> 0);
    const lastHostInt = prefix >= 31 ? broadcastInt : ((broadcastInt - 1) >>> 0);

    const firstOctet = (ipInt >>> 24) & 255;
    const secondOctet = (ipInt >>> 16) & 255;
    let ipClass = 'A';
    if (firstOctet >= 128 && firstOctet <= 191) ipClass = 'B';
    else if (firstOctet >= 192 && firstOctet <= 223) ipClass = 'C';
    else if (firstOctet >= 224 && firstOctet <= 239) ipClass = 'D (组播)';
    else if (firstOctet >= 240) ipClass = 'E (保留)';

    let scope = '公网地址';
    if (firstOctet === 10 || (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) || (firstOctet === 192 && secondOctet === 168)) {
        scope = 'RFC 1918 私有局域网';
    } else if (firstOctet === 127) {
        scope = '本机环回 (Loopback)';
    } else if (firstOctet === 169 && secondOctet === 254) {
        scope = '链路本地 (APIPA)';
    } else if (firstOctet === 100 && secondOctet >= 64 && secondOctet <= 127) {
        scope = 'CGNAT 共享地址 (RFC 6598)';
    } else if (firstOctet >= 224) {
        scope = '组播 / 保留地址';
    }

    // 子网等分预览（拆为 4 个或 2 个子网）
    const subnets = [];
    if (prefix <= 30) {
        const splitBits = prefix <= 30 ? Math.min(2, 32 - prefix) : 0;
        const newPrefix = prefix + splitBits;
        const count = 1 << splitBits;
        const step = 1 << (32 - newPrefix);
        for (let i = 0; i < count; i++) {
            const netI = (networkInt + i * step) >>> 0;
            const bcI = (netI + step - 1) >>> 0;
            subnets.push({
                cidr: `${toStr(netI)}/${newPrefix}`,
                range: newPrefix >= 31
                    ? `${toStr(netI)} – ${toStr(bcI)}`
                    : `${toStr((netI + 1) >>> 0)} – ${toStr((bcI - 1) >>> 0)}`,
                usable: newPrefix === 32 ? 1 : newPrefix === 31 ? 2 : Math.max(0, step - 2)
            });
        }
    }

    return {
        ip: ipPart,
        prefix,
        cidr: `${toStr(networkInt)}/${prefix}`,
        netmask: toStr(maskInt),
        wildcard: toStr(wildcardInt),
        network: toStr(networkInt),
        broadcast: toStr(broadcastInt),
        firstHost: toStr(firstHostInt),
        lastHost: toStr(lastHostInt),
        totalAddresses,
        usableHosts,
        ipClass,
        scope,
        binaryMask: toBin(maskInt),
        subnets
    };
}

/**
 * 构造标准 102 字节 Wake-on-LAN 魔术包（6×0xFF + 16×MAC）。
 */
function buildWolPacket(mac) {
    if (typeof mac !== 'string') throw new Error('无效的 MAC 地址');
    const hex = mac.replace(/[^0-9A-Fa-f]/g, '');
    if (hex.length !== 12) throw new Error('无效的 MAC 地址（需 12 位十六进制字符）');
    const macBuf = Buffer.from(hex, 'hex');
    const packet = Buffer.alloc(6 + 16 * 6, 0xff);
    for (let i = 0; i < 16; i++) {
        macBuf.copy(packet, 6 + i * 6);
    }
    return packet;
}

/**
 * 校验 HTTP/HTTPS URL（仅允许 http: 和 https: 协议）。
 */
function isValidHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) return false;
    try {
        const u = new URL(rawUrl.trim());
        return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
    } catch (e) {
        return false;
    }
}

/**
 * 解析 Linux `ss -tulnp` / `netstat -tulnp`、Windows `netstat -ano`、macOS `lsof` 的本机监听端口输出。
 */
function parseListeningPorts(text) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const seen = new Set();
    const list = [];

    const addEntry = (protocol, address, port, pid, processName) => {
        const p = Number(port);
        if (!isValidPort(p)) return;
        const proto = String(protocol || 'TCP').toUpperCase().replace(/6$/, '');
        const addr = String(address || '*').replace(/^\[|\]$/g, '') || '*';
        const key = `${proto}:${addr}:${p}`;
        if (seen.has(key)) return;
        seen.add(key);
        list.push({
            protocol: proto,
            address: addr,
            port: p,
            service: lookupPortService(p),
            pid: pid ? String(pid) : '-',
            process: processName || '-'
        });
    };

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;

        // 1. Linux `ss -tulnp`:
        // tcp   LISTEN 0 0 127.0.0.1:38091 0.0.0.0:* users:(("node",pid=123,fd=13))
        let m = line.match(/^(tcp|udp|tcp6|udp6)\s+(LISTEN|UNCONN)\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+(.*))?$/i);
        if (m) {
            const local = m[3];
            const colon = local.lastIndexOf(':');
            if (colon > 0) {
                const addr = local.slice(0, colon);
                const port = local.slice(colon + 1);
                const procInfo = m[4] || '';
                const nameMatch = procInfo.match(/"([^"]+)"/);
                const pidMatch = procInfo.match(/pid=(\d+)/);
                addEntry(m[1], addr, port, pidMatch ? pidMatch[1] : '-', nameMatch ? nameMatch[1] : '-');
            }
            continue;
        }

        // 2. Linux `netstat -tulnp`:
        // tcp 0 0 127.0.0.1:38091 0.0.0.0:* LISTEN 10653/node
        m = line.match(/^(tcp6?|udp6?)\s+\d+\s+\d+\s+(\S+)\s+\S+\s+(?:(LISTEN)\s+)?(\d+\/\S+|-)?$/i);
        if (m) {
            if (m[1].toLowerCase().startsWith('tcp') && m[3] !== 'LISTEN') continue;
            const local = m[2];
            const colon = local.lastIndexOf(':');
            if (colon > 0) {
                const addr = local.slice(0, colon);
                const port = local.slice(colon + 1);
                let pid = '-', proc = '-';
                if (m[4] && m[4].includes('/')) {
                    const idx = m[4].indexOf('/');
                    pid = m[4].slice(0, idx);
                    proc = m[4].slice(idx + 1);
                }
                addEntry(m[1], addr, port, pid, proc);
            }
            continue;
        }

        // 3. Windows `netstat -ano`:
        // TCP    0.0.0.0:135     0.0.0.0:0      LISTENING       912
        // UDP    0.0.0.0:5353    *:*                            4120
        m = line.match(/^(TCP|UDP)\s+(\S+)\s+(\S+)\s+(?:(LISTENING)\s+)?(\d+)$/i);
        if (m) {
            if (m[1].toUpperCase() === 'TCP' && (!m[4] || m[4].toUpperCase() !== 'LISTENING')) continue;
            const local = m[2];
            const colon = local.lastIndexOf(':');
            if (colon > 0) {
                addEntry(m[1], local.slice(0, colon), local.slice(colon + 1), m[5], '-');
            }
            continue;
        }

        // 4. macOS `lsof -nP -iTCP -sTCP:LISTEN`:
        // node    12345 user   22u  IPv4 0x...  0t0  TCP 127.0.0.1:3000 (LISTEN)
        m = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+IPv[46]\s+\S+\s+\S+\s+(TCP|UDP)\s+(\S+)(?:\s+\(LISTEN\))?$/i);
        if (m) {
            const local = m[4];
            const colon = local.lastIndexOf(':');
            if (colon > 0) {
                addEntry(m[3], local.slice(0, colon), local.slice(colon + 1), m[2], m[1]);
            }
        }
    }

    return list.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

/**
 * 识别常见虚拟网卡（Docker / veth / VMware / VirtualBox / Hyper-V / WSL / VPN / Loopback）。
 */
function detectVirtualInterface(name, mac) {
    const n = String(name || '');
    const patterns = [
        [/^(lo|lo\d+|Loopback)/i, '环回接口'],
        [/^(docker\d*|br-[0-9a-f]+|veth[0-9a-f]+)/i, 'Docker / 容器'],
        [/^(vmnet\d*|VMware)/i, 'VMware'],
        [/^(vboxnet\d*|VirtualBox)/i, 'VirtualBox'],
        [/^(vEthernet|Hyper-V|WSL)/i, 'Hyper-V / WSL'],
        [/^(virbr\d*|vnet\d*|tap\d*)/i, 'KVM / 桥接'],
        [/^(utun\d*|tun\d*|wg\d*|tailscale\d*|zt\w+|ppp\d*|WireGuard|OpenVPN|Clash|Meta)/i, 'VPN / 隧道']
    ];
    for (const [re, label] of patterns) {
        if (re.test(n)) return { isVirtual: true, virtualType: label };
    }
    const vendor = lookupVendor(mac);
    if (/VMware|VirtualBox|QEMU|Hyper-V|Docker|Xen/i.test(vendor)) {
        return { isVirtual: true, virtualType: vendor };
    }
    return { isVirtual: false, virtualType: '' };
}

/**
 * 解析 Linux `/proc/net/dev` 或 macOS `netstat -ibn` 网卡收发字节/包计数。
 */
function parseNicStats(text, platform) {
    const stats = {};
    if (typeof text !== 'string' || !text.trim()) return stats;
    const lines = text.split(/\r?\n/);

    if (platform === 'darwin') {
        // Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
        for (const raw of lines) {
            const cols = raw.trim().split(/\s+/);
            if (cols.length < 10 || cols[0] === 'Name') continue;
            if (!cols[2] || !cols[2].startsWith('<Link#')) continue;
            const name = cols[0];
            const mtu = parseInt(cols[1], 10);
            const hasAddr = cols.length >= 11;
            const offset = hasAddr ? 4 : 3;
            stats[name] = {
                mtu: Number.isFinite(mtu) ? mtu : null,
                rxPackets: Number(cols[offset]) || 0,
                rxErrors: Number(cols[offset + 1]) || 0,
                rxBytes: Number(cols[offset + 2]) || 0,
                txPackets: Number(cols[offset + 3]) || 0,
                txErrors: Number(cols[offset + 4]) || 0,
                txBytes: Number(cols[offset + 5]) || 0
            };
        }
        return stats;
    }

    // Linux /proc/net/dev: "eth0: rxBytes rxPkts rxErrs ... txBytes txPkts txErrs ..."
    for (const raw of lines) {
        const idx = raw.indexOf(':');
        if (idx < 0) continue;
        const name = raw.slice(0, idx).trim();
        const cols = raw.slice(idx + 1).trim().split(/\s+/);
        if (cols.length < 11) continue;
        stats[name] = {
            rxBytes: Number(cols[0]) || 0,
            rxPackets: Number(cols[1]) || 0,
            rxErrors: Number(cols[2]) || 0,
            txBytes: Number(cols[8]) || 0,
            txPackets: Number(cols[9]) || 0,
            txErrors: Number(cols[10]) || 0
        };
    }
    return stats;
}

/**
 * 解析 Linux `ip route`、Windows `route print -4`、macOS `netstat -rn` 路由表。
 */
function parseRouteTable(text) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const routes = [];
    const lines = text.split(/\r?\n/);

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;

        // 1. Linux `ip route`:
        // default via 192.168.1.1 dev eth0 proto dhcp metric 100
        // 192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.24 metric 100
        if (/^(default|\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?)\s+(via|dev)\s+/i.test(line)) {
            const dest = line.split(/\s+/)[0];
            const viaM = line.match(/\bvia\s+(\S+)/);
            const devM = line.match(/\bdev\s+(\S+)/);
            const srcM = line.match(/\bsrc\s+(\S+)/);
            const metM = line.match(/\bmetric\s+(\d+)/);
            routes.push({
                destination: dest === 'default' ? '0.0.0.0/0' : dest,
                gateway: viaM ? viaM[1] : '直连 (On-link)',
                iface: devM ? devM[1] : '-',
                source: srcM ? srcM[1] : '',
                metric: metM ? Number(metM[1]) : null,
                isDefault: dest === 'default' || dest === '0.0.0.0/0'
            });
            continue;
        }

        // 2. Windows `route print -4`:
        // 0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.24     25
        let m = line.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\S+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)$/);
        if (m && isValidIPv4(m[1]) && isValidIPv4(m[2])) {
            const isDefault = m[1] === '0.0.0.0' && m[2] === '0.0.0.0';
            routes.push({
                destination: isDefault ? '0.0.0.0/0' : `${m[1]} (${m[2]})`,
                gateway: isValidIPv4(m[3]) ? m[3] : '直连 (On-link)',
                iface: m[4],
                source: m[4],
                metric: Number(m[5]),
                isDefault
            });
            continue;
        }

        // 3. macOS `netstat -rn -f inet`:
        // default            192.168.1.1        UGScg              en0
        m = line.match(/^(default|\d{1,3}(?:\.\d{1,3}){0,3}(?:\/\d{1,2})?)\s+(\S+)\s+([A-Za-z]+)\s+(?:\d+\s+\d+\s+)?(\S+)$/);
        if (m && /^[UGRHLWS]/i.test(m[3])) {
            const isDefault = m[1] === 'default' || m[1] === '0.0.0.0/0';
            routes.push({
                destination: isDefault ? '0.0.0.0/0' : m[1],
                gateway: isValidIPv4(m[2]) ? m[2] : m[2],
                iface: m[4],
                source: '',
                metric: null,
                isDefault
            });
        }
    }

    return routes;
}

function extractDefaultGateway(routes) {
    if (!Array.isArray(routes)) return null;
    const def = routes.find(r => r.isDefault && isValidIPv4(r.gateway));
    return def ? { gateway: def.gateway, iface: def.iface } : null;
}

/**
 * 报文辅助工具：HEX 解析、编码转换、大小端字节序转换与 CRC/校验和计算。
 */
function parseHexString(input) {
    const cleaned = String(input ?? '')
        .replace(/0x/gi, '')
        .replace(/[\s,:\-_;]+/g, '');
    if (!cleaned) return Buffer.alloc(0);
    if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
        throw new Error('HEX 包含非法字符（仅允许 0-9, A-F 与空格/逗号/0x 前缀）');
    }
    if (cleaned.length % 2 !== 0) {
        throw new Error('HEX 字节长度必须为偶数（例如 0A 1B）');
    }
    return Buffer.from(cleaned, 'hex');
}

function bufferToHex(buf, sep = ' ') {
    if (!Buffer.isBuffer(buf) || !buf.length) return '';
    const hex = buf.toString('hex').toUpperCase();
    return sep ? hex.match(/.{2}/g).join(sep) : hex;
}

function convertDataFormat(input, fromFormat, toFormat) {
    const src = String(input ?? '');
    let buf;
    switch (String(fromFormat || 'utf8').toLowerCase()) {
        case 'hex':
            buf = parseHexString(src);
            break;
        case 'base64': {
            const norm = src.replace(/\s+/g, '');
            if (norm && !/^[A-Za-z0-9+/]*={0,2}$/.test(norm)) throw new Error('无效的 Base64 字符串');
            buf = Buffer.from(norm, 'base64');
            break;
        }
        case 'ascii':
            buf = Buffer.from(src, 'latin1');
            break;
        case 'utf8':
        default:
            buf = Buffer.from(src, 'utf8');
            break;
    }

    switch (String(toFormat || 'hex').toLowerCase()) {
        case 'hex':
            return { ok: true, output: bufferToHex(buf, ' '), byteLength: buf.length };
        case 'base64':
            return { ok: true, output: buf.toString('base64'), byteLength: buf.length };
        case 'ascii': {
            let out = '';
            for (let i = 0; i < buf.length; i++) {
                const b = buf[i];
                out += (b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13 ? String.fromCharCode(b) : '.';
            }
            return { ok: true, output: out, byteLength: buf.length };
        }
        case 'utf8':
        default:
            return { ok: true, output: buf.toString('utf8'), byteLength: buf.length };
    }
}

function swapEndian(hexInput, wordSize = 2) {
    const size = [2, 4, 8].includes(Number(wordSize)) ? Number(wordSize) : 2;
    const buf = parseHexString(hexInput);
    if (!buf.length) return '';
    if (buf.length % size !== 0) {
        throw new Error(`字节数 (${buf.length}) 必须是 ${size} 字节的整数倍`);
    }
    const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i += size) {
        for (let j = 0; j < size; j++) {
            out[i + j] = buf[i + size - 1 - j];
        }
    }
    return bufferToHex(out, ' ');
}

function decodeBinaryNumbers(hexInput) {
    const buf = parseHexString(hexInput);
    const result = { byteLength: buf.length };
    if (buf.length >= 2) {
        result.uint16BE = buf.readUInt16BE(0);
        result.uint16LE = buf.readUInt16LE(0);
        result.int16BE = buf.readInt16BE(0);
        result.int16LE = buf.readInt16LE(0);
    }
    if (buf.length >= 4) {
        result.uint32BE = buf.readUInt32BE(0);
        result.uint32LE = buf.readUInt32LE(0);
        result.int32BE = buf.readInt32BE(0);
        result.int32LE = buf.readInt32LE(0);
        result.float32BE = Number(buf.readFloatBE(0).toPrecision(7));
        result.float32LE = Number(buf.readFloatLE(0).toPrecision(7));
    }
    return result;
}

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function computeChecksums(input, encoding = 'hex') {
    const buf = String(encoding).toLowerCase() === 'hex'
        ? parseHexString(input)
        : Buffer.from(String(input ?? ''), 'utf8');

    // CRC-8 (SMBUS / poly 0x07)
    let crc8 = 0x00;
    // CRC-16/MODBUS (poly 0xA001, init 0xFFFF)
    let crc16Modbus = 0xFFFF;
    // CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
    let crc16Ccitt = 0xFFFF;
    // CRC-32 (IEEE 802.3)
    let crc32 = 0xFFFFFFFF;
    // Sum8 & XOR8 (BCC)
    let sum8 = 0;
    let xor8 = 0;

    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        sum8 = (sum8 + b) & 0xFF;
        xor8 = (xor8 ^ b) & 0xFF;

        crc8 ^= b;
        for (let j = 0; j < 8; j++) crc8 = (crc8 & 0x80) ? (((crc8 << 1) ^ 0x07) & 0xFF) : ((crc8 << 1) & 0xFF);

        crc16Modbus ^= b;
        for (let j = 0; j < 8; j++) crc16Modbus = (crc16Modbus & 1) ? ((crc16Modbus >>> 1) ^ 0xA001) : (crc16Modbus >>> 1);

        crc16Ccitt ^= (b << 8);
        for (let j = 0; j < 8; j++) crc16Ccitt = (crc16Ccitt & 0x8000) ? (((crc16Ccitt << 1) ^ 0x1021) & 0xFFFF) : ((crc16Ccitt << 1) & 0xFFFF);

        crc32 = CRC32_TABLE[(crc32 ^ b) & 0xFF] ^ (crc32 >>> 8);
    }
    crc32 = (crc32 ^ 0xFFFFFFFF) >>> 0;

    const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0');
    const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0');
    const hex8 = n => n.toString(16).toUpperCase().padStart(8, '0');
    const modbusLo = hex2(crc16Modbus & 0xFF);
    const modbusHi = hex2((crc16Modbus >>> 8) & 0xFF);

    return {
        byteLength: buf.length,
        crc8: `0x${hex2(crc8)}`,
        crc16Modbus: `0x${hex4(crc16Modbus)}`,
        crc16ModbusLE: `${modbusLo} ${modbusHi}`,
        crc16Ccitt: `0x${hex4(crc16Ccitt)}`,
        crc32: `0x${hex8(crc32)}`,
        sum8: `0x${hex2(sum8)}`,
        xor8: `0x${hex2(xor8)}`
    };
}

/**
 * 生成可离线浏览/打印的独立 HTML 测试报告（严格转义防 XSS）。
 */
function generateHtmlReport(report) {
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
    const r = report || {};
    const title = esc(r.title || 'NetTestTool Pro 测试报告');
    const createdAt = esc(r.timestamp || new Date().toISOString());
    const isCancelled = Boolean(r.cancelled || r.status === 'cancelled' || r.verdict === 'CANCELLED');
    const statusText = isCancelled
        ? '已取消 (CANCELLED)'
        : (r.passed === false ? '未通过 (FAIL)' : (r.passed === true ? '通过 (PASS)' : '已完成'));
    const statusColor = isCancelled ? '#f59e0b' : (r.passed === false ? '#ef4444' : '#10b981');

    const metaRows = Object.entries(r.params || {})
        .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`)
        .join('');

    const metricRows = Object.entries(r.metrics || {})
        .map(([k, v]) => `<div class="kpi"><div class="kpi-k">${esc(k)}</div><div class="kpi-v">${esc(v)}</div></div>`)
        .join('');

    const stepRows = Array.isArray(r.steps) && r.steps.length
        ? `<h2>执行明细</h2><table><thead><tr><th>#</th><th>测试项</th><th>目标 / 参数</th><th>结果摘要</th><th>验收</th></tr></thead><tbody>${r.steps.map((s, idx) => {
            const stepCancelled = Boolean(s.cancelled || s.status === 'cancelled' || s.verdict === 'CANCELLED');
            const stepUnknown = Boolean(s.status === 'unknown' || s.verdict === 'UNKNOWN');
            const stepColor = (stepCancelled || stepUnknown) ? '#f59e0b' : (s.passed ? '#10b981' : '#ef4444');
            const stepLabel = stepCancelled ? 'CANCELLED' : (stepUnknown ? 'UNKNOWN' : (s.passed ? 'PASS' : 'FAIL'));
            return `<tr><td>${idx + 1}</td><td>${esc(s.name || s.type)}</td><td>${esc(s.target || '')}</td><td>${esc(s.summary || '')}</td><td style="color:${stepColor};font-weight:600">${stepLabel}</td></tr>`;
        }).join('')}</tbody></table>`
        : '';

    const logBlock = r.logs
        ? `<h2>原始日志</h2><pre>${esc(Array.isArray(r.logs) ? r.logs.join('\n') : String(r.logs))}</pre>`
        : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0f14; color: #e6edf3; margin: 0; padding: 32px; line-height: 1.6; }
  .wrap { max-width: 960px; margin: 0 auto; background: #141a22; border: 1px solid #263140; border-radius: 12px; padding: 28px 32px; }
  .head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #263140; padding-bottom: 16px; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 20px; }
  .meta { color: #8b949e; font-size: 13px; margin-top: 4px; }
  .badge { padding: 4px 12px; border-radius: 999px; font-weight: 600; font-size: 13px; color: #fff; background: ${statusColor}; }
  h2 { font-size: 15px; margin: 22px 0 10px; color: #22b8cf; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
  .kpi { background: #0e1319; border: 1px solid #263140; border-radius: 8px; padding: 12px 14px; }
  .kpi-k { font-size: 12px; color: #8b949e; }
  .kpi-v { font-size: 17px; font-weight: 600; font-family: monospace; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { border: 1px solid #263140; padding: 8px 12px; text-align: left; }
  th { background: #10161e; color: #9aa7b4; }
  pre { background: #0a0e13; border: 1px solid #263140; border-radius: 8px; padding: 14px; overflow-x: auto; font-size: 12px; color: #c9d1d9; }
  @media print { body { background: #fff; color: #111; } .wrap { border: none; background: #fff; } .kpi, pre, th { background: #f6f8fa; color: #111; } }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div><h1>${title}</h1><div class="meta">类型: ${esc(r.category || '测试记录')} · 生成时间: ${createdAt}</div></div>
    <span class="badge">${statusText}</span>
  </div>
  ${metricRows ? `<h2>核心指标</h2><div class="kpis">${metricRows}</div>` : ''}
  ${metaRows ? `<h2>测试参数</h2><table><tbody>${metaRows}</tbody></table>` : ''}
  ${stepRows}
  ${logBlock}
</div>
</body>
</html>`;
}

/**
 * 计算数值数组的百分位数（如 P50 / P95 / P99，用于 Ping 尾部延迟评估）。
 */
function computePercentile(values, percentile) {
    if (!Array.isArray(values) || !values.length) return null;
    const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!nums.length) return null;
    const p = Math.min(100, Math.max(0, Number(percentile) || 0));
    if (nums.length === 1) return nums[0];
    const idx = Math.ceil((p / 100) * nums.length) - 1;
    return nums[Math.max(0, Math.min(nums.length - 1, idx))];
}

/**
 * 单次解析完成格式转换 + 全套 CRC/校验和 + 大小端翻转与二进制数值解码（减少多次 IPC 往返）。
 */
function analyzePacketBundle(opts = {}) {
    const { input = '', from = 'hex', to = 'base64', wordSize = 2 } = opts;
    const converted = convertDataFormat(input, from, to);
    const hexOut = String(from).toLowerCase() === 'hex'
        ? bufferToHex(parseHexString(input), ' ')
        : convertDataFormat(input, from, 'hex').output;
    const checksums = computeChecksums(hexOut, 'hex');
    let endian = { ok: false, swapped: '', decoded: null, error: null };
    if (hexOut) {
        try {
            endian = {
                ok: true,
                swapped: swapEndian(hexOut, wordSize),
                decoded: decodeBinaryNumbers(hexOut),
                error: null
            };
        } catch (err) {
            endian = {
                ok: false,
                swapped: '',
                decoded: decodeBinaryNumbers(hexOut),
                error: err.message
            };
        }
    }
    return {
        ok: true,
        converted,
        hex: hexOut,
        checksums,
        endian
    };
}

const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2']);

/**
 * HTTP 重定向安全处理：
 * - 跨来源 (origin 变化) 或 HTTPS → HTTP 协议降级时，默认移除 Authorization / Proxy-Authorization / Cookie 等敏感头；
 * - 始终移除旧 Host 头，避免跨主机转发错误的 Host；
 * - 303 及 POST 遇到 301/302 时按 RFC 9110 切换为 GET 并丢弃请求体及相关实体头；
 * - 返回明确的脱敏记录与安全提示。
 */
function prepareRedirectHeaders(headers, fromUrl, toUrl, statusCode, method = 'GET') {
    const prev = new URL(fromUrl);
    const next = new URL(toUrl);
    const crossOrigin = prev.origin !== next.origin;
    const downgraded = prev.protocol === 'https:' && next.protocol === 'http:';
    const shouldStripSensitive = crossOrigin || downgraded;

    let nextMethod = String(method || 'GET').toUpperCase();
    let dropBody = false;
    if (statusCode === 303 || ((statusCode === 301 || statusCode === 302) && nextMethod === 'POST')) {
        nextMethod = 'GET';
        dropBody = true;
    }

    const nextHeaders = {};
    const strippedHeaders = [];
    for (const [k, v] of Object.entries(headers || {})) {
        const lower = k.toLowerCase();
        if (lower === 'host') continue;
        if (dropBody && (lower === 'content-length' || lower === 'content-type' || lower === 'transfer-encoding')) {
            continue;
        }
        if (shouldStripSensitive && SENSITIVE_REDIRECT_HEADERS.has(lower)) {
            strippedHeaders.push(k);
            continue;
        }
        nextHeaders[k] = v;
    }

    const warnings = [];
    if (downgraded) {
        warnings.push(
            `检测到 HTTPS → HTTP 协议降级 (${prev.origin} → ${next.origin})，后续明文传输存在风险` +
            (strippedHeaders.length ? `，已自动移除敏感请求头 (${strippedHeaders.join(', ')})` : '')
        );
    } else if (crossOrigin && strippedHeaders.length) {
        warnings.push(
            `跨来源重定向 (${prev.origin} → ${next.origin}) 已默认移除敏感请求头: ${strippedHeaders.join(', ')}`
        );
    }

    return {
        headers: nextHeaders,
        method: nextMethod,
        dropBody,
        crossOrigin,
        downgraded,
        strippedHeaders,
        warnings
    };
}

module.exports = {
    MARKER, ACK_MARKER, MAX_META_BYTES,
    TCP_PROTOCOL_VERSION, TCP_PROTOCOL_MIN_VERSION,
    isValidIPv4, isValidHost, isValidTarget, isValidPort, clampInt, clampNum,
    pingArgs, scanPingArgs, iperfServerArgs, iperfClientArgs,
    hruftSendArgs, hruftRecvArgs,
    safeFileName, resolveUniqueFileName,
    createMetadata, createMetadataParser, createTransferAck, parseTransferAck,
    toBytes, formatFileSize, bandwidthToMbps, parseIperfLine, parseIperfConnectionLine, parseProgressLine,
    parsePingRtt, normalizeMac, lookupVendor, parseArpOutput, createJsonBlockExtractor,
    lookupPortService, parsePortSpec, DNS_RECORD_TYPES, isValidDnsRecordType,
    tracerouteArgs, parseTracerouteLine,
    calculateSubnet, buildWolPacket, isValidHttpUrl, parseListeningPorts,
    prepareRedirectHeaders,
    describeScanRange, expandSubnet, MAX_SCAN_ADDRESSES,
    detectVirtualInterface, parseNicStats, parseRouteTable, extractDefaultGateway,
    parseHexString, bufferToHex, convertDataFormat, swapEndian, decodeBinaryNumbers, computeChecksums,
    computePercentile, analyzePacketBundle,
    generateHtmlReport,
    updaterMessage,
    formatNativeExitCode,
    formatIperfError
};
