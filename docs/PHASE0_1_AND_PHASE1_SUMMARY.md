# Agent Pod · Phase 0.1 / Phase 1.1 整改验收与核心实现说明

针对 [CODEX_PHASE0_AUDIT.md](CODEX_PHASE0_AUDIT.md) 与 [CODEX_PHASE1_AUDIT.md](CODEX_PHASE1_AUDIT.md)（1 项 P0、7 项 P1、5 项 P2 及测试断言缺口）指出的全部问题，已完成 **Phase 1.1 安全与一致性收口**。

---

## 1. 五项准入硬约束与 Phase 1.1 闭合对照表

| 约束编号 | Codex Phase 1 审计指出的剩余缺口 | Phase 1.1 源码落地与验证证据 | 当前状态 |
| :--- | :--- | :--- | :---: |
| **① 最小权限外部执行与诚实边界声明** | `getCapabilities()` 未做真实 CLI 参数探活；`cwd` 缺少敏感目录边界拦截；环境白名单保留了代理变量；原始事件未直接断言真实写入被拒与 MCP 计数 | 1) `CodexAdapter` (`src/core/adapters/codex.mjs`) 每次缓存探活校验 `--version` 与 `codex exec --help` 五项必需只读隔离参数，失败则 `available: false`；<br>2) `validateSafeWorkspaceCwd` (`src/core/config.mjs`) 拒绝 `/`、`~`、`~/PersonalBots`、`~/.ssh`、`~/.codex`、`~/.gemini/config` 等受保护目录；<br>3) `base.mjs` 移除代理透传并严格限制 `extraEnv`；<br>4) `tests/codex_adapter_e2e.test.mjs` 直接解析磁盘 `events.jsonl` 中的 `command_execution` 原始事件，断言真实写入命令执行并返回非零退出码/OS 拒绝、敏感环境变量 `grep` 输出为 `0`、`mcp_tool_call` 事件数为 `0`、`resume` 前后 Session UUID 完全相等；<br>5) **诚实边界披露**：在 `known_limitations` 中明确声明 macOS 同 UID 下 `codex --sandbox read-only` 可拦截文件系统写操作并禁用 MCP/plugins/hooks，但不能阻止同用户可读本地文件的 shell 读取 | **CLOSED (边界如实披露)** |
| **② 三权分立凭据与逐请求/逐资源授权 (P0-01)** | 单一 `hub.token` + 信任客户端声明的 `meta.surface`；`hook_tickets` 未校验 `expected_action` / `target_resource_id` / `args_sha256`；未覆盖 `pod_thread(create)`；缺失 `toolCall.id` 时用 `Date.now()` 兜底；取消与追问缺少跨会话归属校验 | 1) 拆分为三把独立 `0600` 角色密钥：`hub.admin.token` (`local_admin`)、`hub.hook.token` (`pre_tool_hook`，**仅允许调用 `mint_ticket`**)、`hub.mcp.token` (`mcp_server`)，彻底废除对客户端 `meta.surface` 的信任；<br>2) `pre_tool_use.mjs` 强制要求宿主真实 `conversationId` 与 `toolCall.id`（移除 `Date.now()` 兜底），全覆盖 `pod_submit`、`pod_task(followup\|cancel)`、`pod_thread(create)` 并绑定规范化 `args_sha256`；<br>3) Hub 消费票据时逐一校验单次未消费、未过期、`expected_action`、`target_resource_id`、`args_sha256`，并对 `Thread`、`followup`、`cancel` 执行 `owner_conversation_id / caller_conversation_id` 跨会话归属拦截 (`RESOURCE_OWNERSHIP_DENIED`)；<br>4) MCP App UI 取消按钮采用独立 `ui_cap.key` 签发的每任务 HMAC 令牌 `ui_cancel_token`（`server.mjs` 在返回给模型的 `content` 文本中剥离该字段，仅保留于 App `structuredContent`） | **PASS** |
| **③ 排他锁、进程身份核验与完整流 SHA-256 恢复 (P1-02..P1-06)** | Supervisor 启动异常可能悬挂 `RUNNING`；首轮 `(thread_id, bot_slug)` 与重复成员存在并发竞态；回执未覆盖完整 `events.jsonl` SHA-256；`ps` 匹配过宽；重复 `cancel` 虚增 `turn_count` 且失败输出写入 `thread_messages` | 1) `ExclusiveHubLock` 保持 SQLite `BEGIN EXCLUSIVE` 内核 `fcntl` 锁；<br>2) `#launchSupervisorForRun` 全链路包裹同步异常与 `sup.on('error')`，任何启动失败确定性收敛为 `FAILED` 并释放锁；<br>3) 提交事务 `BEGIN IMMEDIATE` 内拒绝重复 `members`、校验全局并发上限 (`8`)，并按 `(thread_id, bot_slug)` 原子预占活跃轮次，配合 `idx_provider_sessions_one_active` 部分唯一索引消除首轮会话分叉；<br>4) `supervisor.mjs` 传入 `--attempt-id=<id>`、先注册信号再 `spawn`、记录 `lstart` 并对完整 `events.jsonl` 计算流式 SHA-256 纳入 HMAC 回执，Hub 正常完成与恢复时均重算核对磁盘完整文件摘要，篡改即判 `INTERRUPTED`；<br>5) Run 终态更新与父任务终态采用**单一 SQLite 事务 + `WHERE status NOT IN (...)` 一次性条件提交**：重复 `cancel` 绝不虚增 `turn_count`，且仅 `SUCCEEDED` 结果写入 `thread_messages (is_trusted_result=1)` | **PASS** |
| **④ 事务化 Outbox + Authoritative Bot Inbox** | Run 更新与父任务终态分属两事务；`bot_inbox` 未写入且 Workbench 未展示 | Run 终态、父任务终态、`provider_sessions`、`thread_messages`、`delivery_outbox (channel='inbox_only')` 与 `bot_inbox` 纳入**同一原子事务**提交；`workbench.mjs` 第三标签页已接入权威 `Bot Inbox` 展示，且继续默认关闭自动 `agentapi send-message` 唤醒 | **PASS** |
| **⑤ 可复现硬断言测试套件** | 伪造输出在 `sleep` 后才打印；缺少真实双成员 `PARTIAL` 测试；`hook_and_t03_host.test.mjs` 存在回显假阳性与硬编码路径 | 1) `mock.mjs` 在 `sleep` 前刷盘 `__COMPLETED_OK__ SUCCEEDED`，测试先断言磁盘 `events.jsonl` 已存在该伪造文本再 `SIGKILL` Hub；<br>2) 新增 `@mock` + `@mock_fail` 双成员真实 `PARTIAL` 断言；<br>3) `hook_and_t03_host.test.mjs` 改为非回显算术求值（如 `17 * 29 -> ANS_IDLE_493`，提示词绝不含答案数字）并按 `transcript.jsonl` 非用户步骤行校验，移除硬编码用户目录（无活跃宿主 LS 环境时显式标记 `SKIP`） | **PASS** |

---

## 2. P1-07 & P2-01..P2-05 工程加固清单

- **P1-07（资源与字节预算）**：限制单任务最多 `6` 成员、全局最多 `8` 活跃 Run；`#readEventsIncremental` 使用文件字节游标增量读取活跃 `events.jsonl`；`getTaskSnapshot`、`getThreadDetail` 与 `src/mcp/server.mjs` 均按实际 UTF-8 字节预算截断（严格低于 MCP Apps `1 MiB` 持久化上限）。
- **P2-01（跨分块 UTF-8 解码）**：`hub.mjs`、`client.mjs` 与增量事件读取统一使用 `node:string_decoder` (`StringDecoder('utf8')`)。
- **P2-02（`followup` 工作区继承）**：Hub 原生提供 `followup_task` RPC，直接从可信 SQLite 父任务记录继承 `cwd`、`thread_id` 与 `members`。
- **P2-03 & P2-04（MCP Apps 安全与分页守卫）**：`task_card.mjs` 与 `workbench.mjs` 均校验 `ev.source === window.parent`，修复错误响应下 `next_offset` 循环并增加 `256,000` 字符上限提示。
- **P2-05（幂等摘要完整性与过期票据回收）**：`request_hash` 纳入 `ephemeral` 与 `timeout_ms`；`mintHookTicket` 自动清理超期历史票据。
