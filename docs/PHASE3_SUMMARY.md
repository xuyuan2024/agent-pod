# Agent Pod · Phase 3.1.1 持久 Bot Group 团队协作与持续群聊实现说明

本文档严格对照当前源码（`SCHEMA_VERSION = 12`）与已运行通过的 5 文件 13 项自动化测试，区分已实现机制与已验证边界。

---

## 1. 核心数据模型与持久化（`SCHEMA_VERSION = 12`）

| 模块 | 存储与实现位置 | 核心机制与已验证边界 |
| :--- | :--- | :--- |
| **SQLite Schema v12 与物理迁移** | `src/core/db.mjs` | 新增 `groups`、`group_members`（按不可变 `bot_id` 关联，成员 Bot 改名后群成员关系自动保持）、`group_memory_revisions`、`committed_group_fs_txns`、`group_orchestration_state` 与 `thread_member_cursors`（含 `provider_session_id` 列，按 `(thread_id, member_key)` 绑定实际 `provider_session_id` + `session_generation` 记录真实已投递消息高水位）；为 `threads`/`tasks` 增加 `group_id`，为 `task_runs` 增加 `delivered_msg_rowid`，为 `thread_messages` 增加 `reply_to_message_id` 与 `mentions_json`；保留启动前 `readOnly: true` 零写入未来版本预检（实测 `v1/v3/v4/v5/v6/v9 -> v12` 物理迁移；`v9 -> v12` 迁移后实测 `group_create`、`group_add_member`、`group_update`、`group_memory_append`、`pod_send`、`group_remove_member` 及二次打开 `group_get` 全部通过） |
| **原子发布/退休 Group FS 事务与防误删回滚** | `src/core/groups.mjs`, `src/core/memory.mjs` (`groups/<slug>/{group.json, RULES.md, MEMORY.md}`, `.runtime/group_fs_txn/`) | `writeFileAtomicSecure` 同步父目录 `fsyncDirSafe`；Group 事务先在隐藏 `.staging_<tx>` 目录完整写完并 `fsyncDirSafe` 后原子 `renameSync` 发布为正式 `<tx>`，清理前先原子移至 `.retired_<tx>` 再删除（重启自动清理未发布 `.staging_*` 与已退休 `.retired_*`）；已提交恢复核验提交凭证身份、DB `revision` 与 `slug`，对过期已提交日志安全丢弃绝不覆写新版；未提交 `group_create` 回滚先校验 slug 归属，并逐文件以 `O_NOFOLLOW` + `fstatSync` 核对普通文件类型：目标文件必须与 journal `next_sha256` 逐字节一致，临时文件必须匹配严格命名 `^(RULES\.md\|MEMORY\.md\|group\.json)\.tmp\.\d+\.[0-9a-f]{8}$` 且内容为对应 `next_content` 前缀，任何无法证明归属的外来/异内容/非常规文件均 fail-closed 抛 `GROUP_FS_ROLLBACK_FOREIGN_FILE` 并保留现场目录；`memory_append`/`memory_forget`/`memory_undo` 在同一事务同步更新 `group.json` 的 `revision` 与 `updated_at` |
| **可见性、严格字节预算与三层记忆保护** | `src/core/groups.mjs`, `src/core/memory.mjs`, `src/core/hub.mjs` | `owner_only` Group 严格隔离跨会话读写；`personal_global` Group 跨会话只读（`can_write: false`，写入拒为 `GROUP_WRITE_DENIED`），且非 owner 执行 Group 时仍对每个成员 Bot 独立执行 `assertBotReadAccess` / `isBotOwnerOrAdmin` 门控（含 `owner_only` 成员时 fail-closed 拒执行；`personal_global` 成员仅注入 `public_summary` 与群共享 `RULES.md`/`MEMORY.md`，绝不泄露 owner 私有 `SOUL.md`/`MEMORY.md`/`USER.md`）；`capUtf8Bytes` 与 `capPreambleUtf8` 扣减截断提示字节数，`combineBotAndGroupPreamble` 预留 `2` 字节 `\n\n` 分隔符，严格满足 `(32 KiB - 2B) Bot + 2B + 16 KiB Group <= 48 KiB` 上限（防止长 Bot preamble 挤掉群规/群记忆）；群共享 `MEMORY.md` 复用围栏感知 `## User Notes` 保护、`MEMORY.conflict-*.md`、可信来源摘要门控及逐字节 `memory_undo` |
| **结构化协作与终态完成门控（`independent` / `lead` / `debate`）** | `src/core/hub.mjs` (`#submitGroupStructuredTask`, `#advanceGroupOrchestrationInTx`, `#recomputeParentTaskStatusInTx`, `#performTaskCancellation`, `recoverInFlightTasks`) | 全部外部执行保持 `write_policy="readonly"`；Round 1 强制洁净独立会话（`is_ephemeral = 1`，不污染也不复用共享 `provider_sessions`）；仅 `response_policy="default"` 成员自动参与结构化默认面板（`mention` / `passive` 成员需显式点名或指定）；`#recomputeParentTaskStatusInTx` 按模式强制校验必要阶段完成（`lead` 须完成 Round 2 组长综合、`debate` 须完成计划轮数、`conversation` 须正常策略收束），缺失必要阶段绝不返回 `SUCCEEDED`；`bot_inbox` 优先展示最高轮次代表性结果（如 Lead Round 2 综合）；取消操作先于异步 `fenceWorkerProcesses()` 持久化取消意图并多遍复查活动 Run；重启恢复先冻结未完成多轮编排为 `interrupted` 再恢复残留 Run（实测携带有效 HMAC 签名 receipt 的残留 Round 1 Debate Run 恢复为 `SUCCEEDED` 后，父任务因 Round 2 未启动仍准确收束为 `INTERRUPTED`） |
| **持续群聊、会话绑定游标与 `@mention` 熔断（`pod_send`）** | `src/core/hub.mjs` (`sendGroupMessage`, `#buildIncrementalThreadDigest`), `src/core/memory.mjs` (`extractMentions`) | 同一 Group 支持多条独立 `Thread`；`pod_thread(create, bot_id=...)` 统一按 `bot_id`/`bot_slug` 绑定 `owner_type='bot'`，Bot 单聊 `pod_send` 校验并持久化 `reply_to_message_id`；`extractMentions` 支持 CommonMark 围栏代码块、空行段落边界、多反引号、跨行行内代码及反斜杠转义（代码外 `\``/`\\` 与代码内字面 `\`）；支持四级路由（`mention` / `lead` / `broadcast` / `passive`）、成员三级策略（`default` / `mention` / `passive`）与 `@all` + 显式 `@mention` 叠加组合（`explicit_all_and_mention`）；移除组长时若 `routing_policy='lead'` 自动回退 `'mention'`；`RECORDED_NO_DISPATCH` 终态统一，且 `pod_send` 幂等哈希严格仅绑定调用方原始输入并在动态路由/Provider 检查前执行查重；`thread_member_cursors` 绑定真实 `provider_session_id` + `session_generation`（无有效 `resumeSessionId` 或因 `RULES.md` 更新/成员移除再加入而重开会话时从 `0` 重建完整历史，失效在途 Run 绝不污染游标）；未读消息超出 25 条或 16 KiB 时注入 `[OMITTED EARLIER UNREAD MESSAGES SUMMARY: ...]` 紧凑索引（含消息 ID/预览及最早未读 ID），并在会话 resume 时刷新群共享 `RULES.md`/`MEMORY.md`；Bot 间 `@mention` 自动接力受 `max_auto_turns`（默认 3，上限 6）与 `MAX_GROUP_TOTAL_RUNS=16` 熔断；`system_delivery` 窗口期同时拦截 `pod_send` 与 Group `pod_submit` |

---

## 2. 已验证测试覆盖与已知边界说明

- **已验证测试证据 (`docs/evidence/phase3_1_1_test_run.txt`)**：5 个测试文件、13 项顶层测试全部通过（`13/13 PASS`，Exit code `0`，耗时 `49.83s`）：
  - `T06/T07/T10`（真实 Codex Seatbelt Turn 1 + Resume 读写/IPC/外网隔离）
  - `T02/T03`（真实 `agentapi` IDLE/RUNNING/ARCHIVED 投递验证）
  - `T09-1..3` / `T11` / `T12`（含物理 `v1/v3/v4/v5/v6/v9 -> v12` 迁移；`v9 -> v12` 迁移后覆盖 `group_create`/`group_add_member`/`group_update`/`group_memory_append`/`pod_send`/`group_remove_member` 与二次打开 `group_get`）
  - `P2-1..P2-4`（Phase 2 持久 Bot、三层记忆、跨 Bot 隐私咨询与工作台异步切换）
  - `P3-1..P3-4`（Group CRUD/改名/记忆同步/可见性/FS 原子发布退休/过期保护与无 `group.json` 同名异内容外来文件 fail-closed 防误删、`independent`/`lead`/`debate` 与取消竞态/携带真实 HMAC receipt 的重启恢复/必要阶段门控、`pod_send` 四级路由/`@all @on_call` 混合点名/活跃请求配置变更幂等/48 KiB 严格预算与 resume 刷群记忆/CommonMark 跨段落与转义反引号/T1-T4 并发游标/在途失效不污染游标/规则更新与成员重加全历史重建/未读预算溢出紧凑摘要索引/自动接力熔断/Bot 单聊回复/双 `system_delivery` 拦截、以及 `node:vm` 真实工作台 Group DOM 渲染）
- **已知边界**：
  - `threads.group_id`、`tasks.group_id` 与 `thread_messages.reply_to_message_id` 当前由应用层事务校验维护，未对历史迁移列追加 SQLite 表级外键约束；
  - 全部外部 Agent 执行在 Phase 3 仍严格锁定 `write_policy="readonly"`，自主定时调度与受控写权限留待 Phase 4。
