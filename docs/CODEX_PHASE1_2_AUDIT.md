# Agent Pod Phase 1.2 独立安全复审报告

| 审查项目 | 结果 |
|---|---|
| Git Commit | `c7a985f0d5f572eef6190a9852d4d14cce2a2e3e` |
| 审查基准 | `docs/CODEX_PHASE1_1_AUDIT.md` |
| 工作区 | 已核实审查范围内文件与 HEAD 无差异 |
| 审查方式 | 只读源码审查、测试逻辑核验、归档证据交叉验证 |
| 整改质量 | 🟢 取得实质性进展 |
| **Phase 2 正式准入** | **🔴 NO-GO** |

**核心结论：上一轮发现的 UI 取消提权路径、多成员 Session 绑定竞态、终态验签 TOCTOU 和旧库外键子行丢失风险均已得到实质修复。但历史混合归属线程仍存在明确的数据越权路径，Worker 工作目录授权也尚未形成可信边界。**

这两项直接影响 Phase 2 私有记忆的安全基础，建议完成一次小范围 Phase 1.2.1 收口后再准入。

本次未修改文件，未运行 `npm test`、外部 Codex、网络探测或宿主消息测试。下文严格区分源码事实、已有实测证据和尚未验证的风险。

---

## 一、逐项闭合判定

| 编号 | 审查事项 | 状态 | 独立复核意见 |
|---|---|---|---|
| P0-01 | 授权与读写隔离 | 🟡 PARTIAL | 原 UI 取消提权路径已消除，但历史混合归属线程可泄露无归属任务内容 |
| P1-01 | 同 UID Worker 内核隔离 | 🟡 PARTIAL | Seatbelt 拒访有真实证据，但 workspace 授权范围仍由调用参数决定，resume 网络与 IPC 证据不足 |
| P1-02 | Supervisor 启动收敛 | 🟢 CLOSED | 启动异常统一捕获，监听器提前注册，数据库失败有重试机制 |
| P1-03 | 多成员即时 Session 绑定 | 🟢 CLOSED | 成员终态事务内立即绑定，提交后释放互斥锁 |
| P1-04 | 单次验签与严格成功语义 | 🟢 CLOSED | 同一缓冲区完成摘要及解析，成功条件完整，未回退使用增量缓存 |
| P1-05 | 进程核验与孤儿清理 | 🟡 PARTIAL | Worker leader 核验增强，但无 leader 分支及启动窗口仍缺少可靠身份保证 |
| P1-06 | 终态事务与业务幂等 | 🟢 CLOSED | 主路径保持闭合，未发现本轮回归 |
| P1-07 | 输出硬帽与 wire 字节预算 | 🟡 PARTIAL | 事件硬帽成立，JSON-RPC 降级响应存在未复测大小的边界缺口 |
| P1-08 | v1 历史库事务化升级 | 🟡 PARTIAL | 表重建、外键保留、可信结果重算闭合，归属回填仍有安全缺陷 |
| P2-03 | MCP Apps origin 锁定 | 🟡 PARTIAL | 普通 origin 已锁定，初始化前及 opaque origin 仍有例外 |
| P2-04 | 分页异常及恢复 | 🟢 CLOSED | 加载失败提示、重试入口及展示上限均已实现 |

其中 P0-01 和 P1-08 的主要剩余问题来自同一处历史归属回填逻辑。

---

## 二、P0-01 — 授权与读写隔离

### 2.1 已确认闭合的部分

对 `src/` 和 `bin/` 全量检索，以下三个旧标识均无残留：`ui_cancel_token`、`cancel_task_ui`、`AGENT_POD_REQUIRE_TICKET`。

**上一轮明确发现的 UI 取消提权路径已经 CLOSED。**

### 2.2 🔴 阻塞缺陷 A — 混合归属历史线程被错误授权

**严重度：P0** · **位置：`src/core/db.mjs:304-315`**

当前归属回填查询在判断归属唯一性之前排除了所有 `NULL` 归属任务，导致 `A + NULL` 混合归属线程被赋予 `conv-alpha` 所有权，从而使普通会话读取历史无归属任务消息并可能续接其原生 Session。

**最小修补方案**：
- 归属推断要求 `COUNT(*) = COUNT(NULLIF(TRIM(t.caller_conversation_id), '')) AND COUNT(DISTINCT t.caller_conversation_id) = 1`。
- 对已升级至 v3 的库增加纠正迁移；对混合归属 Thread 禁止普通 MCP 读取及原生 Session 续接；禁止管理员将无归属任务直接混入已有普通会话 Thread；扩展 T12 覆盖 `A + NULL`、`A + B`、全 `NULL`、单一 `A` 四种组合。

---

## 三、P1-01 — Seatbelt 同 UID 外部 Worker 隔离

### 3.3 🔴 阻塞缺陷 B — workspace 读取授权范围缺少可信来源

**严重度：P1，高优先级安全边界**

当前 `cwd` 仅经黑名单校验，未校验 `requestedRealCwd ⊆ trustedWorkspaceRoots`。

**最小修补方案**：
1. 由可信宿主 Hook（`workspacePaths` / `cwd`）及本地管理员授权列表提供 `trustedWorkspaceRoots`，禁止普通 MCP 参数扩大 workspace 读取范围。
2. 对 Home 独立敏感文件、`receipt.key`、模拟 Bot 私有记忆增加拒读探测，并在 resume 阶段重复 IPC 和 TCP 探测。
3. 启动探测中区分权限拒绝与超时/命令异常。

---

## 四、其他局部整改项（P1-05 / P1-07 / P2-03）

- **P1-05**：无 leader 进程组不可证明身份连续性时拒绝盲发信号；引入 Worker 启动屏障消除 `meta.json` 写前窗口；清理未确认时保留隔离状态并失效 Session 绑定。
- **P1-07**：对 JSON-RPC ID 校验长度、将 `\n` 纳入 900 KiB 预算、保留协议错误语义、对降级响应二次测量字节上限，并补充累计 8 MiB 溢出与 SQLite 故障注入测试。
- **P2-03 & P2-04**：MCP Apps 初始化前仅接受 `ui/initialize` 响应；分页非前进游标显式按错误展示。

---

## 五、最终准入意见

**🔴 NO-GO** — 完成上述 Phase 1.2.1 定向整改与回归验证后，再批准进入 Phase 2。
