'use strict';
/**
 * 把 electron-builder 的输出（app_file/）按平台归类复制到 release/，
 * 并生成 SHA256SUMS.txt。只复制，不删除原始产物。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const appDir = path.join(root, 'app_file');
const releaseDir = path.join(root, 'release');

if (!fs.existsSync(appDir)) {
    console.error('❌ 找不到 app_file/，请先运行 npm run build:win / build:linux');
    process.exit(1);
}

const groups = { windows: [], linux: [], macos: [] };

function classify(name) {
    if (/\.(exe|msi)$/i.test(name)) return 'windows';
    if (/\.(AppImage|deb|rpm)$/i.test(name)) return 'linux';
    if (/\.(dmg|pkg)$/i.test(name)) return 'macos';
    if (/mac.*\.zip$/i.test(name)) return 'macos';
    return null;
}

const files = fs.readdirSync(appDir, { withFileTypes: true })
    .filter(function (e) { return e.isFile(); })
    .map(function (e) { return e.name; })
    .filter(function (n) { return !/^\.|builder-debug\.yml|^latest.*\.yml|^SHA256SUMS\.txt/i.test(n); });

for (const name of files) {
    const platform = classify(name);
    if (!platform) continue;
    const dest = path.join(releaseDir, platform, name);
    fs.copyFileSync(path.join(appDir, name), dest);
    groups[platform].push(name);
    console.log('✅ ' + platform + '/: ' + name);
}

const all = groups.windows.concat(groups.linux, groups.macos).sort();
if (!all.length) {
    console.error('⚠️ app_file/ 中没有可归类的安装包，收集结束');
    process.exit(0);
}

for (const platform of Object.keys(groups)) {
    const names = groups[platform].sort();
    if (!names.length) continue;
    let sum = '';
    for (const n of names) {
        sum += execFileSync('sha256sum', [n], { cwd: path.join(releaseDir, platform), encoding: 'utf8' }).trim() + '\n';
    }
    fs.writeFileSync(path.join(releaseDir, platform, 'SHA256SUMS.txt'), sum);
}

let sumAll = '';
for (const platform of Object.keys(groups)) {
    for (const n of groups[platform].sort()) {
        sumAll += execFileSync('sha256sum', [n], { cwd: path.join(releaseDir, platform), encoding: 'utf8' }).trim() + '\n';
    }
}
fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sumAll);

console.log('\n🎉 收集完成：' + all.length + ' 个文件已归类到 release/，校验值见各目录 SHA256SUMS.txt');
