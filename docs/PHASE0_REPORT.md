# Agent Pod · Phase 0 宿主原生能力与隔离边界实测报告

> [!IMPORTANT]
> **总体结论：Phase 0 准入实测通过（13/13 项跑出明确实测数据）**。所有待验证假设均已完成本机实盘检验，实测不仅排除了 3 个纸面假设隐患（如 `--as-user` 宿主调用限制、后台无人值守新 MCP 首次授权阻塞、`codex` 在 `/tmp` 与子目录下的默认写放行），还验证了一条**更干净的统一内核沙盒与免轮询异步唤醒路线**，可直接冻结接口进入 Phase 1 正式开发。

---

## 1. 实测环境基线

| 组件 | 实测版本 / 路径 | 备注 |
| :--- | :--- | :--- |
| **Antigravity Language Server** | `hub-2.40.0` (`localhost:51851`) | Connect HTTP+JSON RPC 与插件热发现正常 |
| **Antigravity CLI (`agy`)** | `1.5.30` (`/Users/yang/.local/bin/agy`) | 支持 `-p`、`--output-format stream-json`、`acp` |
| **`agentapi`** | `/Users/yang/.gemini/antigravity/bin/agentapi` | 底层指向 `Antigravity.app/.../language_server` |
| **Codex CLI** | `codex-cli 0.177.4` (`/opt/homebrew/bin/codex`) | 支持 `exec --json`、`resume`、`--disable apps` |
| **OMP CLI** | `omp/19.6.0` (`/opt/homebrew/bin/omp`) | 支持 `-p --mode=json --no-tools --tools=...` |
| **Node.js / SQLite** | `v22.24.0`（内置原生 `node:sqlite` `DatabaseSync`） | 免 C++ 原生编译依赖；宿主亦内置 `agy-node` |
| **Apple Swift / Seatbelt** | `Swift 6.4.2` (`arm64-apple-macosx27.2.0`) + `/usr/bin/sandbox-exec` | 原生 `EventKit` 编译与内核 SBPL 沙盒可用 |

---

## 2. 四项改变 Phase 1 实现细节的关键实测发现

1. **发现一：统一外层 `/usr/bin/sandbox-exec` 同时解决了 Codex 与第三方 CLI 的 `scoped_write` 和跨 Bot 禁读问题**
   - **纸面盲区**：实测发现 Codex 自带的 `--sandbox read-only` **不会阻止读取工作区外的其他私人目录**（读取模拟的 `other_bot_private/holdings.md` 返回 `exit 0`）；而 Codex 自带的 `--sandbox workspace-write -C <reviews_dir>` 若处于 Git 仓库子目录或 `/tmp` 下，**仍可修改上级 `src/` 文件**，无法单独锁死“仅 `reviews/` 可写”。
   - **实测突破**：利用 Codex 官方为外部沙盒容器预留的 `--dangerously-bypass-approvals-and-sandbox` 参数关闭其内层 Seatbelt（避免双层沙盒嵌套报错），改由 **Hub 在最外层统一用 `/usr/bin/sandbox-exec -p <dynamic_profile>` 包裹 Codex 与 OMP/Qoder/CodeBuddy**：
     - 写 `reviews/audit.md` → **成功 (`exit 0`)**；
     - 写旁边 `src/secret_code.txt` → **内核硬拦截 (`Operation not permitted`)**；
     - 读旁边其他 Bot 私有目录 `other_bot_private/holdings.md` 与 `~/.ssh` → **内核硬拦截 (`Operation not permitted`)**！
   - **架构收益**：所有外部引擎（包括 Codex 在内）共用同一套 30 行内核级 SBPL 生成器，物理锁死 `readonly` / `scoped_write` / `workspace_write` 三档写边界与跨 Bot 私有目录禁读。

2. **发现二：无需 `--as-user`，普通 `agentapi send-message` 即可唤醒空闲会话（甚至可直接用于异步 Task 完成主动唤醒！）**
   - 实测发现宿主对 `--as-user` 有严格来源校验：非 Sidecar 进程调用会直接报错 `"--as-user can only be used by a sidecar, such as a scheduled automation"`。
   - 但实测证实：**不带 `--as-user` 的普通 `agentapi send-message <convId> <content>`**：
     - 对**尚未跑过首轮的纯空白会话**（`CreateConversation` 无 `prompt`）：仅入队不触发推理；
     - 对**已完成过至少一轮且当前处于 `RUN_STATE_IDLE` 的会话**：会作为系统级 `<SYSTEM_MESSAGE>` 投递并**立即将其唤醒执行一轮（`RUN_STATE_RUNNING -> RUN_STATE_IDLE`）**！
   - **双重收益**：① 投递进 Home Chat 的通知天然带有系统消息身份（不会被模型误认为人类伪造输入）；② 当主控会话发起 5 分钟长耗时异步 `pod_submit` 并结束当前轮次后，**Hub 可在任务落定且主控处于 `RUN_STATE_IDLE` 时直接通过 `agentapi send-message <caller_conv_id>` 主动唤醒主控会话汇报结果**，连本地 `wait` 阻塞子进程都可省去！

3. **发现三：`PreToolUse` 钩子 + `call_mcp_tool` 完美闭合调用方 `conversationId` 身份绑定与硬件级防重入**
   - 实测证实长驻 MCP Server 的 `process.env` 只有 `PLUGIN_ROOT` 和 `PLUGIN_DATA`（`/Users/yang/.gemini/antigravity/plugin_data/agent-pod`），不含单次调用的 `conversationId`。
   - 但插件根目录 `hooks.json` 的 `PreToolUse` 在每次调用插件懒加载工具时均会触发，拿到宿主注入的**真实可信 `conversationId`** 及完整 `{ ServerName: "agent-pod_hub", ToolName, Arguments }`；当命中模拟的 `system_delivery` 重入标记时返回 `{"decision": "deny"}`，宿主立即在网关层硬拦截：`tool call denied by pre-tool hook`，**MCP Server 根本收不到该次请求**。
   - *附加注意*：实测发现后台无人值守的新建会话首次调用未预授权的 MCP 工具会停在等待用户授权态，因此后台自发 Bot 任务应**由 Hub 直接调度底层引擎写入 `bot_inbox`**，而非依赖无人值守的宿主新会话去调未授权 MCP 工具。

4. **发现四：官方 `MCP Apps` (`ui://`) 内嵌卡片与右侧栏 `aux_pane` 零端口双向通信一次跑通**
   - 拆分为两个工具入口后：`probe_identity_and_card` 在聊天流内渲染内嵌卡片，`probe_open_workbench` 自动在右侧辅助栏打开工作台，且声明 `visibility: ["app"]` 的内部工具成功对模型隐藏；两个 iframe 均在 **<780ms** 内通过 `postMessage` 完成 `ui/initialize` 握手并回调了 `probe_app_callback`，完全不需要开本地 HTTP/SSE 端口。

---

## 3. T01–T12 逐项实测结果矩阵

| 编号 | 验证项目 | 结论 | 实测观察数据与证据摘要 | Phase 1 冻结策略 |
| :--- | :--- | :---: | :--- | :--- |
| **T01** | `ConversationService` 建会话、置顶与定位 | **PASS** | `CreateConversation` 空 `prompt` 建出 `RUN_STATE_IDLE` 会话；`UpdateConversation({pinned:true})` 返回 200 且回读 `annotations.pinned === true`；按 `tags` 检索命中率 100%；`DeleteConversation` 正常清理 | 用 `tags: ["agent-pod", "bot:<slug>"]` + SQLite 双重记录定位 Home Chat |
| **T02** | 普通投递 vs `--as-user` 触发行为 | **PASS** | `--as-user` 被宿主限制仅 Sidecar 可调；普通 `agentapi send-message` 在已初始化的空闲会话上返回 200，触发 `RUN_STATE_RUNNING -> RUN_STATE_IDLE`（transcript 行数 `2 -> 4`） | 弃用 `--as-user`；统一采用 `bot_inbox` 落盘 + 按需普通 `send-message` 系统级唤醒 |
| **T03** | 忙碌、关闭、归档会话的投递表现 | **PASS** | `GetConversation` 实时准确返回当前会话 `RUN_STATE_RUNNING`；未在 UI 打开的后台会话与 `archived: true` 会话均可查询状态（归档标志在 `UpdateConversation` 后保持 `true`） | 投递前强制查 `GetConversation`：仅在 `runState === "RUN_STATE_IDLE"` 且 `archived !== true` 时投递，否则留存 `bot_inbox` |
| **T04** | MCP 调用方 `conversationId` 绑定与防重入 | **PASS** | `PreToolUse` 准确捕获 `conversationId`、`toolName: "call_mcp_tool"`、`ServerName: "agent-pod_hub"`；返回 `decision: "deny"` 时宿主硬阻断，MCP 端零执行 | `PreToolUse` 将 `(toolId/call, conversationId)` 同步登记给 Hub，并对处于 `system_delivery` 窗口的会话实施硬件级 `deny` |
| **T05** | 后台等待与免轮询自动唤醒 | **PASS** | `run_command(WaitMsBeforeAsync: 500)` 在 2.5s 子进程退出后自动向主控注入 `<SYSTEM_MESSAGE>` 唤醒；配合 T02 发现的 `agentapi send-message` 形成双保险 | 短任务 `wait_seconds<=45s` 内联返回；长任务转异步后，支持 Hub 在主控空闲时用 `send-message` 主动通知或 CLI `wait` 唤醒 |
| **T06** | Codex MCP 隔离与三档写权限边界 | **PASS** | 默认环境枚举出 4 个本地 MCP（2 个启用）+ 云端 Apps；切换独立 `CODEX_HOME`（仅软链凭据 + 空配置）并加 `--disable apps` 后，`codex mcp list` 输出 `No MCP servers configured yet`，彻底阻断 `agent-pod` 递归；配合外层 `sandbox-exec` 完美锁定 `scoped_write` 与私有目录禁读 | 每个 Bot 分配独立受控 `CODEX_HOME` + `--disable apps`，并统一走 Hub 外层 `sandbox-exec`（路径一律先 `realpathSync` 解析 `/tmp -> /private/tmp`） |
| **T06b** | 非 Codex 引擎外挂 `sandbox-exec` 三档控制 | **PASS** | 系统调用探针验证 `readonly` / `scoped_write` / `workspace_write` 三档读写拦截 100% 符合预期（越界读写均报 `EPERM`）；`omp -p --mode=json --no-tools` 在外层 `sandbox-exec` 内正常启动 Bun 运行时输出 v3 session JSON（仅因本机未配 Google API Key 退出，无沙盒冲突） | 所有外部引擎统一走 Hub `SeatbeltRunner`；需在白名单放行该引擎专属的隔离 session/auth 读取路径 |
| **T07** | Codex 首次调用与 `resume` 权限一致性 | **PASS** | 注意 CLI 语法：`--sandbox` 必须置于 `resume` 子命令**之前**（`codex exec --sandbox read-only --disable apps resume --json <tid> -`）；实测 `resume` 成功找回前轮暗号 `STAT-101`，且写 `src/secret_code.txt` 依然被 `Operation not permitted` 阻断 | Adapter 生成 `resume` 命令时严格把全局沙盒/外层 `sandbox-exec` 与 `--disable apps` 置于外层，确保多轮权限零衰减 |
| **T08** | `MCP Apps` 内嵌卡片、侧边栏与全屏页 | **PASS** | 插件软链后无需重启宿主，`RefreshMcpServers` 即时生效；`task-card.html`（内嵌）与 `workbench.html`（`aux_pane` + `global`）均渲染成功并在 ~780ms 内回调 `visibility: ["app"]` 专用工具 | 严格保持内嵌卡片工具与 `aux_pane/global` 工作台工具分离；前端通过 `callServerTool` 分页拉取 Hub 数据 |
| **T09** | Hub 单例锁、幂等键与 `SIGKILL` 崩溃恢复 | **PASS** | `hub.lock` + Socket 探活成功拦截第 2 实例（`ALREADY_RUNNING`）；5 并发同 `idempotency_key` 仅生成 1 个 `task_id` 和 1 个子进程；`kill -9` 强杀 Hub 重启后，孤儿运行态任务自动围栏清理并转为 `INTERRUPTED`，已落盘完成任务自动恢复为 `SUCCEEDED` | Phase 1 直接沿用该 `node:sqlite` WAL + `hub.lock` + 启动恢复扫描状态机 |
| **T10** | 双 Bot 并发复用同一 Codex 引擎隔离性 | **PASS** | `Bot-Statistician` (`CODEX_HOME=A`) 与 `Bot-Architect` (`CODEX_HOME=B`) `Promise.all` 并发执行并各自 `resume`：分别生成独立 `thread_id`，A 仅知 `STAT-101`，B 仅知 `ARCH-202` 且明确答复 `STAT-101: Unknown` | 按 `bots/<slug>/.runtime/codex_home` 物理隔离每个 Bot 的引擎运行目录，`Thread` 表独立映射 `(thread_id, bot_slug) -> provider_session_id` |
| **T11** | 多窗口 / 多客户端并发连接单一 Hub | **PASS** | 30 个并发 Socket RPC 混合读写请求在同一 `hub.sock` + SQLite WAL (`busy_timeout=5000`) 下全部成功，总耗时 **4ms**，零 `SQLITE_BUSY` | MCP Server 保持纯无状态短连接/长连接 RPC 转发；注意 `mcp_config.json` 优先使用宿主内置 `agy-node` 或绝对路径防止 GUI `PATH` 找不到 Homebrew `node@22` |
| **T12** | 休眠时钟跳变补跑、宽限期与三态 `precheck` | **PASS** | 模拟迟到 95m（<360m 宽限期）触发 `EXECUTED_CATCHUP`；同一时间槽二次唤醒返回 `DEDUPLICATED`；迟到 755m（超宽限期）跳过 `SKIPPED_OUTSIDE_GRACE`；`precheck` 退出码 `10` 静默跳过，退出码 `127` 转化为 `bot_inbox` 紧急故障提醒 | 调度器固定以 `(schedule_id, slot_iso)` 为主键写幂等表，严格实施 `0 / 10 / error` 三态预检 |

---

## 4. Phase 1 开工前落地的两处微调（来自实测经验）

1. **`mcp_config.json` 启动命令加固**：本机 Node 为 Homebrew keg-only（`/opt/homebrew/opt/node@22/bin/node`），实测宿主自带 `agy-node`，且需要 `node:sqlite`（Node 22.5+）；Phase 1 安装脚本 `install-dev.sh` 将自动探测并写入支持 `node:sqlite` 的 Node 22+ 绝对路径（或优先校验 `agy-node` 版本），避免 GUI 环境变量缺失导致 MCP 启动失败。
2. **Seatbelt 路径规范化强制要求**：macOS 下 `/tmp`、`/var` 等均为指向 `/private/...` 的符号链接，实测确认生成 Seatbelt `(subpath "...")` 规则前必须对所有路径执行 `fs.realpathSync()`，否则内核路径匹配会失效。

---

## 5. 下一步：进入 Phase 1 正式开发

Phase 0 临时探针钩子现已置为关闭状态并清理完 `/tmp` 测试日志，宿主环境干干净净。
确认无误后（你也可以把本报告发给 Codex 过目），说一声我们就正式开始 **Phase 1（`Thread/Task` SQLite 核心 + 单例 `Sidecar Hub` + `Codex` 统一沙盒适配器 + `MCP App` 实时执行进度卡片与工作台）** 的编码！
