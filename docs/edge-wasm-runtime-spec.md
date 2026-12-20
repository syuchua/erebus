# Erebus Edge WASM Runtime & Cloud CDP 架构规格说明书（Spec）

- **状态**：第一版纵切已接入，Cloudflare Browser Run + R2 线上 smoke test 已通过（2026-12-20）
- **适用仓库**：`syuchua/erebus`、`syuchua/zpi`、`syuchua/zpi-plugins`
- **目标平台**：Cloudflare Workers + SQLite Durable Objects（`ErebusAgent`）+ `zpi-core.wasm`（Zig 0.17, `wasm32-freestanding`）
- **更新日期**：2026-12-20

---

## 1. 背景与总体设计原则

Erebus 当前的核心架构是 **Zero-VPS Autonomous Personal Agent on the Edge**：主推理内核 `zpi-core.wasm` 采用 **Sans-I/O + 0 Host Imports** 模型，在每次唤醒 Durable Object（DO）时 `< 5 ms` 冷启动，通过 `importState()` / `exportState()` 将状态持久化到 DO SQLite，并在空闲时零成本休眠。

为了让 Erebus 在**完全不依赖常驻 VPS 或本机 Mac mini 在线**的情况下，具备接近本地终端的**文件处理、Shell 管道、存储读写与真实浏览器交互能力**，本 Spec 记录两个边缘 WASM 子系统和一个 TypeScript CDP 子系统，其中 BusyBox WASI 仍是后续增强方案：

1. **纯 Zig Shell + VFS（支持 Yield 调 R2 / `web_fetch`）**：极轻量的无内核 Shell 与分层虚拟文件系统，原生融入 Erebus 的 Sans-I/O Yield 循环。
2. **Zig 管道 + BusyBox WASI 双模块**：由 Zig Shell 充当解析与管道调度器，按需将复杂 POSIX 文本/归档命令（`awk`、`sed`、`sort`、`diff`、`tar` 等）委托给裁剪后的 BusyBox WASI 子模块执行。
3. **TypeScript CDP 适配器 + 云端浏览器**：当前由 `src/browser-cdp.ts` 经 Worker WebSocket/CDP 与 Cloudflare Browser Run 或配置的 page-level CDP endpoint 交互。复用 Zig 浏览器核心编译为 WASM 是后续候选方向，尚未实现或验证其收益。

### 1.1 架构总览

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   Cloudflare Durable Object (ErebusAgent)                  │
│                                                                            │
│  ┌──────────────────────┐     Tool Calls     ┌──────────────────────────┐  │
│  │    zpi-core.wasm     │ ─────────────────► │   TS Host Dispatcher     │  │
│  │ (Agent Loop + BM25)  │ ◄───────────────── │  (Async I/O & Routing)   │  │
│  └──────────────────────┘    Tool Results    └───────┬──────────┬───────┘  │
│                                                      │          │          │
│         ┌────────────────────────────────────────────┘          │          │
│         ▼                                                       ▼          │
│  ┌─────────────────────────────────────────┐    ┌───────────────────────┐  │
│  │       Subsystem 1 & 2: Edge Shell       │    │ Subsystem 3: Browser  │  │
│  │  ┌───────────────────────────────────┐  │    │ ┌───────────────────┐ │  │
│  │  │  edge-shell.wasm (freestanding)   │  │    │ │ TypeScript CDP   │ │  │
│  │  │  Parser · Pipeline · VFS · Builtin│  │    │ │ page operations  │ │  │
│  │  └─────────┬─────────────────┬───────┘  │    │ └─────────┬─────────┘ │  │
│  │            │ Yield(R2/Fetch) │ Future   │    │           │ CDP WS   │  │
│  │            ▼                 ▼ (WASI)   │    │           ▼           │  │
│  │    [DO SQLite / R2]  ┌───────────────┐  │    │   Worker WebSocket    │  │
│  │    [safeEdgeWebFetch]│ busybox.wasm  │  │    │           │           │  │
│  │                      │ (planned)     │  │    └───────────┼───────────┘  │
│  │                      └───────────────┘  │                │ CDP WS       │
│  └─────────────────────────────────────────┘                ▼              │
└─────────────────────────────────────────────────────┬──────────────────────┘
                                                      │
                                  ┌───────────────────┴───────────────────┐
                                  │ Cloud Browser Provider (Configurable) │
                                  │ CF Browser Run / custom page-level CDP│
                                  └───────────────────────────────────────┘
```

### 1.2 核心设计原则

- **Sans-I/O 优先**：Zig 核心不直接持有异步网络或存储句柄。`zpi-core.wasm` 通过现有工具调用接口交给 TS dispatcher，Shell 子系统可用显式 `YIELD` 状态表达一条工具调用内部的异步 I/O。浏览器 adapter 则由 TypeScript 直接管理 WebSocket/CDP。
- **确定性与可休眠**：不假设长生命周期进程常驻内存。文件和记忆持久化到 DO SQLite 或 R2。浏览器 WebSocket 与 CDP session 是短期执行状态，不跨 agent turn 持久化。
- **体积与资源预算**：包体、内存、CPU、子请求和浏览器配额按实际账户计划与当前 Cloudflare 产品限制核实后配置。本文中的尺寸与调用预算是待压测的初始假设，不作为平台保证。Shell WASM 编译模块按 DO 实例缓存，并为每次 Shell 调用创建新 instance。
- **默认安全（SSRF + 沙箱隔离）**：网络访问复用现有校验逻辑并补足重定向检查；远端浏览器另行阻断本机、私网、link-local 和云元数据地址。VFS 与 R2 Key 强制按 DO Shard（`agentId`）前缀隔离。

### 1.3 验证状态与复现

- **Shell WASM**：Zig 0.17 编译 `src/edge-shell.zig` 为约 7.9 KB freestanding module，Node WASM tests 覆盖 fetch、VFS get/put/list/delete yield、过滤、引号、管道顺序和路径穿越。host dispatcher mocks 验证错误 ABI。线上 DO 工具链已通过 public fetch → R2 put → R2 get 端到端 smoke test。
- **CDP**：mock page-level protocol 和 Browser Run binding tests 覆盖命令、target 选择、截图附件、同轮复用、关闭和错误清理。独立 CDP probe 已验证本机 page target 协议往返。线上 Browser Run binding 已通过真实 Worker 导航公开页面、获取标题与快照并关闭 session 的 smoke test。
- **尚未验证**：`custom-cdp` 尚无真实第三方 page-level endpoint smoke test；DNS rebinding/浏览器子资源 SSRF 对抗验证也未做。Browserless/Browserbase 已从本期范围暂缓。Cloudflare Browser Run 和真实 R2 binding 已在线上 DO 运行路径验证。曾尝试本地 Vite Worker remote bindings，但 R2 proxy 返回 500、Browser Run WebSocket upgrade 超时。

### 1.3.1 Cloudflare Agents Runtime 对照

截至 2026-12-20，Cloudflare 的 `agents/lifecycle` 已稳定提供 capability 启动/事件分发与统一 SQLite job queue，并由 Lifecycle 单独拥有 DO 唯一 alarm。多个 capability 以稳定 owner ID 注册 job，按 `onJob()` 分发，支持 retry、reschedule、cancel 与 backlog 诊断。官方文档明确指出 RPC 不会经过 `fetch()`，也不会自动启动 Lifecycle；若引入该 SDK，使用 capability 的 RPC 方法需显式 `await lifecycle.start()`。

Erebus 继续保留自有 `DurableObject` 和 SQLite RPC 接口，暂不整套迁入 Agents SDK Lifecycle。本次新增 `runtime_jobs` 和 `owner/fn/payload` 分发，schedule 与 runtime job 共用一处 `reconcileAlarm()` 计算单个 alarm；现存 `schedules` 表仍保留面向用户的周期任务定义。因此它先解决 alarm 覆盖问题，但不是官方的单表队列实现。长期如果再加入 R2 lifecycle cleanup、MCP lease 等能力，应迁移为一张带 capability owner、稳定 job ID、due time、retry policy 的统一表，并把 schedules 视为 scheduler 的业务定义，或将每个 schedule occurrence 作为同队列 job。

官方 `agents/sessions` 提供树状消息历史、分支、流式读取、非破坏性 compaction 和按需文本检索，但该 capability 当前仍标记为 experimental。Erebus 的 `zpi-core.wasm` 使用线性序列化 snapshot，`rewind()` 修改活动 transcript，`compact()` 的结果保存回当前 snapshot；虽已有持久化和快速重建，尚无原始历史分支、摘要覆盖视图或全文检索。建议先增加版本化 transcript store 与可回退的 compaction snapshot，再评估 Sessions 稳定性及 zpi message 结构适配，避免为单一实验 API 锁定数据格式。

官方 Workers Observability 提供 invocation 自动 traces、logs 与 metrics；Agents tracing/diagnostics channels 增加 turn、RPC、job、schedule、tool 级语义事件。Erebus 已启用 Cloudflare observability，但 `activity_log` 和 SSE tool events 目前不能组成可查询的父子 trace。建议为每个 turn 生成 `trace_id/turn_id`，为 LLM request、每个 tool call、Browser Run session 与 R2 操作写结构化 span/event，记录耗时、成功状态和 provider/operation 名称，绝不写 prompt、API key、CDP URL query 或页面秘密；再以 Workers tracing 或 OTLP exporter 汇总，避免重复采集平台已有的 fetch/R2 子请求 span。

DO hibernation 是实例在事件边界空闲时回收内存实例并按需重建，SQLite/Storage 与接受的 hibernatable WebSocket 仍可持久。Erebus 已用 `ctx.acceptWebSocket()`、`setWebSocketAutoResponse()` 和无状态事件处理支持客户端 socket hibernation；WASM agent session 每次 turn 从 SQLite snapshot 重建，MCP/CDP socket 只在 turn 内存在。此次新增的 Browser Run orphan job 在 `launch()` 后立即持久化，并在确认关闭后删除，冷启动时先完成表结构初始化与 alarm 重算，过期 job 经 Browser binding 关闭，失败按有界指数退避；若部署已无 Browser binding，则删除本地 job，依靠 Browser Run 5 分钟 `keepAlive` 上限回收 provider session，本地兜底 alarm 设在 4 分钟后。它只恢复清理任务，不声称能恢复被中断的任意 JS turn。

建议的演进顺序：

1. 先继续使用当前直接 DO/RPC 架构。把所有新后台职责登记到 `runtime_jobs` 并只经 `reconcileAlarm()` 改动 alarm；随后将 schedules occurrence 逐步转为带稳定 job ID 的 queue entry，完成单表迁移与旧 schedule 数据兼容测试。
2. 为 Sessions 建立独立 transcript schema，保留 zpi 导出格式 adapter。先实现 append-only 原始消息、branch parent ID、compaction summary overlay 和可回滚活动 head，再考虑惰性 FTS；由于官方 Sessions API 仍是 experimental，不立即切换存储权威。
3. 建立与平台 trace 关联的 turn/tool 语义 span。先覆盖模型 fetch、tool start/end、Browser Run open/close、R2 操作与 durable job retry，再评估 Workers Trace Events/OTLP 的采样与敏感字段脱敏。

官方参考：[Capabilities](https://developers.cloudflare.com/agents/runtime/capabilities/)、[Lifecycle](https://developers.cloudflare.com/agents/runtime/lifecycle/)、[Jobs and alarms](https://developers.cloudflare.com/agents/runtime/lifecycle/job-queue/)、[Sessions](https://developers.cloudflare.com/agents/runtime/capabilities/sessions/)、[Diagnostics channels](https://developers.cloudflare.com/agents/runtime/observability/diagnostics-channels/)、[Agents tracing](https://developers.cloudflare.com/agents/runtime/observability/tracing/)、[Workers Observability](https://developers.cloudflare.com/workers/observability/)。

```sh
npm run build:edge-shell
npm test
node --test experiments/edge-runtime/cdp-protocol-probe.test.mjs experiments/edge-runtime/cdp-chrome-probe.test.mjs
```

### 1.4 当前实现边界

Shell 支持 `fetch URL` 或 `cat /workspace|/r2/PATH`，后接可选 `grep [-i] TEXT`、`head [-n] N`，以及可选末尾重定向到 `/workspace|/r2/PATH`；还支持 `ls /workspace|/r2/PREFIX/` 和 `rm /workspace|/r2/PATH`。列表最多显示 100 项或 32 KiB，可按前缀缩小范围。WASM 为 7.9 KiB、初始内存 512 KiB、最大内存 2 MiB。`/workspace` 存 DO SQLite，最多 128 个文件、总计 2 MiB。`/r2` 使用按 agent shard 隔离的 key 前缀。单次 source 与输出上限 64 KiB，grep pattern 限 256 bytes。R2 尚无自动过期策略，需在 bucket lifecycle 配置或依靠 `rm` 清理。尚无通用 POSIX shell 语法、变量展开、命令链、显式取消或 BusyBox applet。

浏览器 adapter 在每个 agent turn 内复用一条 CDP 连接并在轮末关闭。Browser Run 的 session ID 另写入 SQLite runtime job，4 分钟后由统一 alarm 兜底关闭；provider 返回 `closing` 或失败时按有界指数退避重试。Browser Run adapter 依据官方 binding API 文档并有 mock 测试。2026-12-20 在部署 Worker 上完成真实 Browser Run smoke test。普通本机 `cf dev` 的 Local Explorer 未列出 binding；remote dev proxy 下本地 Worker 的 CDP WebSocket/R2 请求失败，因此真实应用链路使用 Worker 部署验证。当前没有跨 turn 会话保活、cookie/session 管理、console/log 收集或截图归档。`browser_snapshot` 的元素 ref 现在带快照代次（`sN-eN`），`browser_act` 拒绝过期 ref，并检查引用节点仍连接于 DOM。click/press 可指定 0–5000 ms settle delay，但该 delay 不保证导航或 SPA 状态已完成。CDP Fetch guard 会逐个拦截并检查 HTTP(S)/WS(S) 子请求；DNS 解析后的私网目的地仍需 provider egress 规则才能可靠阻断 DNS rebinding。

`browser_act` 当前支持版本化 ref `sN-eN`、click/fill/type/press 和可选 bounded settle delay。`browser_eval` 可执行页面脚本，现已默认关闭，并可在 `/admin` 对可信页面单独开启。

---

## 2. 子系统一：纯 Zig Shell + VFS（支持 Yield 调 R2 / `web_fetch`）

### 2.1 目标与定位

在无操作系统内核的 Workers 环境中，为 Erebus 提供一个单工具入口 `edge_sh`，让模型能够用最熟悉的 Unix 风格命令完成：
- 工作区文件浏览、搜索、拼接、切片与落盘；
- 直接在 Shell 管道中拉取公网数据（`fetch` / `curl`）并做清洗与持久化；
- 将中间产物与大文件透明存入 R2，避免撑爆 DO SQLite 或 LLM 上下文。

### 2.2 VFS 分层挂载模型（Mount Table）

目标 VFS 在 `edge-shell.wasm` 内部维护路径规范化器（禁止 `..` 逃逸），按挂载前缀路由到不同后端。当前实现只有单文件 read/write，没有目录或 mount 系统调用：

| 挂载路径 | 存储后端 | 持久化周期 | 适用场景 | 宿主 I/O 方式 |
| :--- | :--- | :--- | :--- | :--- |
| `/tmp` | WASM 线性内存 | 单次 `edge_sh` 执行或单轮会话 | 管道临时文件、解压缓存 | 零 Yield（纯内存） |
| `/workspace` | DO SQLite（`vfs_files` 表） | DO 持久存储（随 DO shard 隔离） | 笔记、配置、脚本和小文件（阈值待测） | 预加载或按需 `YIELD_VFS_*` |
| `/r2` | Cloudflare R2 Bucket | 持久对象（前缀 `shards/{agentId}/`） | 大文件、下载网页归档、截图、二进制制品 | `YIELD_R2_GET` / `PUT` / `LIST` / `DEL` |
| `/proc/env` | 只读虚拟节点 | 运行时生成 | 当前 shard、时间、PoP、配额信息 | 零 Yield |

> **小文件与大文件分层策略**：先用配置化单文件和总空间上限做实验，测量 DO SQLite 写入、读回及迁移成本后再确定默认阈值。超限时提示改写 `/r2/...`，或透明将内容落入 R2 并在 SQLite 仅存指针元信息。R2 是对象存储，VFS 需自行定义覆盖写入、追加、目录枚举、删除和一致性语义。

### 2.3 内置命令集（纯 Zig，零外部依赖）

以下是目标命令集。当前落地子集只有 `fetch URL`、`cat PATH`、可选 `grep [-i] TEXT`、可选 `head [-n] N` 和末尾重定向，具体边界见 1.4 节。后续可在 `edge-shell.wasm` 中按优先级实现：
- **目录与文件**：`pwd`, `cd`, `ls` (`-l`, `-a`), `mkdir` (`-p`), `rm` (`-r`, `-f`), `cp`, `mv`, `touch`, `stat`, `find`
- **文本读取与过滤**：`cat`, `head`, `tail`, `wc`, `grep` (`-i`, `-n`, `-v`, `-c`), `echo`, `printf`, `tee`
- **结构化数据**：`jq`（轻量子集：路径取值、数组遍历、`keys`、`length`、`@tsv`/`@csv`）
- **网络桥接**：当前 `fetch <URL>` 是 GET 文本请求，Yield 到 `safeEdgeWebFetch()`。helper 会在每个 redirect 前重验目标，并限制响应字节与 redirect 次数。尚不支持原始二进制、POST 或完整 `curl -X/-H/-d/--raw`。
- **Shell 语法支持**：第一阶段先实现并测试简单命令、管道 `|` 和 `>`。`>>`、`2>&1`、`&&` / `||` / `;`、引号和环境变量应拆阶段实现，不能在没有解析器测试的情况下视为已支持。

### 2.4 Sans-I/O Yield 状态机协议

#### 当前原型 ABI

当前的固定缓冲区原型导出 `shell_input_ptr/capacity`、`shell_yield_ptr/len`、`shell_response_ptr`、`shell_output_ptr/len`、`shell_error_code`、`shell_start`、`shell_resume` 和 `shell_status`。状态值为 `0 DONE`、`1 YIELD_FETCH`、`2 YIELD_VFS_PUT`、`3 YIELD_VFS_GET`、`4 ERROR`、`6 YIELD_VFS_LIST`、`7 YIELD_VFS_DELETE`。当前 payload 是 UTF-8 JSON，VFS 以规范化绝对路径描述。实例仅供一条命令执行，宿主每次执行都创建新 instance，故状态不会跨请求残留。

`/workspace` 和 `/r2` 通过 `vfs_get` / `vfs_put` / `vfs_list` / `vfs_del` payload 路由，TS host 负责存储。R2 key 会自动加 `shards/{agentId}/` 前缀。host result 已提供 `{ stdout, stderr, exit_code, truncated }`，错误分类为语法/路径 `2`、资源上限 `3`、宿主 I/O `1`；当前硬上限触发错误而不返回部分内容，因此 `truncated` 保持 false。每条命令最多两个宿主操作（例如 get+put），最多一次网络 fetch。没有可中断同步 WASM 的取消机制或明确 CPU deadline。grep 使用 KMP 字符串匹配，pattern 限 256 bytes，以避免重复字符输入造成二次复杂度。

#### 后续稳定 ABI 设计

`edge-shell.wasm` 导出与 `zpi-core.wasm` 风格一致的最小 ABI：

```zig
// 导出函数（wasm32-freestanding, 0 host imports）
export fn shell_alloc(len: usize) [*]u8;
export fn shell_free(ptr: [*]u8, len: usize) void;
export fn shell_start(req_ptr: [*]const u8, req_len: usize) u32;   // 创建执行上下文，返回 handle
export fn shell_step(handle: u32, budget: u32) u32;                // 有界推进，返回 StepStatus
export fn shell_yield_ptr(handle: u32) [*]const u8;                // 当前 Yield 请求 JSON 指针
export fn shell_yield_len(handle: u32) usize;
export fn shell_resume(handle: u32, resp_ptr: [*]const u8, resp_len: usize) void;
export fn shell_result_ptr(handle: u32) [*]const u8;               // 最终 stdout/stderr/exit_code JSON
export fn shell_result_len(handle: u32) usize;
export fn shell_destroy(handle: u32) void;
```

ABI 还需定义版本号、返回指针的有效期、UTF-8/二进制载荷约定、分配失败处理、取消和状态导入/导出。`budget` 限制一次 WASM 调用中的解释器工作量，避免大输入和恶意循环超出 CPU 预算。跨 invocation 恢复应序列化显式执行状态，不依赖同一个 WASM instance 或 DO isolate 常驻。

#### 后续稳定 ABI 的 `StepStatus` 与 Yield Op 列表（设计草案）

| `StepStatus` | 含义 | Yield Payload 示例 | 宿主动作 |
| :--- | :--- | :--- | :--- |
| `0 (DONE)` | 命令执行结束 | 读取 `shell_result_*` | 返回 `{ stdout, stderr, exit_code, truncated }` |
| `1 (YIELD_VFS)` | 需访问 SQLite/R2 | `{"op":"vfs_get","path":"/workspace/report.md"}` | 查 DO SQLite 或 `env.EREBUS_R2.get()` |
| `2 (YIELD_FETCH)` | 执行受限 `fetch` | `{"op":"fetch","url":"<target-url>"}` | 调受限网络 helper，校验初始 URL 与重定向目标，限制响应字节和耗时 |
| `3 (YIELD_WASI)` | 委托 BusyBox WASI | `{"applet":"awk","argv":[...],"stdin_b64":"...","cwd":"/workspace"}` | 启动子系统二的 BusyBox WASI 实例 |
| `4 (ERROR)` | 语法错误或内部故障 | 当前固定状态码，未来读取 `shell_result_*` | 返回错误给模型 |

#### 执行示例：当前支持的 `web_fetch` + 管道 + R2

```sh
fetch "https://example.com/releases" | grep -i "release" | head -n 20 > /r2/releases/latest.txt
```

1. `shell_start` 解析出 3 段管道 + 1 个输出重定向。
2. Shell 执行到 `fetch`，返回 `YIELD_FETCH`；TS 宿主调用 `safeEdgeWebFetch()` 拿回文本，调用 `shell_resume()`。
3. Zig 内置 `grep` 与 `head` 在 WASM 内存内完成过滤。
4. 重定向目标匹配 `/r2/...`，返回 `YIELD_VFS_PUT`；TS 宿主写入 `env.EREBUS_R2.put("shards/{agentId}/releases/latest.txt", data)` 后 `shell_resume()`。
5. Shell 返回 `DONE`。当前 ABI 尚不提供 POSIX 退出码。

### 2.5 资源与安全限制

- **当前 WASM 预算**：初始线性内存 512 KiB，允许增长至 2 MiB，WASM stack 128 KiB。source 与 pipeline output 上限各 64 KiB。每条命令最多一个 source 和一个 VFS destination yield。
- **Workspace 限额**：每 agent 最多 128 个 SQLite VFS 文件，总大小 2 MiB，单文件不能超过 64 KiB。
- **网络读取**：`edge_sh` 将 `safeEdgeWebFetch()` 限为每次 65,408 bytes，并在 Shell 再校验 64 KiB 上限。helper 每跳校验 redirect 地址，最多五次 redirect。
- **配额计数**：宿主保守地按每次 Shell 工具最多 8 次 subrequest 计入 turn soft budget。后续应把 redirect 与 R2 实际操作数传回调用层精确计数。
- **计算限制**：命令输入最多 4,096 字符，grep pattern 最多 256 bytes，head 最多 1,000 行。当前没有基于 deadline 的 WASM fuel interruption，输入容量是主要的同步计算边界。

---

## 3. 子系统二：Zig 管道 + BusyBox WASI 双模块架构

### 3.1 为什么采用双模块而非全量手写或单一大包？

- **仅靠纯 Zig Shell 的短板**：`awk`、`sed`（完整正则回溯与地址范围）、`sort`（多键/数值/去重）、`cut`、`tr`、`diff`、`patch`、`tar`、`gzip`、`base64`、`sha256sum`、`xargs` 等工具语义细节极多，全部手写维护成本过高。
- **仅靠 BusyBox WASI 的短板**：WASI Preview 1 没有 `fork()`/`exec()`/`pipe()`，BusyBox 自带的 `ash` 在 WASI 下无法像 Linux 那样创建真实子进程管道；同时它无法原生感知 Cloudflare R2 和 Erebus 的 `safeEdgeWebFetch`。
- **双模块互补**：
  - **Zig Shell（控制面）**：拥有完整的词法分析、管道编排、重定向、VFS 挂载与 Yield 能力。
  - **BusyBox WASI（执行面）**：作为“无状态纯计算 Applet 池”，仅接收单条命令的 `argv`、`stdin` 和受限 VFS 视图，运行完即释放。

### 3.2 BusyBox WASI 裁剪清单

编译目标为 `wasm32-wasi`（通过 `wasi-sdk` 或 Zig 交叉编译），仅开启**纯内存/纯文件操作、无 `fork`/无 `socket`/无 `tty` 依赖**的 Applet：

| 类别 | 建议开启的 Applets | 明确禁用 |
| :--- | :--- | :--- |
| 文本处理 | `awk`, `sed`, `sort`, `uniq`, `cut`, `tr`, `paste`, `comm`, `fold`, `nl`, `rev`, `strings` | `vi`, `less`, `more`（依赖 TTY） |
| 对比与补丁 | `diff`, `patch`, `cmp` | — |
| 编码与校验 | `base64`, `md5sum`, `sha256sum`, `sha512sum`, `cksum`, `hexdump`, `od` | — |
| 归档与压缩 | `tar`, `gzip`, `gunzip`, `zcat`, `bzip2`, `unzip` | — |
| 工具辅助 | `date`, `seq`, `expr`, `basename`, `dirname`, `realpath`, `env`, `true`, `false`, `test` | `sh`/`ash`, `ps`, `kill`, `mount`, `wget`, `nc`, `ping` |

> **体积目标**：`400–800 KiB gzip` 暂作为待测目标。需以实际构建产物、部署包体计算方式和当前 Cloudflare 计划验证后，再决定按需加载或是否拆 Worker。

### 3.3 TS 宿主 WASI Preview 1 Shim（待验证）

实现自定义 `wasi_snapshot_preview1` 适配层在技术上可行，但尚未估算完整度和维护成本。文件描述符、iovec、路径解析、preopen、目录枚举、错误码和 WASM 线性内存安全都需要测试。先选定 BusyBox 构建方式与 applet，编译并运行单个 applet 后再决定自建 shim 或采用已有 runtime。300 行和完整 applet 兼容不能作为既定估算。

- **标准流映射**：
  - `fd 0 (stdin)`：绑定 Zig Shell 传来的上游管道字节缓冲（`Uint8Array`）。
  - `fd 1 (stdout)` / `fd 2 (stderr)`：写入受 `maxOutputBytes`（默认 `4 MiB`）限制的内存缓冲区。
- **参数与环境**：实现 `args_sizes_get`、`args_get`、`environ_sizes_get`、`environ_get`（`argv[0]` 固定为目标 applet 名，如 `"awk"`，触发 BusyBox multicall 分发）。
- **虚拟文件系统挂载（Preopened Dir）**：
  - 仅挂载当前命令引用的内存文件视图（从 Zig Shell 的 `/tmp` 与按需拉取的 `/workspace` 文件构建只读或可写内存 Map）。
  - 实现最小子集：`fd_prestat_get`、`fd_prestat_dir_name`、`path_open`、`fd_read`、`fd_write`、`fd_seek`、`fd_close`、`fd_fdstat_get`、`fd_filestat_get`、`path_filestat_get`、`fd_readdir`。
  - 凡是未实现的系统调用（如 `sock_*`、`poll_oneoff`）统一返回 `ENOSYS (52)`。
- **时间与随机**：`clock_time_get` 映射 `Date.now()`，`random_get` 映射 `crypto.getRandomValues()`。
- **退出处理**：`proc_exit(code)` 抛出内部哨兵异常 `WasiExit(code)`，由宿主捕获并把 `{ stdout, stderr, exit_code, dirty_files }` 回传给 `shell_resume()`。

### 3.4 管道编排与写回语义

当用户执行混合管道：
```sh
fetch "$CSV_URL" | awk -F, '$3 > 100 {print $1, $3}' | sort -k2 -nr | head -n 10 > /workspace/top10.txt
```

1. `fetch` → Zig Shell `YIELD_FETCH` → 宿主 `safeEdgeWebFetch` → 输出缓冲 `B1`。
2. `awk` → Zig Shell 未命中内置命令，查 Applet 白名单命中 → `YIELD_WASI(applet="awk", stdin=B1)` → 宿主实例化 `busybox.wasm`（复用已编译的 `WebAssembly.Module`，实例化耗时待测）→ 返回 `B2`。
3. `sort` → `YIELD_WASI(applet="sort", stdin=B2)` → 返回 `B3`。
4. `head` → Zig Shell 内置直接执行 → 得到 `B4`。
5. `> /workspace/top10.txt` → `YIELD_VFS` 写入 DO SQLite `vfs_files` 表。

若某条 BusyBox 命令修改了文件（例如 `patch` 或 `tar -xf`），WASI Shim 会把变更后的 `dirty_files` 列表随 `shell_resume()` 同步回 Zig Shell 的 VFS 变更集，最终统一落盘到 SQLite/R2。

### 3.5 风险与兜底

- **Workers CPU 时间限制**：按目标 Cloudflare 账户计划核实请求 CPU 预算并在 Worker runtime 实测。对 `busybox.wasm` 设置可配置输入体积和运行预算，默认值在 benchmark 后确定。
- **WASM 内存回收**：每次 WASI 调用使用独立的 `WebAssembly.Instance`（共享编译好的 `WebAssembly.Module`），调用结束即丢弃实例引用，避免 BusyBox 内部静态全局变量或未释放堆内存跨命令污染。

---

## 4. 子系统三：TypeScript CDP adapter + 云端浏览器

### 4.1 当前实现

当前浏览器工具由 `src/browser-cdp.ts` 实现，CDP 命令和 JSON-RPC 响应由 TypeScript adapter 处理，页面交互通过 Worker 原生 WebSocket 连接。它复用 `zpi-plugins/plugins/browser` 已验证过的交互模型（紧凑页面快照和带代次的 `sN-eN` 元素引用），但目前没有复用或编译该插件的 Zig 源码。

工具包含 `browser_open`、`browser_snapshot`、`browser_act`、`browser_screenshot`、`browser_eval` 和 `browser_close`。`browser_act` 使用带快照代次的 `sN-eN` ref 并拒绝已过期的代次，click/press 支持可选 0–5000 ms settle delay。`browser_eval` 可执行页面脚本，默认不注册，需在 `/admin` 单独开启。截图返回 JPEG 图片附件，不在 R2 归档。

### 4.2 Provider 和连接生命周期

配置支持两种入口：

- `cf-browser-run` 使用 Cloudflare `BROWSER` binding 的 `launch({ targets: true })`，选择 page target，调用 `connectSession()`，并通过 session Fetcher 的 WebSocket upgrade 建立连接。
- `custom-cdp` 连接配置的 page-level `wss://` URL。可在 `/admin` 设置，也可通过 Worker secret `CDP_WS_URL` 提供默认值。`/admin` 会拒绝 query/hash，避免凭证型 endpoint 写入 DO SQLite；需要 query token 时必须使用 Worker secret。只支持单 page target WebSocket 与标准 CDP request/response 形状，不支持 browser-level endpoint、Target attach/sessionId 多路复用或自定义握手头。连接由 Worker 发起，provider 必须通过 DNS 和 egress 规则阻断私网及 metadata 目标。

同一 agent turn 内复用 CDP 连接。turn 收尾时主动关闭 socket，并关闭 Browser Run session；不依赖 socket 或浏览器会话跨 DO invocation 保活。Browser Run 使用 5 分钟 inactivity keepAlive 作为异常清理兜底。自定义 endpoint 的连接和远程 session 生命周期由 provider 决定。

Browser Run 的目标选择和 session transport 有 mock binding 测试。2026-12-20 已在真实 Worker 上通过 Browser Run 线上 smoke test。本地 Vite remote binding 下，R2 proxy 返回 500，Browser Run WebSocket upgrade 超时，因此这两条应用链路使用 Worker 部署验证。Browserless、Browserbase 兼容性尚未验证。

### 4.3 安全边界

`browser_open` 仅接受不带用户名/密码的 HTTP(S) URL，并拒绝 loopback、私网、link-local、保留 IPv4、特殊 IPv6、metadata 主机和常见非标准 IP 表示。CDP endpoint 必须是公共 `wss://` URL。目标校验在 Browser Run session 创建之前完成。导航前配置 `Network.setBlockedURLs` 和 CDP `Fetch.requestPaused` guard，逐条检查 HTTP(S) 子资源及重定向目标。规则不包含 DNS 解析后的目的地校验，也未证明能覆盖所有浏览器内部 scheme、下载、WebSocket 出站或 provider 特有请求。provider egress 规则仍是 DNS rebinding 的必要防线。

这些字符串/IP 检查不能替代 provider 侧 DNS 解析后的 egress 限制，无法完整抵御 DNS rebinding 或所有 IPv6 表示形式。使用自定义 endpoint 时需确保 provider 自身实施私网和元数据地址阻断。页面脚本执行是高权限功能，恶意网页可能诱导模型执行具有副作用的代码。

### 4.4 验证结果与后续评估

mock protocol/binding 测试覆盖导航、快照、交互、截图附件、同轮复用、关闭与异常清理。本地模拟 CDP endpoint/headless Chrome probe 已验证协议往返。2026-12-20 的真实 Worker smoke test 验证了 Browser Run 账户资格、target 返回、WebSocket/CDP transport，以及同轮导航、snapshot、close。线上 R2 smoke test验证了 DO 的 put/get 路由。测试对象已删除，`edge_shell_enabled` 已恢复关闭。

后续可评估从 `zpi-plugins/plugins/browser` 抽取纯 Zig Sans-I/O CDP 核心并编译为 WASM。评估依据应是逻辑复用、包体、接口复杂度和 Workers 调试维护成本；当前 TS adapter 已提供工作的最小纵切，因此 Zig WASM 不属于本次已实现能力。需要本机登录态或内网访问时，云端浏览器不适用，可后续评估经出站 MCP 路由到用户管理的本地浏览器。

### 4.5 暂缓的平台与范围

当前目标 provider 仅为 Cloudflare Browser Run 和兼容的 `custom-cdp` page-level WebSocket。Browserless、Browserbase 暂不接入，避免为其 browser-level CDP 和独立 session API 增加 session manager 与 Target attach 协议层。未来若扩展，需将 provider transport 和 page-target session 拆层，并增加独立凭据/生命周期适配。该工作不属于当前验收范围。

`custom-cdp` 当前只支持 Worker 可网络访问的公共 `wss://` page endpoint。它不等同于 Erebus 直接连接开发机 `localhost` 或家庭内网 Chrome。若要使用本机已登录浏览器，需要另外建立用户可控且有认证的连接路径，例如出站 MCP 或专门配置的安全隧道，并单独评估内网访问权限。
---

## 5. Erebus 集成设计与配置变更

### 5.1 `cloudflare.config.ts` 与 `src/types.ts` 扩展

R2 为可选 binding，未配置时不影响现有部署。R2 bucket 通过构建环境变量 `EREBUS_R2_BUCKET` 指定。Browser Run 通过 CF CLI 的 Browser binding `BROWSER` 配置。自定义 CDP endpoint 可用 `/admin` 配置，或通过 Worker secret `CDP_WS_URL` 提供：

```ts
// cloudflare.config.ts
EREBUS_R2: bindings.r2({ name: envObj.EREBUS_R2_BUCKET })
```

```ts
// src/types.ts -> Env 新增可选字段
export interface Env {
  // ...现有字段
  EREBUS_R2?: R2Bucket;
  BROWSER?: BrowserRun;
  CDP_WS_URL?: string;
}

// src/types.ts -> CDP URL 不在 PublicAgentConfig 中回传
export interface AgentConfig {
  // ...现有字段
  edge_shell_enabled?: boolean;
  browser_enabled?: boolean;
  browser_provider?: "cf-browser-run" | "custom-cdp";
  browser_cdp_ws_url?: string;
}
```

CDP endpoint 从 public config 响应中剔除。UI 的密码字段为空时保留旧值。`/admin` 拒绝 query/hash，带 query token 的 endpoint 只能通过 Worker secret `CDP_WS_URL` 注入，secret 不写入 DO SQLite。

### 5.2 注册给 `zpi-core.wasm` 的工具清单

| 工具名 | 所属子系统 | 启用条件 | 核心能力 |
| :--- | :--- | :--- | :--- |
| `edge_sh` | 子系统一 | `edge_shell_enabled`（R2 目标另需 `EREBUS_R2` binding） | fetch/cat、grep/head、重定向、前缀 `ls` 和单文件 `rm` |
| `browser_open` | 子系统三 | `browser_enabled` + Browser Run binding 或 page-level CDP endpoint | 导航公开 HTTP(S) URL，设视口并返回 URL、标题 |
| `browser_snapshot` | 子系统三 | 同上 | 返回可见文本与 `sN-eN` 交互元素引用 |
| `browser_act` | 子系统三 | 同上 | 基于当前代次 `sN-eN` 执行 click/fill/type/press |
| `browser_screenshot` | 子系统三 | 同上 | 返回不超过 1.4 MB base64 的 JPEG 图片附件 |
| `browser_eval` | 子系统三 | 同上 | 执行最多 4000 字符的页面表达式 |
| `browser_close` | 子系统三 | 同上 | 轮中提前关闭当前 CDP socket 和 Browser Run session |

### 5.3 DO SQLite 新增表结构

```sql
CREATE TABLE IF NOT EXISTS vfs_files (
  path TEXT PRIMARY KEY,
  content BLOB NOT NULL,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

不含 query/hash 的 CDP endpoint 可保存在 `kv` 中的 AgentConfig JSON，不写入 `vfs_files`。公开 config/status API 会剔除 endpoint。含 query token 的连接地址应通过 Worker secret `CDP_WS_URL` 提供。

---

## 6. 分阶段实施路线图与验收标准

### Phase 1：Cloudflare Worker 中的 CDP provider 验证（实现与真实 Worker smoke test 完成）
1. 已实现 `BROWSER` binding `launch({ targets: true })` → 选择 page target → `connectSession(sessionId, { targetId })` → session Fetcher WebSocket upgrade，并在轮末关闭 session。
2. 已实现 `/admin` provider 选择，支持 CF Browser Run 和直连 page-level CDP WebSocket。CDP 协议层用 mocked binding/socket 覆盖了导航、DOM、交互、截图及资源清理。带凭证 query 的 endpoint 由 Worker secret `CDP_WS_URL` 提供。
3. **已验收**：2026-12-20 真实 Worker 完成 Browser Run session 创建、page target CDP upgrade、公开页面导航、快照和轮末关闭。另通过 Cloudflare CLI 独立确认账户可创建/关闭 Browser Run session。第三方 provider 尚未验收。

### Phase 2：纯 Zig Shell + VFS（最小纵切已完成）
1. 已有 `fetch` / `cat` → 可选 `grep -i` / `head` → 可选写入 `/workspace` 或 `/r2` 的有序管道 parser。
2. 已落地 `vfs_files`、每 agent 128 文件 / 2 MiB 限额、可选 `EREBUS_R2` binding 和 `edge_sh` 工具。R2 支持前缀列举（100 项上限）和单对象删除。
3. **已覆盖**：WASM yield cycle、SQLite VFS get/put/list/delete payload、路径穿越和语法注入拒绝、fetch 重定向安全和字节上限。宿主 ABI 返回 stdout/stderr/exit_code/truncated，并限制每条命令最多两个 host operations。
4. **已验收**：部署 Worker 中通过 `edge_sh` 执行公开 fetch、写入 R2、再读回文件。smoke object 已删除，Shell 配置恢复关闭。显式取消和 CPU deadline 仍未实现。

### Phase 3：BusyBox WASI 双模块增强
1. 先构建并运行一个裁剪 BusyBox applet，验证目标 WASI ABI、启动方式、体积和真实 syscall 需求，再决定是否发布。
2. 评估已有 WASI runtime 与自建 shim 的实现成本后，选择适配层并对接 `edge-shell.wasm` 的 `YIELD_WASI`。
3. **验收**：混合管道 `fetch "$URL" | awk ... | sort -u | diff ...` 正确执行，单次调用内存有界，超限输入触发优雅截断或超时退出。CPU 时间与包体阈值按当前 Cloudflare 计划实测。

### Phase 4：云端 + 本地混合路由（可选）
1. 为本地 `zpi mcp serve` 补充 `--plugins` 支持，使 Mac mini 上的原生 `zpi-browser` 也能通过出站 MCP 暴露给 Erebus。
2. 在 Erebus 提示词或工具路由层区分“云端无状态浏览器”与“本地带登录态浏览器”，实现无缝互补。

---

## 7. 待决问题（Open Questions）

1. **`custom-cdp` 真实验收**：契约已限定公共 page-level `wss://` WebSocket、Worker 发起连接、标准单目标 CDP 消息；凭证 query 只允许 Worker secret。仍缺一个真实 custom endpoint 的连接、导航、snapshot、screenshot 和关闭 smoke test。当前只对 Browser Run 有真实线上验收。Browserless/Browserbase browser-level endpoint 不在范围。
2. **本地浏览器路线**：当前决定云端 Worker 不直连开发机 localhost 或内网。若需本机登录态，后续评估出站 MCP 或用户自建的安全隧道，并单独限定可访问网段和认证。
3. **浏览器动作稳健性**：已有版本化 ref、detached node 检查和 click/press settle delay；仍需用真实页面覆盖 full navigation、SPA transition、弹窗和多 frame 行为，并决定是否加显式 wait-for-navigation/state 工具。
4. **浏览器 SSRF 剩余风险**：已强化 DNS 前的 IPv4/IPv6/保留地址判断、子请求 Fetch guard 和无效导航的早期拒绝。尚需真实 provider egress 验收，以及 DNS rebinding、下载和 WebSocket 出站对抗测试。浏览器进程最终连接 IP 由 provider 控制。
5. **高权限页面副作用**：`browser_eval` 默认关闭并可由 `/admin` 单独启用。当前没有逐次人类确认 UI，启用后工具调用可在页面输入、点击或提交表单。仍需在 agent policy 中明确 prompt injection 处理原则和信任边界。
6. **R2 对象保留**：Shell 已提供按 agent 前缀列举和单对象删除，列表上限 100。尚未配置 bucket 生命周期，也未决定自动保留期。R2 binding 本身不提供本项目的全 agent 总容量配额。
7. **Shell 取消与 CPU deadline**：host 结果已包含 stdout、stderr、exit code 和 truncated 字段，资源超限有独立代码。每条 Shell 命令最多两个 host operations、最多一次 fetch。同步 WASM 运行没有中途取消，且当前未单独测量 CPU deadline。
8. **BusyBox 体积与运行时**：若启动 Phase 3，再核实 WASI ABI、包体、WASM 动态加载和 CPU/memory 预算。
9. **产物同步**：CI 现在在 typecheck 前构建 Zig shell WASM。当前没有独立 BusyBox 或 Zig browser WASM 产物；若引入新二进制，再增加来源和 SHA-256 校验。
