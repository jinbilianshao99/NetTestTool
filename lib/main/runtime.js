'use strict';
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const iconv = require('iconv-lite');
const core = require('../core');

/**
 * 模块共享运行时：窗口句柄、平台判断、资源路径与公共工具。
 * 各功能模块通过 createRuntime() 拿到注入的上下文，不互相引用。
 */
function createRuntime(deps) {
    const { app, mainWindowRef } = deps;
    const isWin = process.platform === 'win32';
    const isDev = !app.isPackaged;
    const execCache = new Map();

    function getResourcesPath() {
        // runtime.js 位于 lib/main/ 下，开发模式需回到项目根目录
        return isDev ? path.resolve(__dirname, '..', '..') : process.resourcesPath;
    }

    function getBinPath() {
        const resourcesPath = getResourcesPath();
        if (!isDev) return path.join(resourcesPath, 'bin');
        const folder = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
        return path.join(resourcesPath, 'bin', folder);
    }

    function getExecPath(execName) {
        const p = path.join(getBinPath(), execName);
        if (!fs.existsSync(p)) {
            console.warn(`[bin] 可执行文件不存在: ${p}`);
            return null;
        }
        if (process.platform !== 'win32') {
            try {
                const st = fs.statSync(p);
                if ((st.mode & 0o111) === 0) fs.chmodSync(p, 0o755);
            } catch (e) { console.warn('[bin] 设置权限失败:', e.message); }
        }
        return p;
    }

    function probeBinary(binPath, probeArgs) {
        if (!binPath) return { ok: false, output: '', status: null, error: '文件不存在' };
        const key = `probe:${binPath}:${probeArgs.join(' ')}`;
        if (execCache.has(key)) return execCache.get(key);
        let result;
        try {
            const res = spawnSync(binPath, probeArgs, {
                encoding: 'utf8',
                timeout: 2500,
                windowsHide: true,
                cwd: path.dirname(binPath)
            });
            const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
            if (res.error) {
                result = { ok: false, output: combined, status: res.status ?? null, error: res.error.message };
            } else if (res.status === 0) {
                result = { ok: true, output: combined, status: 0, error: null };
            } else {
                const firstLine = combined.split(/\r?\n/)[0];
                const exitDesc = core.formatNativeExitCode(res.status) || `退出码 ${res.status}`;
                result = { ok: false, output: combined, status: res.status, error: firstLine || exitDesc };
            }
        } catch (e) {
            result = { ok: false, output: '', status: null, error: e.message };
        }
        execCache.set(key, result);
        return result;
    }

    function findInPath(candidates) {
        const cmd = isWin ? 'where' : 'which';
        for (const name of candidates) {
            try {
                const res = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 1500, windowsHide: true });
                if (res.status === 0 && res.stdout) {
                    const found = res.stdout.trim().split(/\r?\n/)[0].trim();
                    if (found) return found;
                }
            } catch (e) {}
        }
        return null;
    }

    function getHruftPath() {
        const name = process.platform === 'win32' ? 'hruft.exe' : 'hruft';
        return { path: getExecPath(name), command: name };
    }

    function diagnoseIperf(version = 'iperf2') {
        const name = process.platform === 'win32' ? `${version}.exe` : version;
        const bundled = getExecPath(name);
        const sysCandidates = version === 'iperf2' ? ['iperf', 'iperf2'] : [version];

        if (bundled) {
            const probe = probeBinary(bundled, ['--version']);
            if (probe.ok) {
                return {
                    ok: true,
                    path: bundled,
                    source: 'bundled',
                    versionText: (probe.output || '').split(/\r?\n/)[0] || version,
                    error: null,
                    hint: ''
                };
            }
            const sysBin = findInPath(sysCandidates);
            if (sysBin && path.resolve(sysBin) !== path.resolve(bundled)) {
                const sysProbe = probeBinary(sysBin, ['--version']);
                if (sysProbe.ok) {
                    return {
                        ok: true,
                        path: sysBin,
                        source: 'system',
                        versionText: (sysProbe.output || '').split(/\r?\n/)[0] || sysBin,
                        error: null,
                        hint: `内置二进制不可用 (${probe.error})，已自动回退到系统 ${sysBin}`
                    };
                }
            }
            return {
                ok: false,
                path: null,
                source: 'incompatible',
                versionText: '',
                error: probe.error || '内置二进制无法运行',
                hint: process.platform === 'linux'
                    ? '内置 iPerf2 与当前系统不兼容，请安装系统版 iperf (如 sudo apt install iperf 或 sudo pacman -S iperf2)'
                    : isWin
                        ? '内置 iPerf2 无法在当前 Windows 环境下启动（可能缺少依赖 DLL 或被安全软件拦截），请重新安装最新版 NetTestTool 或将系统版 iperf2.exe 加入 PATH'
                        : '请运行 npm run setup:binaries 重新准备 iPerf2 二进制'
            };
        }

        const sysBin = findInPath(sysCandidates);
        if (sysBin) {
            const sysProbe = probeBinary(sysBin, ['--version']);
            if (sysProbe.ok) {
                return {
                    ok: true,
                    path: sysBin,
                    source: 'system',
                    versionText: (sysProbe.output || '').split(/\r?\n/)[0] || sysBin,
                    error: null,
                    hint: ''
                };
            }
        }

        return {
            ok: false,
            path: null,
            source: 'missing',
            versionText: '',
            error: `未找到 ${version} 可执行文件`,
            hint: process.platform === 'linux'
                ? '请安装系统版 iperf (sudo apt install iperf) 或运行 npm run setup:binaries'
                : isWin
                    ? '未找到内置 iperf2.exe，请重新安装 NetTestTool 或运行 npm run setup:binaries'
                    : '请运行 npm run setup:binaries 补齐二进制文件'
        };
    }

    function getIperfPath(version) {
        const diag = diagnoseIperf(version);
        return diag.ok ? diag.path : null;
    }

    function getEnvironmentHealth() {
        const iperf = diagnoseIperf('iperf2');
        const hruftInfo = getHruftPath();
        let hruftOk = Boolean(hruftInfo.path);
        let hruftErr = hruftOk ? null : '未找到 HRUFT 二进制文件';
        if (hruftInfo.path) {
            const p = probeBinary(hruftInfo.path, ['--version']);
            const fatalWinStatus = p.status !== null && p.status !== undefined &&
                [0xC0000135, 0xC000007B, 0xC0000142, 0xC0000005].includes(p.status >>> 0);
            // HRUFT 无参数/--version 退出码可能非 0，但只要没有 spawn/GLIBC/Windows DLL 致命错误即可运行
            if (fatalWinStatus || (p.error && /GLIBC|ENOENT|EACCES|0xC0000135|0xC000007B|0xC0000142/i.test(p.error))) {
                hruftOk = false;
                hruftErr = p.error;
            }
        }
        const traceTool = isWin ? 'tracert' : findInPath(['traceroute', 'tracepath']);
        const pingTool = isWin ? 'ping' : findInPath(['ping']);
        return {
            platform: process.platform,
            arch: process.arch,
            iperf,
            hruft: { ok: hruftOk, path: hruftInfo.path, error: hruftErr },
            ping: { ok: Boolean(pingTool), path: pingTool },
            traceroute: {
                ok: Boolean(traceTool),
                path: traceTool,
                hint: traceTool ? '' : (process.platform === 'linux' ? '未检测到 traceroute / tracepath，请运行 sudo apt install traceroute 或 sudo apt install iputils-tracepath' : '')
            }
        };
    }

    function safeSend(channel, data) {
        const win = mainWindowRef.current;
        if (win && !win.isDestroyed()) {
            try { win.webContents.send(channel, data); }
            catch (e) { console.warn(`[IPC] 发送失败 (${channel}):`, e.message); }
        }
    }

    async function runWithConcurrency(tasks, limit) {
        const results = [];
        const executing = new Set();
        for (const task of tasks) {
            const p = Promise.resolve().then(task).finally(() => executing.delete(p));
            results.push(p);
            executing.add(p);
            if (executing.size >= limit) await Promise.race(executing);
        }
        return Promise.all(results);
    }

    function decodeOutput(data) {
        return isWin ? iconv.decode(data, 'cp936') : data.toString();
    }

    // 统一异步任务注册表（不论是否输出到 UI，均纳入「全部停止」与退出清理）
    const activeTasks = new Map();
    let taskSeq = 0;

    function registerTask(meta) {
        const id = ++taskSeq;
        const entry = {
            id,
            module: (meta && meta.module) || 'unknown',
            label: (meta && meta.label) || '',
            startedAt: Date.now(),
            cancel: (meta && typeof meta.cancel === 'function') ? meta.cancel : () => {}
        };
        activeTasks.set(id, entry);
        return {
            taskId: id,
            done() {
                activeTasks.delete(id);
            }
        };
    }

    function cancelAllTasks() {
        const snapshot = Array.from(activeTasks.values());
        activeTasks.clear();
        for (const t of snapshot) {
            try { t.cancel(); } catch (e) { console.warn(`[TaskRegistry] 取消任务失败 (${t.module}):`, e.message); }
        }
        return snapshot.length;
    }

    function listActiveTasks() {
        return Array.from(activeTasks.values()).map(({ id, module, label, startedAt }) => ({
            id, module, label, startedAt
        }));
    }

    return {
        isWin, isDev, getResourcesPath, getBinPath,
        getHruftPath, getIperfPath, diagnoseIperf, getEnvironmentHealth,
        safeSend, runWithConcurrency, decodeOutput,
        registerTask, cancelAllTasks, listActiveTasks
    };
}

module.exports = { createRuntime };
