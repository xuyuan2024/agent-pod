# Agent Pod · Phase 0.1 整改验收与 Phase 1 核心实现说明

针对 [CODEX_PHASE0_AUDIT.md](CODEX_PHASE0_AUDIT.md) 指出的全部高优先级阻断项，已完成源码级重构与可复现自动化断言测试（运行 `npm test` 即可完整复现，任何断言失败均返回非零退出码）。

## 1. 五项准入硬约束闭合对照表

| 约束编号 | 原审计指出的缺陷 | Phase 0.1 / Phase 1 实际落地与验证证据 | 当前定级 |
| :--- | :--- | :--- | :---: |
| **① 最小权限外部执行** | 外层 `(allow default)` + `--dangerously-bypass-approvals-and-sandbox` 移除原生防护且透传 `process.env` | 彻底移除 `bypass` 与粗糙外层 `(allow default)` 沙盒；采用原生 `~/.codex` + `--sandbox read-only --ignore-user-config --disable apps --disable plugins --disable hooks --disable memories` + 严格环境变量白名单（`src/core/adapters/base.mjs`）。实测证据见 [t06_t07_t10_codex_native.json](evidence/t06_t07_t10_codex_native.json)（敏感环境变量计数 `0`、非临时目录写与新建文件均被拒、可见 MCP 为 `NO_MCP_TOOLS`、`resume` 后写拦截保持一致） | **PASS** |
| **② 可信身份与逐请求授权** | `hub.sock` 无鉴权；Hook 与 MCP 无逐请求绑定；`simulate_system_delivery_deny` 为模型可控模拟参数 | 1) `hub.sock` (`0600`) 强制校验 `hub.token` (`0600`) 常量时间比对；<br>2) `src/hooks/pre_tool_use.mjs` 兼容 Lazy (`call_mcp_tool`) 与 Eager 直接调用，向 Hub 申请绑定真实 `conversationId` 的 60s 一次性 `hook_tickets` 并通过 `overwrite` 注入 `_pod_ticket`；<br>3) Hub 默认开启 `requireHookTicket = true`（缺失、过期、重放或命中 `system_delivery` / `app_ui` 均在 Hub 层 **Fail-Closed 默认拒绝**）。详见 `tests/hub_lock_and_recovery.test.mjs` | **PASS** |
| **③ 内核排他锁与可信崩溃恢复** | `existsSync -> writeFileSync` 冷启动竞态；基于模型文本 `__COMPLETED_OK__` 误判成功且漏杀孤儿进程 | 1) `ExclusiveHubLock` 基于 SQLite `locking_mode = EXCLUSIVE` + 未提交 `BEGIN EXCLUSIVE` 持有进程生命周期 OS 级 `fcntl` 排他写锁（8 进程同时冷启动仅 1 胜出，`SIGKILL` 后内核即时释放接管）；<br>2) 独立 `supervisor.mjs` 为 CLI 建立专属进程组 `PGID`，退出后写入 HMAC-SHA256 签名凭证；<br>3) Hub 启动扫描 `QUEUED/SPAWNING/RUNNING/RECOVERING`，若启动时子进程仍存活则先围栏强杀整个 `PGID` 并一律定为 `INTERRUPTED`，绝不信任模型输出文本或篡改过签名的凭证 | **PASS** |
| **④ 先持久化，默认关闭自动唤醒** | T03 误用被拒的 `--as-user`；自动 `send-message` 存在繁忙竞态与不可信内容注入风险 | 1) 任务终态与 `delivery_outbox` 同事务落盘，Phase 1 **默认关闭自动 `send-message` 会话唤醒**（全部走 `inbox_only` + MCP Apps 闭环）；<br>2) 补齐真实普通 `send-message` 实测（见 [t02_t03_host_delivery.json](evidence/t02_t03_host_delivery.json)）：发现归档会话（`archived: true`）仍会被后台唤醒推理，确立后续阶段投递前必查 `archived === false` | **PASS** |
| **⑤ 可复现仓库与诚实边界标记** | 脚本散落在会话 `scratch/`、无失败断言、探针仍向 `/tmp` 写日志 | 已彻底删除旧 `phase0/` 探针与 `/tmp` 日志逻辑；全部正式代码与 3 套 `node:test` 硬断言测试纳入 Git 仓库 | **PASS** |

## 2. 当前明确暂未启用 / 留待后续阶段的能力边界

为严格遵循最小可信范围，以下能力在 Phase 1 代码中**显式禁用（非假装已支持）**：
- `scoped_write` 与 `workspace_write` 外部写入模式（`CodexAdapter` 与 `AgentPodHub` 当前硬校验仅允许 `write_policy === "readonly"`）；
- 自动调用 `agentapi send-message` 唤醒宿主会话（当前 `delivery_outbox` 固定写入 `channel = "inbox_only"`）；
- 持久化多 Bot 人格目录（Phase 2）、`Bot Group` 多轮讨论与 `@mention` 持续群聊（Phase 3）、定时任务 `precheck` 与休眠补跑（Phase 4）、第三方引擎 `OMP / Qoder / CodeBuddy / OpenCode` 与 `EventKit` 日历（Phase 5）。
