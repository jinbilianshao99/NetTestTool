# NetTestTool Pro

一站式跨平台桌面网络测试、调试与自动化验收工作台（基于 Electron + Node.js）。集成实时网卡监控与路由/ARP/端口视图、网段扫描与设备收藏库、单目标/多目标/长期稳定性 Ping 监控、iPerf 2 高级吞吐量测试、HRUFT/TCP 原子校验文件传输中心、TCP/UDP 调试助手、一键分层网络诊断与 HTTP/TLS 接口调试、嵌入式报文/CRC/子网辅助工具，以及可视化自动化验收与报告对比。

> 当前版本：**v1.7.0** · 支持深色/浅色工程双主题与 `Ctrl+K` 全局命令面板 · 更新明细见 [CHANGELOG.md](CHANGELOG.md) · 本项目采用 [MIT License](LICENSE)。

## 核心功能矩阵

| 模块 | 主要能力 |
| --- | --- |
| **1. 网络信息与网卡监控** | 主机概览（系统、DNS、默认网关、按需检测公网出口 IP）、运行环境自检（iPerf2/HRUFT/Ping/Traceroute）、**实时网卡收发速率、双线 SVG 流量波形与总流量监控**（MTU/链路速率/IPv6/虚拟网卡识别）、ARP 邻居表（OUI 厂商识别与一键唤醒）、本机监听端口（`ss`/`netstat`/`lsof`）与系统路由表 |
| **2. 网段扫描与设备管理** | 按子网掩码精确展开（修复 `255.255.255.255` `/32` 边界，大网段自动收敛 `/24` 并提前展示扫描范围与数量）、ARP 表快照缓存加速与真实 RTT/OUI 厂商识别；**本地持久化设备收藏库**（分组/备注/搜索），一键联动 Ping / 测端口 / 测速 / 传文件 / WoL 唤醒 |
| **3. Ping 与稳定性监控** | **单目标详测**：逐包状态分类（成功/超时/不可达/命令缺失）、**6 项核心 KPI（含 P95 尾延迟）**、Chart.js 曲线超时断点显示、抖动与丢包统计；**多主机并行对比**（最多 10 节点）；**长期稳定性监控**（可用率、断网/恢复时间线、高延迟告警阈值、分时段统计） |
| **4. 吞吐量测试 (iPerf 2)** | 服务端/客户端模式、多流并发 (`-P` + `[SUM]` 聚合)、双向测试 (`-d` / `-r`)、本地源网卡绑定 (`-B`)、UDP 抖动与丢包 KPI、**速率阶梯自动扫描**与 **TCP/UDP 自动对比** |
| **5. 文件传输中心** | **HRUFT 4.1.0**（可靠 UDP、BLAKE3 校验、两端 MSS 配置、直连/短文件 `fast-start`、单文件完成后持续自动续听）与 **TCP 原子传输**（256 KB 高吞吐缓冲、唯一 `.part` 临时文件防覆盖、严格字节长度校验、SHA-256 + 应用层 `###END_ACK###` 确认、重命名/跳过/覆盖策略与可选接收弹窗确认）；支持文件/文件夹拖拽队列、独立发送/接收进度卡片、本地持久化历史与失败一键重试 |
| **6. TCP / UDP 调试助手** | TCP Client、多客户端 TCP Server（在线列表、指定单发、广播、踢出）、UDP 单播/广播/组播；支持 UTF-8 / ASCII / HEX 编解码、CRLF/LF 换行、定时循环发送、`Ctrl+Enter` 快捷发送、`requestAnimationFrame` 批量日志渲染、收发字节/包计数与报文导出 |
| **7. 综合网络诊断与报文工具** | **一键分层诊断**（网卡 → 网关 → DNS → ICMP → TCP 端口定位断点）、TCP 端口探测、DNS 多记录查询、路由追踪（终态去重与缺失安装指引）、**HTTP/HTTPS 接口调试**（GET/POST/PUT/DELETE/PATCH/HEAD、自定义 Headers & Body、耗时瀑布、TLS 证书与 **JSON 自动美化/原文切换**）、**嵌入式报文工具**（单次合并 IPC 分析：HEX/Base64/UTF-8/ASCII 互转、16/32/64 位大小端翻转与数值解码、CRC-8 / CRC-16 Modbus / CCITT / CRC-32 / Sum8 / XOR8）、IPv4/CIDR 子网计算器与 Wake-on-LAN |
| **8. 自动化测试与历史报告** | 多步骤测试方案编排（Ping / 端口 / DNS / HTTP / iPerf）、重复轮数与每步验收阈值判定；**本地持久化测试历史库**，支持两项记录并排对比及 CSV / JSON / 独立可打印 HTML 报告导出 |
| **全局交互与工作台效率** | **深色 / 浅色工程双主题**（含 Chart.js 联动配色）、**`Ctrl+K` / `Cmd+K` 全局命令面板**（快速跳转模块、收藏设备、局域网主机与系统操作）、`Ctrl+1–8` 快捷键与侧栏一键「全部停止」应急按钮 |

> **关于 iPerf 版本**：界面与随包二进制统一提供稳定的 **iPerf 2**。Linux 随包 `bin/linux/iperf2` 由 iperf 2.2.1 源码编译并静态链接 `libstdc++`/`libgcc`（最高依赖 `GLIBC_2.38`，兼容 Ubuntu 24.04 / Debian 13 等系统）；若宿主机不兼容会自动回退至系统 `iperf`/`iperf2`，不可用时明确提示环境自检结果。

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
- Linux x64：`bin/linux/hruft` (v4.1.0)、`bin/linux/iperf2` (v2.2.1, GLIBC 2.38)
- Windows x64：`bin/windows/hruft.exe` (v4.1.0 + LLVM 运行时 DLL)、`bin/windows/iperf2.exe`
- macOS：发布 CI 通过 Homebrew `iperf` 自动准备 `bin/mac/iperf2`

## 测试与质量保障

```bash
npm run lint          # ESLint 静态规范检查
npm test              # 运行全部 3 个测试套件（纯逻辑 + 主进程模块回归 + 真实二进制集成测试）
npm run test:coverage # 生成覆盖率报告
```

- `tests/core.test.js`：参数白名单与注入防御、`/32` (`255.255.255.255`) 网段边界、SHA-256 元数据与应用层 ACK、iPerf `-P`/`-B`/`-d`/`-r` 与 UDP 抖动解析、网卡/路由/端口跨平台解析、标准 RevEng & Modbus RTU CRC 校验向量、`computePercentile` 尾延迟统计、`analyzePacketBundle` 合并分析及 HTML 报告 XSS 转义。
- `tests/main-modules.test.js`：5 项 P0 阻塞问题专项回归证明（同名断传保护、严格长度校验、1 MiB 对端秒断防误报、HRUFT 4.1.0 多文件连续收发、Linux iPerf2 环境自检），以及持久化存储内存缓存隔离、TCP/UDP 调试助手、HTTP POST、分层诊断与自动化验收套件端到端测试。
- `tests/integration.test.js`：256 KB 随机二进制跨 chunk 分片 TCP 传输、真实 HRUFT 4.1.0 `--fast-start` 与真实 `iperf2` 本机回环实测。

## 打包与跨平台发布

```bash
npm run prebuild              # 校验目标平台二进制与构建资源
npm run build:linux           # 输出 AppImage 与 deb 至 app_file/
npm run build:win             # 输出 NSIS 安装包与 Portable 便携版至 app_file/
npm run build:mac             # 在 macOS 上输出 dmg 与 zip 至 app_file/
```

| 平台 | Release 产物 | 构建环境 |
| --- | --- | --- |
| **Windows x64** | `NetTestToolPro-Setup-1.7.0.exe` (NSIS)、`NetTestToolPro-Portable-1.7.0.exe` | GitHub Actions `windows-latest` |
| **Linux x64** | `NetTestToolPro-1.7.0.AppImage`、`net-test-tool-pro_1.7.0_amd64.deb` | GitHub Actions `ubuntu-latest` |
| **macOS (Apple Silicon)** | `NetTestToolPro-1.7.0-arm64.dmg`、`NetTestToolPro-1.7.0-arm64.zip` | GitHub Actions `macos-latest` |

推送 `v*` 标签或手动触发 [`.github/workflows/release.yml`](.github/workflows/release.yml) 会自动并发构建 Windows / Linux / macOS 三平台安装包并生成统一的 `SHA256SUMS.txt` 挂载到对应 GitHub Release。

## 项目结构

```text
├── main.js               # Electron 主进程：窗口管理、IPC 注册与退出清理
├── preload.js            # contextBridge 安全网桥（contextIsolation + sandbox）
├── renderer.js           # 渲染进程核心模块（信息/扫描/Ping/吞吐量/文件传输）
├── renderer-pro.js       # 渲染进程扩展模块（设备库/稳定性/Socket/诊断/报文/自动化/报告）
├── index.html / styles.css
├── lib/core.js           # 与 Electron 无关的纯逻辑（校验、协议解析、子网、CRC、HTML 报告）
├── lib/main/             # 主进程功能模块（runtime/storage/system/ping/scan/throughput/transfer/diagnostics/socket-debug/automation）
├── bin/                  # 随包 HRUFT 与 iPerf 2 二进制
├── build/                # electron-builder 图标与背景资源
├── scripts/              # 构建资源、二进制准备、打包预检与产物归集脚本
├── tests/                # 单元测试与端到端集成测试
└── .github/workflows/    # CI 测试 (test.yml) 与跨平台发版 (release.yml)
```

## 安全说明

- 所有外部命令使用 `spawn` + 参数数组，用户输入经白名单校验，绝不拼接 shell 字符串。
- 文件接收端净化远端文件名拒绝路径穿越，先写唯一 `.part` 临时文件并严格校验长度与哈希后再原子提交。
- 渲染进程启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，所有网络来源数据与 HTML 报告均统一转义防 XSS。

## 自动更新

Windows NSIS 安装版与 Linux AppImage/deb 内置基于 `electron-updater` 的自动更新，渠道为本仓库 GitHub Releases（应用启动后后台静默检查，下载就绪后在退出时安装）。

## 许可

[MIT](LICENSE) © 2026 JinBiLianShao
