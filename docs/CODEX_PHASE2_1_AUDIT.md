# Agent Pod Phase 2.1 增量审计报告（Commit `fce519e`）

**Phase 3 准入结论：🔴 NO-GO（需完成 Phase 2.1.1 修复 3 项 P1 + 4 项 P2 后复审）**

审计基线：`cd08b6e..fce519e`（`@codex` 任务 `tsk_219537a6-cbd` / `run_1a41976b-a3a`）。上一轮 15 项问题中 **9 项闭环、6 项部分闭环**；所有 3 项 P0 架构方向已获认可，但存在 **3 项阻断性 P1 一致性缺陷** 与 **4 项 P2 改进项**。

---

## 一、阻断性 P1 发现

1. **F-01（P1）：v5 → v6 历史 Session 身份回填不可靠**
   - `src/core/db.mjs` 直接按当前 `bots.slug` 反查历史 `provider_sessions.bot_id`，若历史发生过重命名与 slug 回收，可能将旧 Bot 在多成员线程的 Session 错误归属给后来新建的同名 Bot（甚至 `bot_B.created_at > session.created_at`）。
   - **修复**：优先按不可变 `task_runs(provider, provider_session_id -> bot_id)` 与单 Bot 线程（且 `bots.created_at <= ps.created_at`）回填；无法唯一确认归属的历史 Session 一律 fail-closed 标记为 `INVALIDATED` + `legacy_unverified:<binding_id>`。
2. **F-02（P1）：配置变更与运行中 Run 完成时的 Session 绑定缺少版本协调**
   - `updateBot` / `grantUserSections` 仅失效已存在的 `ACTIVE` Session，若某个 Run 在配置变更前已启动并在变更后才完成，旧配置 Run 仍可能写入新的 `ACTIVE` Session。
   - **修复**：新增 `bots.session_generation`（随 `provider` / `SOUL.md` / `granted_user_sections` / `allowed_user_sections` 变更递增）与 `task_runs.bot_session_generation`（提交时快照）；在 `#commitRunTerminalAndParent` 绑定 Session 时校验 `bot.session_generation === run.bot_session_generation && bot.status === 'ACTIVE'`，不匹配则直接记录为 `INVALIDATED`。
3. **F-03（P1）：SQLite 与文件系统缺少跨崩溃持久化恢复**
   - 文件写入/重命名在 `COMMIT` 之前，反向补偿仅依赖当前进程 `catch` 且部分错误被忽略。
   - **修复**：引入持久化写前暂存日志（`.runtime/fs_txn/<txId>.json` + 备份/目标文件 `fsync` 落盘），在 `recoverInFlightTasks()` 启动恢复中运行 `reconcilePendingFsTransactions()`（依据 `bots.revision` 确定性回滚未提交磁盘修改或前滚已提交磁盘状态），并将补偿失败显式记录为 `action_required` 告警与错误抛出。

---

## 二、P2 一致性与测试发现

4. **F-04（P2）：`MEMORY.md` 事实行解析未沿用围栏代码块状态** — 统一为单次围栏感知扫描，代码块内伪 `- [fact:...]` 原样保留不移位。
5. **F-05（P2）：`db.mjs` 在未来版本校验前先执行了 `PRAGMA journal_mode = WAL`** — 改为对已存在文件先以 `readOnly: true` 校验 `schema_version` 再打开读写与 WAL，保证真正零字节写入。
6. **F-06（P2）：`pod_bot_ask` 金丝雀测试缺少各出口正向断言、完整分页遍历与真实失败路径** — 补齐 `memory_append` 落盘断言、4 出口正向存在性断言、多页分页拼接断言及真实 `__EXIT_FAIL__` 失败路径断言。
7. **F-07（P2）：恢复被删减的回归断言并升级 `workbench.mjs` 为可执行异步上下文切换测试** — 恢复 `memory_forget`+`undo`、Append 冲突文件与 Inbox `action_required` 告警、`pinned_items` 完整流转、非所有者写入拒绝、并发 burst 即时 `RUNNING` 审计验证，并用 `node:vm` 实测 `workbench.mjs` 异步乱序结果丢弃与令牌清空。
