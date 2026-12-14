# Agent Pod · Phase 0.1 / Phase 1.2 整改验收与安全边界说明

针对 [CODEX_PHASE0_AUDIT.md](CODEX_PHASE0_AUDIT.md)、[CODEX_PHASE1_AUDIT.md](CODEX_PHASE1_AUDIT.md) 与 [CODEX_PHASE1_1_AUDIT.md](CODEX_PHASE1_1_AUDIT.md) 提出的全部阻塞项与工程加固项，已完成 **Phase 1.2 完整收口**。

---

## 1. Phase 1.2 闭环对照表（针对 Codex Phase 1.1 复审 6 项发现）

| 审计编号 | Codex Phase 1.1 复审发现 | Phase 1.2 源码落地与硬断言验证 | 当前状态 |
| :--- | :--- | :--- | :---: |
| **P0-01** | `mcp_server` 凭普通读查询可获取 `ui_cancel_token` 进而取消任意任务；读查询缺少会话归属过滤；`NULL` 归属资源 fail-open；保留了 `AGENT_POD_REQUIRE_TICKET=0` 开关 | 1) **彻底删除** `cancel_task_ui`、`pod_app_cancel_task` 与 `ui_cancel_token`，以及 `AGENT_POD_REQUIRE_TICKET` 绕过开关（MCP App UI 严格只读观测，取消操作统一走 Hook 鉴权 `pod_task(action="cancel")` 或本机管理 CLI `bin/agent-pod.mjs cancel`）；<br>2) `pre_tool_use.mjs` 对除无状态 `pod_agents` 外的**全部读写工具**签发单次票据并同时注入 `_pod_ticket` 与 `_pod_tool_call_id`，Hub 逐一核验 `tool_call_id`、`expected_action`、`target_resource_id`、`args_sha256`；<br>3) 所有读/写资源访问执行 **fail-closed** 归属校验 (`#assertConversationOwnership`)：跨会话及无归属 (`NULL`) 资源一律拒绝 (`RESOURCE_OWNERSHIP_DENIED`)；`list_threads`、`list_tasks`、`workbench_overview` 按会话隔离过滤；<br>4) MCP App 轮询改为受 `conversationId` 与 `scopeTaskId` 严格绑定的短期只读 `ui_read_token`（`server.mjs` 在模型文本 `content` 中剥离该字段） | **CLOSED** |
| **P1-01** | macOS 同 UID 下 `codex --sandbox read-only` 仍允许外部 Worker 读取本地私有文件（未来会威胁 Phase 2 私有 Bot 记忆与 Hub 密钥） | `CodexAdapter` (`src/core/adapters/codex.mjs`) 升级为 Codex `0.177.4` 原生 **Seatbelt 分层文件系统权限策略**（`--ignore-rules -c 'approval_policy="never"' -c 'default_permissions="pod_ro"' -c 'permissions.pod_ro.filesystem={":minimal"="read", ..., "<realHome>"="deny", "<realDataRoot>"="deny", "<realWorkspaceCwd>"="read"}'`），每次探活通过 `codex sandbox -P pod_ro` 做 50ms 内核级自检。`tests/codex_adapter_e2e.test.mjs` 在真实 `codex exec` 与 `resume` 中实测并断言：**工作区可读 (`OK`)、工作区写入被拒 (`DENIED`)、同 UID Hub 私密密钥 `hub.admin.token` 读取被内核拦截 (`DENIED`)、Hub Unix Socket IPC 连接被拒 (`DENIED:EPERM`)、外网 TCP 被拒 (`DENIED:EPERM`)** | **CLOSED** |
| **P1-03** | 多成员有状态任务先结束的成员释放 `(thread_id, bot_slug)` 锁时 `provider_sessions` 尚未写入，并发下一轮可造成会话分叉 | `#commitRunTerminalAndParent` 在**单个成员 Run 结束的同一事务内**即刻提交其 `provider_sessions` 绑定与可信 `thread_messages`；`sup.on('close')` 保证 `#finalizeRunFromReceipt` 完全提交后才在 `finally` 释放 `(thread_id, bot_slug)` 锁。新增 `@mock` (30ms) + `@mock2` (900ms) 实测验证先完成成员立刻绑定并在慢成员运行中无缝复用同一 UUID | **CLOSED** |
| **P1-02 & P1-04** | `eventsPath` 存在二次读取窗口；`COALESCE` 可能残留未验签增量值；空回复/缺 `turn.completed`/错误 resume UUID 仍可能标 `SUCCEEDED`；`spawn` 后事件监听晚于 DB 写 | 1) `#verifyAndParseRunArtifacts` 单次有界读取 `eventsPath` 至 `Buffer` 后对同一内存块计算 SHA-256 并解析事件，消除 TOCTOU；<br>2) `SUCCEEDED` 严禁 `COALESCE` 回退未验签字段，强制要求 `sawTurnCompleted && !sawTurnFailed`、非空回复、有状态运行具备合法且与 `resumed_from_session_id` 一致的 UUID；<br>3) `sup.on('error'|'close')` 在 `spawn` 后、DB 更新前立即注册，DB 瞬时异常入 `pendingFailedRuns` 自动重试收敛；新增空回复、缺 `turn.completed`、错误 resume UUID、篡改 `events.jsonl` 与篡改 `receipt.json` HMAC 五项自动化测试 | **CLOSED** |
| **P1-08** | 历史 SQLite 库迁移直接 `DEFAULT 1` 信任旧消息且未重建 `tasks` 表 `CHECK` 约束以兼容 `local_admin` | `src/core/db.mjs` 升级至 `SCHEMA_VERSION = 3`，事务化迁移移除静默 `tryAlter` 吞错：按需在事务外关闭 `foreign_keys` 并在事务内安全重建 `tasks` 表（将历史 `app_ui` 映射为 `local_admin` 并保留子表外键行，提交前执行 `PRAGMA foreign_key_check`），按 `task_runs.status = 'SUCCEEDED'` 重算历史 `thread_messages.is_trusted_result`，仅对单一会话归属的历史 Thread/Inbox 做无歧义回填。新增完整 v1 历史库迁移测试 (`T12`) | **CLOSED** |
| **P1-05 & P1-07** | 进程核验缺 `lstart` 仍可能放行；缺少 `spawn` 前 `meta.json`；缺少 `events.jsonl` 磁盘上限与 wire 级 JSON-RPC 字节硬帽；MCP Apps 未在初始化后锁定 `ev.origin` | 1) `isVerifiedSupervisorProcess` 与 `isVerifiedWorkerPgid` 对缺失 `lstart` 严格 fail-closed，`supervisor.mjs` 在 `spawn` 前即原子写入 `phase: 'pre_spawn'` 的 `meta.json`；<br>2) `supervisor.mjs` 强制执行单行 `512 KiB`、单文件 `8 MiB` 硬上限（超限写 `events_overflow: true` 并收敛为 `FAILED`）；<br>3) `server.mjs` 在 `sendJsonRpc` 层施加全局 `900 KiB` 线级上限（覆盖错误帧）；<br>4) `task_card.mjs` 与 `workbench.mjs` 在 `ui/initialize` 后锁定 `trustedHostOrigin = ev.origin` 并在分页出错时渲染显式错误横幅与重试按钮 | **CLOSED** |

---

## 2. 自动化测试覆盖总览

- `tests/hub_lock_and_recovery.test.mjs`：
  - `T09-1`：8 进程冷启动内核 `fcntl` 锁竞争 + `SIGKILL` 秒级接管
  - `T09-2 & T04`：三角色密钥隔离、无条件读写票据与 `_pod_tool_call_id` 绑定、跨会话与 `NULL`-owner 读写拒绝、只读 `ui_read_token` 作用域隔离、`system_delivery` 重入拦截、敏感 `cwd` 拦截
  - `T09-3 & T11`：并发幂等与参数冲突、真实双成员 `PARTIAL`、首轮互斥、多成员早结束即时绑定 (`P1-03`)、严格 `SUCCEEDED` 判定与 `8 MiB` 溢出、物理伪造输出 `SIGKILL` 恢复、`events.jsonl` SHA-256 与 `receipt.json` HMAC 篡改拒绝
  - `T12`：v1 历史库事务化升级、子表外键保留、历史可信度重算与无归属资源 fail-closed 拦截
- `tests/codex_adapter_e2e.test.mjs`：真实 `codex-cli 0.177.4` Seatbelt 分层读/写/IPC/外网隔离、`events.jsonl` 原始事件核验、`resume` 精确 UUID 与权限保持
- `tests/hook_and_t03_host.test.mjs`：Antigravity 宿主 `IDLE` / `RUNNING` / `ARCHIVED` 非回显算术求值投递实测（验证默认关闭自动唤醒策略）
