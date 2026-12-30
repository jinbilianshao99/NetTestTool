# 更新日志 (Changelog)

## v1.7.3 (2026-12-30)

### Windows iPerf2 服务端启动失败根治与跨平台二进制自检加固
- **Windows 随包 `bin/windows/iperf2.exe` 彻底重建**：原随包 `iperf2.exe` 为 2016 年 Cygwin 2.0.9 构建，动态依赖 `cygwin1.dll`、`cyggcc_s-seh-1.dll`、`cygstdc++-6.dll` 且未随包附带，导致 Windows 上启动服务端/客户端直接因 `0xC0000135 (STATUS_DLL_NOT_FOUND)` 崩溃。现已基于 **iperf 2.2.1** 源码使用 `x86_64-w64-mingw32` 全静态链接（`-static -static-libgcc -static-libstdc++`）重新交叉编译为原生 64 位独立可执行文件，仅依赖 Windows 系统自带 DLL（`KERNEL32.dll` / `WS2_32.dll` / `ADVAPI32.dll` / `msvcrt.dll`），零外部 DLL 依赖，并针对 Windows 管道输出禁用 stdout/stderr 缓冲以实时回传监听与速率日志。
- **移除 Windows 环境自检跳过盲区 (`lib/main/runtime.js`)**：取消 `diagnoseIperf()` 与 `getEnvironmentHealth()` 在 Windows 上跳过真实二进制探测的逻辑，统一以二进制所在目录为 `cwd` 执行探测；在 Windows 上同样支持系统 `PATH`（`where iperf / iperf2`）自动回退；同步修复 `scripts/download-binaries.js` 不再下载缺失 DLL 的旧 Cygwin 压缩包。
- **Windows NTSTATUS 缺 DLL 精准诊断与服务端启动加固 (`lib/core.js` / `lib/main/throughput.js`)**：新增 `formatNativeExitCode()` 准确翻译 `0xC0000135 (STATUS_DLL_NOT_FOUND)` / `0xC000007B` / `0xC0000142` / `0xC0000005` 等 Windows 致命退出码；`startServer` / `runClientOnce` 统一传递二进制所在目录作为 `cwd`；服务端收到 `Server listening` 日志即刻完成就绪判定（并将兜底等待调整为 450ms 且复核进程存活），启动异常或非法绑定地址绝不假报成功。
- **Windows CI 真实二进制测试与跨平台 PE 依赖审计 (`tests/` / `.github/workflows/`)**：在 `Tests` 与 `Release` 工作流中将 `windows-latest` 的 `NTT_EXPECT_PLATFORM_BINARIES` 全面开启为 `'1'`，确保每次提交与发版前都在真实 Windows 环境中完整运行 `iperf2.exe` 服务端/客户端、双向/多流、并发压测与 `hruft.exe` 批量传输；同时新增跨平台 PE 导入表静态审计测试，从根源杜绝任何外部 DLL 缺失回归。

---

## v1.7.2 (2026-12-30)

### 测速统计、自动化验收与诊断准确性修复（四轮复审全部关闭）
- **P0-1 双向 iPerf 失败严格判 FAIL (`lib/main/throughput.js` / `lib/core.js`)**：双向模式（`-d` / `-r`）结束时强制验证 `TX` 与 `RX` 双方向均采集到有效速率且无反向监听/绑定致命错误（如 `listener bind failed: Address already in use`）；任一方向缺失或反向建链失败一律判为 `ok: false`、`status: 'failed'` 并给出明确缺失方向与错误原因，不再仅凭退出码 `0` 误判完成。同步支持可选 `-L <listenPort>` 反向监听端口参数。
- **P0-2 自动化端口关闭验收防假通过 (`lib/main/automation.js` / `lib/main/diagnostics.js`)**：端口验收前先以 `isValidTarget()` 校验目标合法性（非法主机名直接判 `FAIL`）；`probeTcpPortOnce()` 细化区分 `closed (ECONNREFUSED)`、`dns_error`、`unreachable`、`timeout`、`filtered` 与 `invalid_target`；期望端口关闭 (`expectOpen: false`) 时仅真实 `ECONNREFUSED / closed` 满足 `PASS`，其余不确定网络状态一律标记 `UNKNOWN`（`passed: false`），并在自动化结果表与 HTML 报告中显式呈现 `UNKNOWN` 徽标。
- **P1-1 前台 UI `runId` 与后台 `taskId` 独立隔离 (`lib/main/throughput.js`)**：彻底拆分 `state.clientRunId`（仅前台 `emitUi: true` 使用）与 `state.bgTaskId`（仅后台 `emitUi: false` 使用），解决并发启动后台 1 秒 iPerf 导致前台 2 秒 iPerf 结束状态被过滤、界面卡在运行中的问题。
- **P1-2 多流按 `streamId` 与方向聚合 (`lib/main/throughput.js` / `lib/core.js`)**：改为按 `txStreams` / `rxStreams` 与 `streamId` 分别存储各流周期样本与最终汇总，单向多流优先取官方 `[SUM]`，双向多流分别按方向汇总并支持按时间桶聚合方向峰值，彻底杜绝最后一条单流覆盖总值；同时将 `seenNonZeroStreamIds` 细化到单流粒度，修正 `-r` 交替模式下第二阶段首秒样本被误判为总汇总的边界问题。
- **P1-3 「全部停止」完整取消分层诊断 (`lib/main/diagnostics.js` / `renderer/core.js` / `renderer/diagnostics.js`)**：为 `runLayeredDiagnosis()` 建立独立 `AbortController` 并注册至全局任务表，向网关 Ping、DNS、目标 ICMP 与 TCP 探测全链路透传 `AbortSignal`，每步 `await` 均结合中止竞争与状态复检，取消后立即停止后续步骤并返回 `CANCELLED`，同步在侧栏「全部停止」联动展示状态。
- **P2 HTTP 循环重定向超限判定 (`lib/main/diagnostics.js`)**：修正 `httpCheck()` 重定向循环边界条件，第 5 次跳转后若仍返回 3xx 重定向明确返回 `ok: false` 与 `code: 'REDIRECT_LIMIT'`，不再误判为正常完成；对非法协议跳转目标亦明确返回 `INVALID_REDIRECT_URL`。
- **专项回归矩阵升级**：新增 7 项单元测试与真实二进制/服务回归用例，总计 **109 项通过用例**（0 失败，0 句柄泄漏）。

---

## v1.7.1 (2026-12-30)

### 稳定性与安全缺陷修复（三轮复审全部关闭）
- **P0-1 文件落盘 I/O 故障保护 (`lib/main/transfer.js`)**：拆解模糊的 `finished` 状态机为 `terminal / committing / ioFailed / streamFinished`，将原子 `rename` 与成功 ACK 严格延后至写流 `finish + close` 且无任何 I/O 错误、磁盘 `.part` 实际字节数等于元数据声明大小之后；任何刷盘失败（如 `ENOSPC` 磁盘满、`EACCES` 权限不足）均立即中止提交、清理 `.part`、返回错误 ACK 并完整保留原有目标文件。同步修复 `killProcessGracefully` 与 `killChildWithFallback` 的 `SIGKILL` 回退条件（改为检查 `exitCode === null && signalCode === null`）。
- **P0-2 自动化取消与立即重启隔离 (`lib/main/automation.js` / `lib/main/storage.js` / `lib/core.js`)**：为每次方案运行分配独立 `runId`、`AbortController` 与取消态，透传 `AbortSignal` 至全部底层步骤（Ping / 端口 / DNS / HTTP / iPerf）；被取消的运行强制落盘为 `CANCELLED`（`passed: false`），`PASS` 严格要求 100% 计划轮次与步骤全部完成且通过；旧运行终态与滞后事件不再覆盖或干扰立即启动的新运行；历史持久化与 HTML 报告完整保留并渲染 `CANCELLED` 状态。
- **P0-3 HTTP 跨来源重定向鉴权保护 (`lib/core.js` / `lib/main/diagnostics.js`)**：新增 `prepareRedirectHeaders()`，跨来源（origin 变化）或 HTTPS → HTTP 协议降级重定向时默认剥离 `Authorization`、`Proxy-Authorization`、`Cookie`、`Cookie2` 与旧 `Host`，遵循 RFC 9110 处理 301/302/303 方法转换并丢弃请求体，并在 HTTP 调试界面通过醒目横幅与重定向明细标出降级及脱敏详情。
- **P1-1 HTTP 超过 2 MiB 响应体不悬挂 (`lib/main/diagnostics.js`)**：响应读取达到 2 MiB 上限时先结算截断结果（含 `bodyLimitExceeded` 与提示说明）再销毁响应/请求流，统一收口 `end / close / aborted / error / timeout / abort` 全部终态路径，彻底消除 Promise 悬挂。
- **P1-2 「全部停止」覆盖后台无界面任务 (`lib/main/runtime.js` / `lib/main/throughput.js` / `main.js`)**：在 `runtime.js` 引入全局任务注册表（`registerTask` / `cancelAllTasks`），将所有后台子进程与异步任务（含 `emitUi: false` 的自动化 iPerf）统一纳入清理范围，并彻底隔离后台 headless 测速输出不泄漏至主界面指标。

### 测量口径、协议协商与前端工程化
- **TCP 传输协议版本协商 (v2)**：元数据与 ACK 新增 `protocolVersion: 2`，向后兼容旧版 `v1` 客户端，遇到不支持的更高版本直接返回 `PROTOCOL_UNSUPPORTED` 明确报错。
- **iPerf 2 测量口径修正**：通过 `parseIperfConnectionLine()` 与增强版 `parseIperfLine()` 严格区分每秒周期样本与官方最终汇总、以及 `TX`（发送）/ `RX`（接收）/ `[SUM]` 并行流方向，不再把汇总行与周期样本或双向流混合平均。
- **TCP 调试计数口径明确**：区分 TCP 字节流 `发 N 次 / 收 M 块`（附工具提示说明底层接收块不等于应用层协议报文数）与 UDP 数据报 `N 包 / M 包`。
- **渲染进程前端模块化拆分**：将原 `renderer.js` 与 `renderer-pro.js` 按职责拆分为 `renderer/` 下 11 个独立模块（`core / network-info / ping / scan / throughput / transfer / diagnostics / devices-stability / socket-packet / automation-palette / bootstrap`），保留轻量零打包 Electron 架构，并为所有异步模块补齐 `runId` 隔离与生命周期状态。
- **全量故障注入回归矩阵**：`tests/core.test.js` 与 `tests/main-modules.test.js` 扩展至 102 项通过用例，实测覆盖 `ENOSPC` 最终刷盘、`EACCES` 权限不足、接收确认超时、中途取消、v1/v99 协议协商、自动化取消秒重启、跨来源 302 脱敏、3 MiB 响应截断、后台 iPerf 统一终止及 TCP chunk / UDP datagram 统计。

---

## v1.7.0 (2026-12-29)

### 性能优化
- **Socket 调试日志增量帧合并**：将高频报文日志从每次全量重建 DOM 升级为基于 `requestAnimationFrame` 的批量增量追加，支持滚动位置保持与 400 条平滑裁剪，并支持输入框 `Ctrl+Enter` 快捷发送。
- **后台标签页重绘按需延迟**：Ping 与吞吐量 Chart.js 曲线及网卡流量视图在切换至其他标签页时自动跳过无效 Canvas/SVG 重绘，切回页面时即时同步最新数据。
- **网卡卡片零模板重建刷新**：预缓存各网卡 DOM 节点引用，1.5s 实时速率与波形刷新直接就地更新文本与 SVG 坐标，彻底消除高频 `innerHTML` 重排。
- **嵌入式报文单次 IPC 合并分析**：新增 `tool:packet-analyze` 通道与 `analyzePacketBundle()`，将格式转换、全部 6 种 CRC/校验和、字节序翻转及数值解码合并为单次防抖调用（附带单调序号防旧响应覆写）。
- **网段扫描 ARP 快照缓存**：`lib/main/scan.js` 引入 400ms 去重 ARP 表快照缓存与共享在途 Promise，局域网扫描子进程创建次数减少 90% 以上。
- **本地存储内存缓存**：`lib/main/storage.js` 为设备库、传输历史、测试报告与自动化方案增加深拷贝隔离的内存读缓存，避免频繁同步磁盘读 I/O。
- **TCP 文件传输流缓冲提升**：收发文件流 `highWaterMark` 由 64 KB 提升至 256 KB，降低千兆局域网系统调用开销。
- **CSS 布局隔离与输入防抖**：为卡片、表格容器、日志区和图表区启用 `contain: layout style`，并为子网计算器与列表筛选补齐防抖处理。

### UI / UX 体验升级
- **深色 / 浅色工程双主题**：新增高对比度日间浅色主题 (`[data-theme="light"]`)，侧栏底部一键切换并持久化偏好，自动同步 Chart.js 坐标轴与网格配色、表头底色、提示横幅及自定义滚动条。
- **全局命令面板 (`Ctrl+K` / `Cmd+K`)**：新增磨砂玻璃 Spotlight 快速搜索与跳转面板，支持全键盘导航（`↑`/`↓`/`Enter`/`Esc`），一键检索并跳转全部 8 大模块、常用操作、收藏设备、局域网发现主机及本机网卡。
- **网卡实时双线 SVG 流量波形**：在每张网卡卡片内新增下载（青色）与上传（翠绿）24 点实时迷你波形图与总流量显示。
- **Ping P95 尾延迟 KPI**：单目标 Ping 升级为 6 列核心指标栏，实时计算 P95 延迟并在保存测试报告时一并归档。
- **全局一键「全部停止」应急按钮**：有后台测试/监控任务运行时在侧栏底部动态呈现，一键联动后端 `app:stop-all` 安全清理全部活动子进程与句柄。
- **HTTP 调试 JSON 自动格式化**：响应体检测到合法 JSON 时自动缩进美化，支持一键在「格式化 / 原始文本」间切换。

---

## v1.6.0 (2026-12-29)

### P0 阻塞问题修复
- **TCP 原子落盘与冲突保护**：接收端统一先写入唯一 `.ntt-*.part` 临时文件，完整校验后再原子重命名为目标路径；传输中断仅清理 `.part`，绝不覆盖或删除已有同名文件。支持 `自动重命名 / 跳过 / 覆盖` 三种冲突策略。
- **TCP 严格字节长度校验**：接收端实时校验接收字节数，超出声明大小立即报错 (`SIZE_EXCEEDED`) 并终止，结束时严格要求 `received === fileSize`（修复声明 3 字节发 10 字节、声明空文件发非空字节被误判成功的问题）。
- **TCP 应用层 ACK 完整性确认**：发送端计算并附带 SHA-256，接收端采用 `allowHalfOpen` 并在落盘及哈希校验通过后回传 `###END_ACK###`；发送端绝不再将无 ACK 的 TCP EOF 误报为成功。
- **HRUFT 多文件连续接收与批量发送**：接收服务在单文件完成后自动重启监听，发送队列增加短窗握手重试，解决连续多文件传输第二个文件超时的问题。
- **Linux iPerf 2 二进制兼容性重编与环境自检**：基于 iperf 2.2.1 源码使用 `-static-libstdc++ -static-libgcc` 重编 `bin/linux/iperf2`（最高依赖 `GLIBC_2.38`，兼容 Ubuntu 24.04 / Debian 13 等主流发行版）；`runtime.js` 在二进制不可用时绝不返回失效路径，并在主界面呈现运行环境自检状态。

### 复审体验改进
- **Ping 精细状态与曲线断点**：逐包区分 `ok / timeout / unreachable / missing_cmd / error`，超时点在 Chart.js 曲线上以断点 (`null`) 清晰展示，命令缺失时明确报错终止而非标记完成。
- **路由追踪终态去重与依赖提示**：防止 `error` 后重复发送 `completed`，并在 Linux 缺少 `traceroute` / `tracepath` 时给出各发行版安装指引。
- **HRUFT 配置完善**：新增接收端 MSS 参数配置；`fast-start` 文案调整为「直连 / 短文件加速」，并注明不退让拥塞控制的适用边界。
- **网段扫描 `/32` 修复与范围预览**：修复点分十进制 `255.255.255.255` 被误判为 `/24` 的边界问题，扫描前明示真实 CIDR、起止范围与预计地址数。
- **传输历史本地持久化与独立进度卡片**：传输记录（含失败任务）持久化至本地存储，失败发送支持一键重试；发送与接收进度卡片彻底分离互不覆盖。

### 新增核心功能 (P1 – P3)
- **P1 TCP / UDP 调试助手**：支持 TCP Client、多连接 TCP Server（客户端列表/单发/广播/踢出）、UDP 单播/广播/组播，支持 HEX/UTF-8/ASCII 编码、定时循环发送、收发字节/包计数与报文导出。
- **P1 综合分层网络诊断**：新增一键分层诊断（网卡 → 默认网关 → DNS → ICMP → TCP 端口，自动定位断点层次）与跨平台系统路由表视图。
- **P1 网卡实时监控与源地址绑定**：实时展示各网卡收发速率、累计流量、MTU、链路状态、链路速率、IPv6 及虚拟网卡识别（Docker / VMware / VPN 等），支持在吞吐量测试与 Socket 调试中指定本地绑定网卡 (`-B`)。
- **P1 设备管理与收藏库**：本地持久化收藏设备（名称、IP、MAC、厂商、分组、备注），扫描或 ARP 发现设备后可一键收藏或直达 Ping / 端口探测 / 吞吐量 / 传文件 / 唤醒。
- **P1 测试历史与多格式报告**：本地持久化保存测试参数、指标、明细与日志，支持两项历史记录横向对比及 CSV / JSON / 独立 HTML 报告导出。
- **P2 吞吐量高级模式**：支持多流并发 (`-P` + `[SUM]`)、双向测试 (`-d` / `-r`)、绑定源地址 (`-B`)、UDP 抖动与丢包 KPI、速率阶梯自动扫描与 TCP/UDP 自动对比。
- **P2 文件传输中心增强**：支持拖拽或选择文件夹递归展开队列、接收端弹窗确认（可临时覆写冲突策略）、快捷打开目录与文件定位。
- **P2 网络稳定性长期监控**：支持多目标长期监测、可用率统计、断网/恢复事件时间线、高延迟告警阈值与按小时趋势统计。
- **P2 自动化测试方案**：可视化编排多步骤验收方案（Ping / 端口 / DNS / HTTP / iPerf），支持重复轮数与每步阈值判定，自动生成验收报告并落库。
- **P3 嵌入式报文辅助工具**：新增 HEX / UTF-8 / ASCII / Base64 互转、16/32/64 位大小端翻转与 Int16/UInt16/Int32/UInt32/Float32 解码、CRC-8 / CRC-16 Modbus (BE & LE) / CRC-16 CCITT / CRC-32 / Sum8 / XOR8 校验计算，与 IPv4/CIDR 子网计算器及 WoL 整合。
- **P3 轻量 HTTP 接口调试**：升级支持 GET/POST/PUT/DELETE/PATCH/HEAD、自定义 Headers、请求体 Body、连接与首字节耗时瀑布、TLS 证书详情及响应头/响应体预览。

---

## v1.5.9
- 主进程拆分模块化 (`lib/main/*`)、随包 HRUFT 升级至 v4.1.0、支持 `--fast-start` 与批量多文件发送、新增端口探测/DNS/路由追踪/HTTP/子网/WoL 工具与集成测试。
