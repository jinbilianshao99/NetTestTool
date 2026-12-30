'use strict';
/**
 * 准备 iPerf 2 二进制文件。
 * - 若系统已安装 iperf/iperf2，创建符号链接到 bin/<platform>/iperf2
 * - 否则提示对应平台的安装方式（Windows 可自动下载 zip 并解出 iperf2.exe）
 * 仅处理 iPerf 2：本项目已移除 iPerf 3 支持。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.resolve(__dirname, '..');

const target = process.env.NTT_TARGET_OS || process.platform;
const dirByTarget = { win32: 'windows', linux: 'linux', darwin: 'mac' };
const nameByTarget = { win32: 'iperf2.exe', linux: 'iperf2', darwin: 'iperf2' };
const folder = dirByTarget[target];
if (!folder) { console.error('❌ 未知平台: ' + target); process.exit(1); }
const outDir = path.join(root, 'bin', folder);
const outFile = path.join(outDir, nameByTarget[target]);
fs.mkdirSync(outDir, { recursive: true });

if (fs.existsSync(outFile)) {
  console.log(`✅ 已存在: ${path.relative(root, outFile)}`);
  process.exit(0);
}

async function main() {
  if (target !== 'win32') {
    for (const cmd of ['iperf', 'iperf2']) {
      try {
        const bin = execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
        if (bin) {
          fs.copyFileSync(bin, outFile);
          fs.chmodSync(outFile, 0o755);
          console.log(`✅ 已复制系统 ${cmd}: ${bin} -> ${path.relative(root, outFile)}`);
          return;
        }
      } catch (_) {}
    }
    const hint = target === 'linux'
      ? 'Debian/Ubuntu: sudo apt install iperf    |    Arch: sudo pacman -S iperf2'
      : 'brew install iperf';
    console.log('⚠️ 未找到系统 iPerf 2，请安装后重跑本脚本：');
    console.log('   ' + hint);
    console.log('   或手动放置二进制到 ' + path.relative(root, outFile));
    process.exit(1);
  }

  // Windows: 优先检测系统 PATH 中已安装的原生 iperf2 / iperf
  for (const cmd of ['iperf2', 'iperf']) {
    try {
      const bin = execFileSync('where', [cmd], { encoding: 'utf8' }).trim().split(/\r?\n/)[0].trim();
      if (bin && fs.existsSync(bin)) {
        fs.copyFileSync(bin, outFile);
        console.log(`✅ 已复制系统 ${cmd}: ${bin} -> ${path.relative(root, outFile)}`);
        return;
      }
    } catch (_) {}
  }

  console.error('❌ 未找到 bin/windows/iperf2.exe（仓库默认已随附零外部 DLL 静态编译的原生 Windows x64 iPerf 2.2.1）');
  console.error('   如需重新恢复，请执行 git checkout -- bin/windows/iperf2.exe，或将原生静态编译的 iperf2.exe 放置到 ' + path.relative(root, outFile));
  process.exit(1);
}
main();
