# Agent Pod · Phase 1.1 安全与一致性收口复审报告

| 审查项目 | 结果 |
|---|---|
| Git Commit | `5d2742f17c20c64b9145fecbcae6659dd797c8b4` |
| 工作区状态 | Git clean |
| 审查基准 | `docs/CODEX_PHASE1_AUDIT.md` |
| Node.js | v22.23.4 |
| 源码语法检查 | 全部通过，包括两个 UI 内嵌脚本 |
| Phase 1.1 整改质量 | 🟡 取得实质性进展 |
| **Phase 2 正式准入** | **🔴 NO-GO** |

**核心结论：原 `surface` 提权路径已经消除，但授权体系仍存在一条明确的 P0 绕过路径。同时发现多成员会话互斥、结果可信性及旧数据库迁移方面的 P1 缺陷。**

本次直接核查了指定源码、三套测试、两份 JSON 证据及整改总结，并对照上一版 Git 源码检查数据库迁移兼容性。

遵照只读要求，未执行会创建数据库、启动外部 Codex、修改证据或发送真实宿主消息的完整 `npm test`。以下结论区分源码事实与已有实测记录。

---

# 一、逐项闭合判定

## 1.1 P0 与 P1

| 编号 | 审查事项 | 判定 | 独立复核意见 |
|---|---|---|---|
| P0-01 | Hub 身份认证与逐资源授权 | 🔴 未闭合 | 角色 Token、Hook 票据有效，但普通 MCP 查询可获得其他任务的 UI 取消凭据，读取操作也缺少会话隔离 |
| P1-01 | 外部执行最小权限 | 🟡 部分闭合 | cwd 拦截、参数探活、环境白名单、同 UID 风险披露成立，敏感文件读取隔离仍未建立 |
| P1-02 | Supervisor 启动失败收敛 | 🟡 部分闭合 | 常规构造异常及启动错误已处理，数据库更新和失败提交仍存在悬挂窗口 |
| P1-03 | Provider Session 互斥 | 🔴 未闭合 | 单成员首轮互斥成立，多成员有状态任务仍存在绑定延迟与提前释放竞态 |
| P1-04 | 完整事件流与签名回执 | 🟡 部分闭合 | 完整 SHA-256、HMAC 和双路径重算成立，但结果缺失仍可判成功，解析与验签存在时间差 |
| P1-05 | 孤儿进程与身份核验 | 🟡 部分闭合 | `--attempt-id` 和 `lstart` 已引入，身份信息缺失时仍可能放行进程组清理 |
| P1-06 | 终态事务与业务幂等 | 🟢 主路径闭合 | 新任务的一次性终态、重复取消、成功消息过滤成立，旧库迁移另有 P1 缺陷 |
| P1-07 | 并发、增量读取及字节预算 | 🟡 部分闭合 | 并发配额与增量游标成立，事件文件和最终序列化响应仍缺少硬上限 |

## 1.2 P2

| 编号 | 审查事项 | 判定 | 源码依据 |
|---|---|---|---|
| P2-01 | Socket 跨分块 UTF-8 解码 | 🟢 闭合 | `client.mjs:72-100`、`hub.mjs:1805-1811` 使用 `StringDecoder` |
| P2-02 | Followup 继承原工作目录 | 🟢 闭合 | `hub.mjs:1100-1133` 从父任务数据库记录恢复 cwd |
| P2-03 | MCP App 消息来源校验 | 🟡 部分闭合 | 两个 UI 均检查 `ev.source`，但仍使用 `'*'`，未验证 `ev.origin` |
| P2-04 | Workbench 分页异常与截断提示 | 🟢 原问题闭合 | `workbench.mjs:85-108` 检查分页结果、游标前进并提示展示上限 |
| P2-05 | 幂等摘要与过期票据回收 | 🟢 闭合 | `hub.mjs:1183-1197`、`840-842` 纳入执行参数并清理历史票据 |

---

# 二、仍然阻断 Phase 2 的核心缺陷

- **🔴 P0-01**：普通 MCP 权限仍可通过读取查询获得 `ui_cancel_token` 并调用 `cancel_task_ui`；读取操作（Task、Run、Thread、Inbox）缺少会话归属隔离；无归属历史资源默认放行；仍保留 `AGENT_POD_REQUIRE_TICKET=0` 开关。
- **🟡 P1-01**：同 UID 下外部 Worker 对 Hub 凭据、签名密钥及未来私人记忆的读取隔离与网络/本地 IPC 边界缺少实测与隔离保护。
- **🟡 P1-02**：`#launchSupervisorForRun` 中 `UPDATE task_runs SET status = 'RUNNING'` 位于 `try/catch` 和事件监听之前；`#failRunOnStartupError` 回滚后吞掉异常。
- **🔴 P1-03**：多成员有状态任务中，先完成的成员提前释放 `(thread_id, bot_slug)` 互斥，而 `provider_sessions` 绑定延迟到父任务全部成员终态时才写入，存在会话分叉窗口。
- **🟡 P1-04**：空输出或缺少 `turn.completed` / 有效回答 / 预期 resume Session UUID 仍可判为 `SUCCEEDED`；事件解析与摘要计算分两次打开文件读取；`COALESCE` 可能保留未验证的增量预览值。
- **🟡 P1-05**：`lstart` 缺失时进程检查未能严格 Fail-Closed；Supervisor 创建 Worker 与写入 `meta.json` 之间存在启动窗口。
- **🟡 P1-07**：`supervisor.mjs` 事件文件累计大小无硬上限；终态整文件 `readFileSync` 可能占用高内存；`server.mjs` 未对最终序列化 JSON-RPC 响应（含错误响应）施加统一硬上限。
- **🔴 P1-08（新发现）**：旧库迁移 `ALTER TABLE thread_messages ADD COLUMN is_trusted_result INTEGER NOT NULL DEFAULT 1` 未按关联 `task_runs.status` 回填历史消息可信性，且旧版 `tasks.origin` 的 `CHECK` 约束不含 `'local_admin'`。

---

# 三、建议的最小剩余整改范围（Phase 1.2）

1. **P0**：隔离/移除无独立宿主鉴权的 App 取消写路径，统一资源读写归属授权，历史空归属资源默认对普通会话拒绝，移除 `AGENT_POD_REQUIRE_TICKET=0` 后门。
2. **P1**：建立外部 Worker 与 Hub 凭据、私人记忆之间的真实读取边界，并补充网络与本地 IPC 实测证据。
3. **P1**：关闭多成员 Run 提前释放与 Session 延迟绑定的竞态（在成员终态事务内立即绑定或保持锁至绑定完成）。
4. **P1**：基于同一次读取的内存/流数据统一完成事件摘要校验、解析与业务成功语义判定（要求 `turn.completed`、非空回答、有状态 Session UUID 一致，绝不回退使用未验签增量缓存）。
5. **P1**：修复旧库迁移（重建 `tasks` CHECK 约束，按 `task_runs.status = 'SUCCEEDED'` 回填 `thread_messages.is_trusted_result`，校验通过后再更新 `schema_version`）并加入自动化迁移测试。
6. **P1**：补齐进程身份 Fail-Closed、`events.jsonl` 与 JSON-RPC 响应硬字节上限及故障注入测试。
