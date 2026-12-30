'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_SUITES = [
    {
        id: 'builtin-lan-check',
        name: '基础网络连通性验收',
        description: '依次检测 DNS 解析、ICMP 延迟与 HTTP 服务响应，适合日常巡检',
        repeat: 1,
        steps: [
            { id: 's1', type: 'ping', name: 'ICMP 延迟与丢包检测', target: '127.0.0.1', count: 3, maxAvgMs: 50, maxLossPct: 0 },
            { id: 's2', type: 'port', name: '常用端口连通检测', target: '127.0.0.1', port: 80, expectOpen: false, timeoutMs: 1000 },
            { id: 's3', type: 'dns', name: 'DNS 解析校验', target: 'example.com', recordType: 'A', server: 'system' }
        ]
    }
];

function createStorageModule(opts = {}) {
    const baseDir = opts.dataDir || path.join(os.tmpdir(), 'nettesttool-pro-data');
    const dataDir = path.join(baseDir, 'ntt-store');

    function ensureDir() {
        try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) {}
    }

    const memCache = new Map();

    function cloneValue(val) {
        return val === null || val === undefined ? val : JSON.parse(JSON.stringify(val));
    }

    function readJson(fileName, fallback) {
        if (memCache.has(fileName)) return cloneValue(memCache.get(fileName));
        ensureDir();
        const filePath = path.join(dataDir, fileName);
        try {
            if (!fs.existsSync(filePath)) return fallback;
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed !== undefined && parsed !== null) {
                memCache.set(fileName, cloneValue(parsed));
                return parsed;
            }
            return fallback;
        } catch (e) {
            return fallback;
        }
    }

    function writeJson(fileName, data) {
        ensureDir();
        const filePath = path.join(dataDir, fileName);
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        try {
            fs.renameSync(tmpPath, filePath);
        } catch (e) {
            fs.copyFileSync(tmpPath, filePath);
            try { fs.unlinkSync(tmpPath); } catch (_) {}
        }
        memCache.set(fileName, cloneValue(data));
    }

    function makeId(prefix) {
        return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    }

    return {
        getDataDir: () => dataDir,

        // --- 1. 设备收藏库 ---
        listDevices() {
            const list = readJson('devices.json', []);
            return Array.isArray(list) ? list : [];
        },

        saveDevice(device) {
            const list = this.listDevices();
            const now = new Date().toISOString();
            const clean = {
                id: device.id || makeId('dev'),
                name: String(device.name || device.ip || '未命名设备').trim().slice(0, 80),
                ip: String(device.ip || '').trim(),
                mac: String(device.mac || '').trim().toUpperCase(),
                vendor: String(device.vendor || '').trim().slice(0, 60),
                group: String(device.group || '默认分组').trim().slice(0, 40),
                notes: String(device.notes || '').trim().slice(0, 300),
                updatedAt: now
            };
            const idx = list.findIndex(d => d.id === clean.id || (clean.ip && d.ip === clean.ip && (!device.id || d.id === device.id)));
            if (idx >= 0) {
                clean.id = list[idx].id;
                list[idx] = clean;
            } else {
                list.unshift(clean);
            }
            writeJson('devices.json', list.slice(0, 500));
            return clean;
        },

        deleteDevice(id) {
            const list = this.listDevices().filter(d => d.id !== id);
            writeJson('devices.json', list);
            return list;
        },

        // --- 2. 文件传输历史 ---
        listTransferHistory() {
            const list = readJson('transfer-history.json', []);
            return Array.isArray(list) ? list : [];
        },

        appendTransferHistory(entry) {
            const list = this.listTransferHistory();
            const rec = {
                id: entry.id || makeId('xfer'),
                direction: entry.direction || '接收',
                fileName: String(entry.fileName || '未知文件'),
                fileSize: Number(entry.fileSize) || 0,
                filePath: entry.filePath || '',
                savedPath: entry.savedPath || '',
                ip: entry.ip || '',
                port: Number(entry.port) || 0,
                protocol: entry.protocol || 'HRUFT',
                speedMbps: Number(entry.speedMbps) || 0,
                duration: Number(entry.duration) || 0,
                ok: Boolean(entry.ok),
                resultText: String(entry.resultText || (entry.ok ? '完成' : '失败')),
                error: entry.error || '',
                time: entry.time || new Date().toLocaleTimeString(),
                timestamp: entry.timestamp || new Date().toISOString()
            };
            list.unshift(rec);
            const trimmed = list.slice(0, 100);
            writeJson('transfer-history.json', trimmed);
            return rec;
        },

        clearTransferHistory() {
            writeJson('transfer-history.json', []);
            return [];
        },

        // --- 3. 综合测试历史与报告 ---
        listTestHistory() {
            const list = readJson('test-history.json', []);
            return Array.isArray(list) ? list : [];
        },

        appendTestHistory(entry) {
            const list = this.listTestHistory();
            const isCancelled = Boolean(entry.cancelled || entry.status === 'cancelled' || entry.verdict === 'CANCELLED');
            const passed = isCancelled ? false : (entry.passed !== undefined ? Boolean(entry.passed) : true);
            const verdict = entry.verdict || (isCancelled ? 'CANCELLED' : (passed ? 'PASS' : 'FAIL'));
            const status = entry.status || (isCancelled ? 'cancelled' : (passed ? 'completed' : 'failed'));
            const rec = {
                id: entry.id || makeId('rpt'),
                runId: entry.runId || '',
                category: String(entry.category || '测试'),
                title: String(entry.title || '测试记录').slice(0, 120),
                timestamp: entry.timestamp || new Date().toISOString(),
                passed,
                cancelled: isCancelled,
                status,
                verdict,
                plannedTotal: Number.isFinite(Number(entry.plannedTotal)) ? Number(entry.plannedTotal) : undefined,
                executedTotal: Number.isFinite(Number(entry.executedTotal)) ? Number(entry.executedTotal) : undefined,
                completedTotal: Number.isFinite(Number(entry.completedTotal)) ? Number(entry.completedTotal) : undefined,
                summary: String(entry.summary || '').slice(0, 240),
                params: entry.params || {},
                metrics: entry.metrics || {},
                steps: Array.isArray(entry.steps) ? entry.steps : [],
                logs: Array.isArray(entry.logs) ? entry.logs.slice(-200) : (entry.logs ? String(entry.logs).slice(0, 20000) : '')
            };
            list.unshift(rec);
            const trimmed = list.slice(0, 200);
            writeJson('test-history.json', trimmed);
            return rec;
        },

        deleteTestHistory(id) {
            const list = this.listTestHistory().filter(r => r.id !== id);
            writeJson('test-history.json', list);
            return list;
        },

        clearTestHistory() {
            writeJson('test-history.json', []);
            return [];
        },

        // --- 4. 自动化测试方案 ---
        listSuites() {
            const list = readJson('automation-suites.json', null);
            if (!Array.isArray(list) || !list.length) {
                return DEFAULT_SUITES.map(s => ({ ...s, steps: s.steps.map(st => ({ ...st })) }));
            }
            return list;
        },

        saveSuite(suite) {
            const list = this.listSuites();
            const clean = {
                id: suite.id || makeId('suite'),
                name: String(suite.name || '未命名方案').trim().slice(0, 80),
                description: String(suite.description || '').trim().slice(0, 200),
                repeat: Math.max(1, Math.min(20, parseInt(suite.repeat, 10) || 1)),
                steps: Array.isArray(suite.steps) ? suite.steps.slice(0, 30) : []
            };
            const idx = list.findIndex(s => s.id === clean.id);
            if (idx >= 0) list[idx] = clean;
            else list.unshift(clean);
            writeJson('automation-suites.json', list.slice(0, 50));
            return clean;
        },

        deleteSuite(id) {
            const list = this.listSuites().filter(s => s.id !== id);
            writeJson('automation-suites.json', list);
            return list;
        }
    };
}

module.exports = { createStorageModule };
