'use strict';
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const iconv = require('iconv-lite');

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

    function canExecute(binPath, probeArgs) {
        if (!binPath) return false;
        const key = `${binPath}:${probeArgs.join(' ')}`;
        if (execCache.has(key)) return execCache.get(key);
        let ok = false;
        try {
            const res = spawnSync(binPath, probeArgs, { timeout: 2000, windowsHide: true });
            ok = !res.error && res.status === 0;
        } catch (e) {
            ok = false;
        }
        execCache.set(key, ok);
        return ok;
    }

    function findInPath(candidates) {
        const cmd = isWin ? 'where' : 'which';
        for (const name of candidates) {
            try {
                const res = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 1500, windowsHide: true });
                if (res.status === 0 && res.stdout) {
                    const found = res.stdout.trim().split(/\r?\n/)[0];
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

    function getIperfPath(version) {
        const name = process.platform === 'win32' ? `${version}.exe` : version;
        const bundled = getExecPath(name);
        // Linux/macOS 上若内置二进制不可运行（例如 GLIBC 版本差异），尝试回退到系统安装的 iperf
        if (bundled && (isWin || canExecute(bundled, ['--version']))) {
            return bundled;
        }
        if (!isWin) {
            const sysCandidates = version === 'iperf2' ? ['iperf', 'iperf2'] : [version];
            const sysBin = findInPath(sysCandidates);
            if (sysBin) return sysBin;
        }
        return bundled;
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

    return { isWin, isDev, getResourcesPath, getBinPath, getHruftPath, getIperfPath, safeSend, runWithConcurrency, decodeOutput };
}

module.exports = { createRuntime };
