# NetTestTool Pro

一站式跨平台桌面网络测试、调试与自动化验收工作台（基于 Electron + Node.js）。集成实时网卡监控与路由/ARP/端口视图、网段扫描与设备收藏库、单目标/多目标/长期稳定性 Ping 监控、iPerf 2 高级吞吐量测试、HRUFT/TCP 原子校验文件传输中心、TCP/UDP 调试助手、一键分层网络诊断与 HTTP/TLS 接口调试、嵌入式报文/CRC/子网辅助工具，以及可视化自动化验收与报告对比。

> 当前版本：**v1.7.3** · 原生零外部 DLL Windows iPerf 2.2.1 服务端修复与 Windows/Linux 双平台真机 CI 强制验证 · 更新明细见 [CHANGELOG.md](CHANGELOG.md) · 本项目采用 [MIT License](LICENSE)。

## 核心功能矩阵

| 模块 | 主要能力 |
| --- | --- |
| **1. 网络信息与网卡监控** | 主机概览（系统、DNS、默认网关、按需检测公网出口 IP）、运行环境自检（iPerf2/HRUFT/Ping/Traceroute，全平台真机探测含 Windows DLL 状态检测）、**实时网卡收发速率、双线 SVG 流量波形与总流量监控**（MTU/链路速率/IPv6/虚拟网卡识别）、ARP 邻居表（OUI 厂商识别与一键唤醒）、本机监听端口（`ss`/`netstat`/`lsof`）与系统路由表 |
| **2. 网段扫描与设备管理** | 按子网掩码精确展开（修复 `255.255.255.255` `/32` 边界，大网段自动收敛 `/24` 并提前展示扫描范围与数量）、ARP 表快照缓存加速与真实 RTT/OUI 厂商识别；**本地持久化设备收藏库**（分组/备注/搜索），一键联动 Ping / 测端口 / 测速 / 传文件 / WoL 唤醒 |
| **3. Ping 与稳定性监控** | **单目标详测**：逐包状态分类（成功/超时/不可达/命令缺失）、**6 项核心 KPI（含 P95 尾延迟）**、Chart.js 曲线超时断点显示、抖动与丢包统计；**多主机并行对比**（最多 10 节点）；**长期稳定性监控**（可用率、断网/恢复时间线、高延迟告警阈值、分时段统计） |
| **4. 吞吐量测试 (iPerf 2)** | 服务端/客户端模式（基于 `Server listening` 即时就绪判定与 Windows 原生零 DLL 2.2.1）、多流并发 (`-P` + 按流/方向与官方 `[SUM]` 聚合)、双向测试 (`-d` / `-r` + 可选 `-L` + TX/RX 完整性强校验)、本地源网卡绑定 (`-B`)、UDP 抖动与丢包 KPI、**前后台独立任务 ID 隔离**、**速率阶梯自动扫描**与 **TCP/UDP 自动对比** |
| **5. 文件传输中心** | **HRUFT 4.1.0**（可靠 UDP、BLAKE3 校验、两端 MSS 配置、直连/短文件 `fast-start`、单文件完成后持续自动续听）与 **TCP v2 原子传输**（协议版本协商 + 兼容 v1、256 KB 高吞吐缓冲、唯一 `.part` 临时文件防覆盖、严格字节长度校验、SHA-256 + 落盘完成后的应用层 `###END_ACK###` 确认、刷盘 I/O 故障保护、重命名/跳过/覆盖策略与可选接收弹窗确认）；支持文件/文件夹拖拽队列、独立发送/接收进度卡片、本地持久化历史与失败一键重试 |
| **6. TCP / UDP 调试助手** | TCP Client、多客户端 TCP Server（在线列表、指定单发、广播、踢出）、UDP 单播/广播/组播；支持 UTF-8 / ASCII / HEX 编解码、CRLF/LF 换行、定时循环发送、`Ctrl+Enter` 快捷发送、`requestAnimationFrame` 批量日志渲染、明确区分 **TCP 发送写入次数 / 底层接收块数 (`chunk`)** 与 **UDP 数据报数 (`datagram`)** 及报文导出 |
| **7. 综合网络诊断与报文工具** | **一键分层诊断**（网卡 → 网关 → DNS → ICMP → TCP 端口定位断点，支持 `AbortController` 与全局「全部停止」即时取消并返回 `CANCELLED`）、TCP 端口探测、DNS 多记录查询、路由追踪（终态去重与缺失安装指引）、**HTTP/HTTPS 接口调试**（GET/POST/PUT/DELETE/PATCH/HEAD、自定义 Headers & Body、跨来源重定向与 HTTPS 降级自动剥离 `Authorization`/`Cookie`、超 5 跳循环重定向明确报 `REDIRECT_LIMIT`、>2 MiB 响应体安全截断不悬挂、耗时瀑布、TLS 证书与 **JSON 自动美化/原文切换**）、**嵌入式报文工具**（单次合并 IPC 分析：HEX/Base64/UTF-8/ASCII 互转、16/32/64 位大小端翻转与数值解码、CRC-8 / CRC-16 Modbus / CCITT / CRC-32 / Sum8 / XOR8）、IPv4/CIDR 子网计算器与 Wake-on-LAN |
| **8. 自动化测试与历史报告** | 多步骤测试方案编排（Ping / 端口 / DNS / HTTP / iPerf）、重复轮数与每步验收阈值判定、**独立 `runId` 与 `CANCELLED`/`UNKNOWN` 严格验收口径**（端口关闭验收仅允许真实 `ECONNREFUSED` 通过，绝不假通过）；**本地持久化测试历史库**，支持两项记录并排对比及 CSV / JSON / 独立可打印 HTML 报告导出 |
| **全局交互与任务治理** | **深色 / 浅色工程双主题**（含 Chart.js 联动配色）、**`Ctrl+K` / `Cmd+K` 全局命令面板**、`Ctrl+1–8` 快捷键与基于全局任务注册表的侧栏一键「全部停止」（同步终止前台、后台自动化与分层诊断任务） |

## 运行环境与二进制基线说明

- **iPerf 2 统一标准**：界面与随包二进制统一提供稳定的 **iPerf 2.2.1**。
- **Windows 随包 `bin/windows/iperf2.exe` 基线**：基于 iperf 2.2.1 源码采用 `x86_64-w64-mingw32` 全静态链接编译，仅依赖 Windows 系统自带库（`KERNEL32.dll` / `WS2_32.dll` / `ADVAPI32.dll` / `msvcrt.dll`），无需 Cygwin 或额外运行时即可在 Windows 10/11 直接启动服务端与客户端。
- **Linux 随包 `bin/linux/iperf2` 基线**：由 iperf 2.2.1 源码采用 `-static-libstdc++ -static-libgcc` 编译，动态库最低基线为 **`GLIBC_2.38`**，原生免依赖支持 **Ubuntu 24.04+ / Debian 13 (Trixie)+ / Fedora 39+ / Arch Linux** 等主流现代发行版。
- **旧版 Linux 发行版（如 Ubuntu 20.04 glibc 2.31、Ubuntu 18.04 glibc 2.27、Debian 11/12）**：随包 `iperf2` 启动自检若检测到 glibc 版本不足，应用将自动回退至宿主机系统 `iperf` / `iperf2`（可通过 `sudo apt install iperf` 安装）；若系统也未安装，首页运行环境自检横幅将明确提示缺失与安装指引，绝不静默调用失效路径。
- **桌面端跨平台验收清单**：发布前及跨平台回归建议分别在 Windows / Linux 原生桌面验证：安装包安装与卸载、自动更新提示、深浅主题切换与持久化、`Ctrl+K` / `Ctrl+1–8` 快捷键、接收确认弹窗以及「全部停止」清理前后台任务。

## 快速开始

前置要求：Node.js 20+、npm 10+。

```bash
git clone https://github.com/jinbilianshao99/NetTestTool.git
cd NetTestTool
npm install
npm run build:assets   # 若缺少 build/ 图标则自动生成（幂等）
npm start
```

仓库已内置：
- Linux x64：`bin/linux/hruft` (v4.1.0)、`bin/linux/iperf2` (v2.2.1, `GLIBC_2.38`)
- Windows x64：`bin/windows/hruft.exe` (v4.1.0 + LLVM 运行时 DLL)、`bin/windows/iperf2.exe` (v2.2.1, 原生静态零外部 DLL)
- macOS：发布 CI 通过 Homebrew `iperf` 自动准备 `bin/mac/iperf2`

## 测试与质量保障

```bash
npm run lint          # ESLint 静态规范检查（覆盖主进程、preload、renderer/* 与测试）
npm test              # 运行全部 3 个测试套件（113 项通过用例：纯逻辑 + 故障注入回归 + PE 静态审计 + 真实二进制集成）
npm run test:coverage # 生成覆盖率报告
```

- `tests/core.test.js`：参数白名单与注入防御、`/32` (`255.255.255.255`) 网段边界、TCP v2/v1 协议版本协商与 ACK 解析、`prepareRedirectHeaders` 跨来源/降级敏感头剥离、iPerf2 `-L` 与按流周期样本/官方汇总/方向解析、网卡/路由/端口跨平台解析、RevEng & Modbus RTU CRC 校验向量、`computePercentile`、`analyzePacketBundle` 及 HTML 报告 XSS 转义与 `CANCELLED`/`UNKNOWN` 渲染。
- `tests/main-modules.test.js`：覆盖全部高优先级 P0/P1/P2 故障注入回归矩阵——磁盘满 (`ENOSPC`) 最后刷盘失败、权限不足 (`EACCES`)、接收确认超时 (`CONFIRM_TIMEOUT`)、中途取消、同名断传保护、严格长度校验、1 MiB 对端秒断防误报、TCP v1/v99 版本协商、自动化取消秒重启、自动化端口关闭防假通过（非法主机名 / 超时 / 过滤 / DNS 失败 / `ECONNREFUSED`）、双向 iPerf 失败判定与独立 `-L` 双流聚合、前后台并发 iPerf 不卡 UI、多流 TX 优先采用官方 SUM、TCP/UDP `startServer` 启动与非法绑定地址失败验证、`formatNativeExitCode` Windows NTSTATUS 缺 DLL 诊断、分层诊断全局取消、HTTP 跨来源 302 脱敏、HTTP 3 MiB 截断防悬挂、HTTP 循环重定向 `REDIRECT_LIMIT`、真实 HRUFT 4.1.0 多文件连续收发、Socket TCP `chunk` / UDP `datagram` 统计及本地持久化。
- `tests/integration.test.js`：Windows 随包 `iperf2.exe` / `hruft.exe` 跨平台 PE 导入表依赖静态审计、256 KB 随机二进制跨 chunk 分片 TCP 传输、Linux 与 Windows 双平台真机 HRUFT 4.1.0 `--fast-start` 与 `iperf2` 服务端/客户端回环实测。

## 打包与跨平台发布

```bash
npm run prebuild              # 校验目标平台二进制与构建资源
npm run build:linux           # 输出 AppImage 与 deb 至 app_file/
npm run build:win             # 输出 NSIS 安装包与 Portable 便携版至 app_file/
npm run build:mac             # 在 macOS 上输出 dmg 与 zip 至 app_file/
```

| 平台 | Release 产物 | 构建环境 |
| --- | --- | --- |
| **Windows x64** | `NetTestToolPro-Setup-1.7.3.exe` (NSIS)、`NetTestToolPro-Portable-1.7.3.exe` | GitHub Actions `windows-latest` |
| **Linux x64** | `NetTestToolPro-1.7.3.AppImage`、`net-test-tool-pro_1.7.3_amd64.deb` | GitHub Actions `ubuntu-latest` |
| **macOS (Apple Silicon)** | `NetTestToolPro-1.7.3-arm64.dmg`、`NetTestToolPro-1.7.3-arm64.zip` | GitHub Actions `macos-latest` |

推送 `v*` 标签或手动触发 [`.github/workflows/release.yml`](.github/workflows/release.yml) 会自动并发构建 Windows / Linux / macOS 三平台安装包并生成统一的 `SHA256SUMS.txt` 挂载到对应 GitHub Release。

## 项目结构

```text
├── main.js               # Electron 主进程：窗口管理、IPC 注册与全局任务清理
├── preload.js            # contextBridge 安全网桥（contextIsolation + sandbox）
├── renderer/             # 渲染进程模块化前端（11 个按领域拆分的独立模块，零打包直加载）
│   ├── core.js           # 主题/标签页/Toast/日志/Chart 公共基础设施与状态
│   ├── network-info.js   # 主机概览、网卡实时波形、ARP/端口/路由表
│   ├── ping.js           # 单目标/多目标 Ping 与 P95 曲线
│   ├── scan.js           # 网段扫描与 CIDR 预览
│   ├── throughput.js     # iPerf 2 吞吐量测试、阶梯扫描与 TX/RX 指标展示
│   ├── transfer.js       # HRUFT/TCP 文件传输中心、拖拽队列与历史
│   ├── diagnostics.js    # 分层诊断、端口、DNS、路由追踪、HTTP/TLS、子网与 WoL
│   ├── devices-stability.js # 设备收藏库与长期稳定性监控
│   ├── socket-packet.js  # TCP/UDP 调试助手（rAF 增量日志）与嵌入式报文工具
│   ├── automation-palette.js # 自动化验收、历史对比与 Ctrl+K 命令面板
│   └── bootstrap.js      # 全局快捷键、全局任务指示条与初始化入口
├── index.html / styles.css
├── lib/core.js           # 与 Electron 无关的纯逻辑（校验、协议解析、重定向脱敏、子网、CRC、HTML 报告）
├── lib/main/             # 主进程功能模块（runtime/storage/system/ping/scan/throughput/transfer/diagnostics/socket-debug/automation）
├── bin/                  # 随包 HRUFT 与 iPerf 2 二进制
├── build/                # electron-builder 图标与背景资源
├── scripts/              # 构建资源、二进制准备、打包预检与产物归集脚本
├── tests/                # 单元测试、故障注入回归矩阵与真实二进制集成测试
└── .github/workflows/    # CI 测试 (test.yml) 与跨平台发版 (release.yml)
```

## 安全说明

- 所有外部命令使用 `spawn` + 参数数组，用户输入经白名单校验，绝不拼接 shell 字符串。
- 文件接收端净化远端文件名拒绝路径穿越，先写唯一 `.part` 临时文件，仅在写流 `finish + close` 且磁盘字节数与哈希全部通过校验后才原子提交，I/O 故障绝不破坏旧文件。
- HTTP 调试在跨来源重定向或 HTTPS → HTTP 协议降级时默认移除 `Authorization` / `Proxy-Authorization` / `Cookie` 并向用户明示安全警告；超过 2 MiB 的响应体安全截断并立即释放连接。
- 渲染进程启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，所有网络来源数据与 HTML 报告均统一转义防 XSS。

## 自动更新

Windows NSIS 安装版与 Linux AppImage/deb 内置基于 `electron-updater` 的自动更新，渠道为本仓库 GitHub Releases（应用启动后后台静默检查，下载就绪后在退出时安装）。

## 许可

[MIT](LICENSE) © 2026 JinBiLianShao
