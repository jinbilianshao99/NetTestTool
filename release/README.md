# release/ — 各平台编译产物

这个目录专门存放 NetTestTool 各平台的**编译产物**，与仓库其他目录的分工：

| 目录 | 用途 |
| --- | --- |
| `bin/` | 运行时二进制（hruft / iperf2），会被打包进安装包，**需要提交** |
| `app_file/` | electron-builder 的临时输出目录，构建后即清理，**被 gitignore** |
| `release/`（本目录） | 各平台安装包与编译出的可执行文件，长期留存、便于分发 |

## 目录结构

```text
release/
├── README.md        本说明
├── SHA256SUMS.txt   各安装包校验值（收集脚本自动生成）
├── windows/         .exe 安装包 / portable / 编译出的 .exe 与依赖 DLL
├── linux/           .AppImage / .deb / .rpm / 编译出的可执行文件
└── macos/           .dmg / .zip（需 macOS runner 产出）
```

## 收集构建产物

打包命令（`npm run build:win` / `build:linux` / `build:publishable`）默认输出到 `app_file/`。
打包完成后运行下面的命令，把产物按平台归类复制到本目录，并生成校验值：

```bash
npm run collect:release
```

脚本只做复制，不会删除 `app_file/` 里的原始产物。

## 版本命名

产物文件名带版本号（如 `NetTestToolPro-Setup-1.5.9.exe`）。
建议每个正式版本发布后，把该版本用到的 HRUFT / iPerf 二进制版本一并记在下表，方便复现：

| NetTestTool 版本 | HRUFT | iPerf |
| --- | --- | --- |
| v1.5.9 | v4.1.0（llvm-mingw 15 / 20261104 交叉编译） | iperf 2.2.1 |

## Git 说明

安装包体积较大（单个约 100 MB），仓库默认**忽略**本目录下的安装包与二进制产物，
只保留本说明与平台子目录。若确实需要把某个产物纳入版本管理，用 `git add -f <文件>` 强制添加。

