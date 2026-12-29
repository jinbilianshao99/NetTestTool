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

function iperfServerArgs(port, protocol, version) {
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (protocol !== 'tcp' && protocol !== 'udp') throw new Error('无效的协议');
    if (version !== 'iperf2' && version !== 'iperf3') throw new Error('不支持的 iPerf 版本');
    const args = ['-s', '-p', String(port), '-i', '1'];
    if (version === 'iperf2' && protocol === 'udp') args.push('-u');
    return args;
}

function iperfClientArgs(config) {
    const { ip, port, protocol, duration, bandwidth, version, parallel } = config;
    if (!isValidTarget(ip)) throw new Error('无效的服务器地址');
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (protocol !== 'tcp' && protocol !== 'udp') throw new Error('无效的协议');
    if (version !== 'iperf2' && version !== 'iperf3') throw new Error('不支持的 iPerf 版本');
    const args = ['-c', ip, '-p', String(port), '-t', String(clampInt(duration, 1, 3600, 10)), '-i', '1'];
    if (protocol === 'udp') args.push('-u', '-b', clampInt(bandwidth, 1, 100000, 10) + 'M');
    const streams = clampInt(parallel, 1, 16, 1);
    if (streams > 1) args.push('-P', String(streams));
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

function hruftRecvArgs(port, savePath) {
    if (!isValidPort(port)) throw new Error('无效的端口');
    if (typeof savePath !== 'string' || !savePath) throw new Error('无效的保存路径');
    return ['recv', String(port), savePath, '--detailed'];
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
 * 按 netmask 展开网段为待扫描地址列表。
 * 主机数 <= 256 的网段列出全部可用主机地址（去掉网络地址与广播地址）；
 * 更大的网段只扫描 IP 所在 /24 的 254 个地址（避免上万地址的盲目扫描）。
 * 掩码支持点分十进制与 /CIDR 两种写法；非法掩码或非连续掩码退化为 /24。
 */
function expandSubnet(ip, netmask) {
    const toInt = (str) => {
        const p = String(str).split('.').map(Number);
        if (p.length !== 4 || p.some(x => !(x >= 0 && x <= 255))) return null;
        return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
    };
    const toStr = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    const ipInt = toInt(ip);
    if (ipInt === null) throw new Error('无效的 IP 地址');

    let maskInt = 0xFFFFFF00; // 默认 /24
    if (netmask) {
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(netmask)) {
            const parsed = toInt(netmask);
            if (parsed === null) throw new Error('无效的子网掩码');
            const inv = (~parsed) >>> 0;
            // 仅接受连续掩码（inv+1 是 2 的幂）
            if (inv !== 0 && ((inv + 1) & inv) === 0) maskInt = parsed >>> 0;
        } else if (/^\/(\d{1,2})$/.test(netmask)) {
            const bits = Number(netmask.slice(1));
            if (!(bits >= 0 && bits <= 32)) throw new Error('无效的前缀长度');
            maskInt = bits === 0 ? 0 : ((0xFFFFFFFF << (32 - bits)) >>> 0);
        }
    }

    const invMask = (~maskInt) >>> 0;
    const hostCount = invMask + 1;
    if (hostCount <= 256) {
        const network = (ipInt & maskInt) >>> 0;
        const start = hostCount > 2 ? network + 1 : network;
        const end = hostCount > 2 ? network + hostCount - 2 : network + hostCount - 1;
        const list = [];
        for (let n = start; n <= end; n++) list.push(toStr(n));
        return list;
    }
    // 大网段：只扫 IP 所在 /24 的 254 个地址
    const slash24 = (ipInt & 0xFFFFFF00) >>> 0;
    const list = [];
    for (let i = 1; i <= 254; i++) list.push(toStr(slash24 + i));
    return list;
}

function createMetadata(fileName, fileSize) {
    const meta = { fileName: safeFileName(fileName), fileSize: fileSize };
    return Buffer.concat([Buffer.from(JSON.stringify(meta) + '\n', 'utf8'), MARKER]);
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

function parseIperfLine(line) {
    if (typeof line !== 'string' || !line.trim()) return { message: line, speed: null };
    const trimmed = line.trim();
    if (/^-+$/.test(trimmed)) return { message: null, speed: null };
    if (/Interval/.test(trimmed) && /Bandwidth/.test(trimmed)) return { message: trimmed, speed: null };
    const dataMatch = trimmed.match(/\[\s*\d+\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.]+\s+\w+Bytes)\s+([\d.]+\s+\w+bits\/sec)/);
    if (dataMatch) return { message: trimmed, speed: bandwidthToMbps(dataMatch[4]) };
    return { message: trimmed, speed: null };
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

function formatIperfError(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const t = text.trim();
    const hints = [
        ['Connection refused', '❌ 连接被拒绝 - 请检查服务端是否已启动'],
        ['No route to host', '❌ 无法到达主机 - 请检查网络连接和IP地址'],
        ['Address already in use', '❌ 端口已被占用 - 请更换端口或关闭占用该端口的程序'],
        ['Permission denied', '❌ 权限不足 - 某些端口可能需要管理员权限'],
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

    // 匹配以跳数开头的行（traceroute/tracert: "1  192.168.1.1  1.2 ms ..." 或 tracepath: "1:  192.168.1.1  1.2ms"）
    const head = line.match(/^(\d{1,2}):?\s+(.+)$/);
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

module.exports = {
    MARKER, MAX_META_BYTES,
    isValidIPv4, isValidHost, isValidTarget, isValidPort, clampInt, clampNum,
    pingArgs, scanPingArgs, iperfServerArgs, iperfClientArgs,
    hruftSendArgs, hruftRecvArgs,
    safeFileName, createMetadata, createMetadataParser,
    toBytes, formatFileSize, bandwidthToMbps, parseIperfLine, parseProgressLine,
    parsePingRtt, normalizeMac, lookupVendor, parseArpOutput, createJsonBlockExtractor,
    lookupPortService, parsePortSpec, DNS_RECORD_TYPES, isValidDnsRecordType,
    tracerouteArgs, parseTracerouteLine,
    expandSubnet, MAX_SCAN_ADDRESSES,
    updaterMessage,
    formatIperfError
};
