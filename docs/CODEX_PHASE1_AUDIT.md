# Agent Pod · Phase 0.1 整改与 Phase 1 源码级验收报告

**评审身份：独立 Principal Engineer / Architecture Reviewer**

| 评审项目 | 结果 |
|---|---|
| 审查仓库 | `/Users/yang/Projects/agent-pod` |
| Git Commit | `b79912a40c068d41293557361b62f915c34de922` |
| 审查基准 | `CODEX_PHASE0_AUDIT.md` 第十二节 |
| 工作区状态 | Git clean |
| Node.js | v22.23.4 |
| 源码语法检查 | 全部通过，包括两个 UI 内嵌脚本 |
| Phase 0.1 整改 | 🟡 取得实质性进展，部分未闭合 |
| Phase 1 架构方向 | 🟢 认可 |
| **Phase 1 正式验收** | 🔴 **NO-GO** |

**本轮发现 1 项 P0、7 项 P1、5 项 P2。**

本次逐文件检查了指定实现、三套测试、两份 JSON 证据，并额外检查了 Mock Adapter、配置、CLI、Sidecar 和 Hook 注册入口。

受只读审查要求限制，未运行会创建数据库、修改证据文件、启动外部 Codex 或发送真实宿主消息的完整 `npm test`。以下结论区分源码事实、已有实测记录与尚未验证的运行时行为。

---

# 一、五项准入硬约束复核

| 准入约束 | 整改报告 | 独立复核 | 核心判断 |
|---|---|---|---|
| ① 外部执行最小权限 | PASS | 🟡 部分通过 | bypass 已移除，但凭据、读取范围、网络、IPC 等边界未证明 |
| ② Hub 可信身份与逐请求授权 | PASS | 🔴 FAIL | 存在明确的授权绕过路径 |
| ③ 排他锁与可信崩溃恢复 | PASS | 🟡 部分通过 | 排他锁成立，恢复仍有进程和结果完整性缺陷 |
| ④ 先持久化、默认关闭自动唤醒 | PASS | 🟢 核心通过 | 事务化 outbox 与默认禁用成立，Inbox 消费尚未完成 |
| ⑤ Git 可复现自动化证据 | PASS | 🟡 部分通过 | 测试已入库，但存在实际未覆盖的断言和假阳性 |

**撤销 `PHASE0_1_AND_PHASE1_SUMMARY.md` 中五项全部 PASS 的判定。**

其中，上一轮最严重的外层 bypass、无鉴权 socket、非原子锁、文本判成功、默认自动唤醒问题，确实都已经进行了有效的工程整改。

## 1. 外层 bypass 沙盒风险

**结论：原缺陷已修复，整体隔离准入仍未完成。**

已确认：

- [codex.mjs:43-87](src/core/adapters/codex.mjs#L43-L87) 强制 `readonly`，新会话和 resume 共享原生只读参数。
- 已移除实际调用中的 `--dangerously-bypass-approvals-and-sandbox`。
- 已禁用 apps、plugins、hooks、memories，并忽略用户配置。
- [base.mjs:42-62](src/core/adapters/base.mjs#L42-L62) 使用环境变量白名单。
- resume 要求明确 UUID，禁止 `--last`。
- [t06_t07_t10_codex_native.json](docs/evidence/t06_t07_t10_codex_native.json) 记录了 Codex CLI 0.177.4 的文件终态与会话隔离结果。

仍有以下证据缺口：

| 安全边界 | 复核结果 |
|---|---|
| 首次执行修改现有文件 | 有文件终态断言 |
| 首次执行创建新文件 | 有文件终态断言 |
| resume 后创建文件 | 有文件终态断言 |
| 实际执行写操作及明确拒绝 | INCONCLUSIVE |
| 敏感环境变量数量为零 | 依赖模型回复 |
| MCP 工具不可见 | 依赖模型回复 |
| 非授权目录读取 | NOT TESTED |
| Hub token、签名密钥等凭据隔离 | NOT TESTED |
| 网络与本地 IPC 边界 | NOT TESTED |
| 子进程权限继承 | NOT TESTED |

尤其需要注意，`base.mjs` 仍保留真实 `HOME`，正式运行使用原生 `~/.codex`，Hub 的密钥又位于同一用户目录下的 `~/PersonalBots/.runtime`。

当前证据无法证明执行环境无法读取这些敏感材料。`0600` 文件权限本身也无法隔离同一 Unix 用户身份下的进程。

**我没有确认发生了凭据泄露，但现有证据不足以签署隔离安全性。**

## 2. hub.sock 鉴权与 Hook 并发关联

**结论：socket 基础鉴权和乱序关联已修复，完整授权体系未闭合。**

确认成立的部分：

- [crypto.mjs:4-26](src/core/crypto.mjs#L4-L26) 使用随机密钥及 `timingSafeEqual`。
- [hub.mjs:1179-1184](src/core/hub.mjs#L1179-L1184) 每个 RPC 请求均验证 token。
- [pre_tool_use.mjs:6-35](src/hooks/pre_tool_use.mjs#L6-L35) 同时识别 Lazy 与 Eager 调用形式。
- Hook 使用独立、一次性、60 秒过期 ticket。
- 两个相同 prompt 的不同会话可以乱序提交，避免依赖最近一次 Hook 或参数哈希。
- 已有缺票、错误 token、重放、系统投递窗口的测试。

但 Hub 信任客户端声明的 `surface`，签票权限也未与普通 RPC 权限隔离，且存在不经过 ticket 的写入操作。

这是本轮唯一 P0，详见下文。

## 3. hub.lock 冷启动竞态与伪造输出恢复

**结论：旧锁缺陷已关闭，旧文本判成功逻辑已关闭，恢复机制仍需整改。**

[lock.mjs:26-62](src/core/lock.mjs#L26-L62) 使用独立 SQLite 数据库、`BEGIN EXCLUSIVE` 以及生命周期内保持打开的事务。

该实现方向正确，避免了原来的 `existsSync → writeFileSync` 竞态。

[hub_lock_and_recovery.test.mjs:49-111](tests/hub_lock_and_recovery.test.mjs#L49-L111) 确实包含：

- 8 个真实 OS 进程同时启动；
- 断言唯一胜出者；
- 断言其余 7 个被拒；
- 强杀胜出者；
- 再次接管。

这一部分我认可。

[supervisor.mjs:147-166](src/core/supervisor.mjs#L147-L166) 生成 HMAC 签名回执，Hub 正常完成与恢复路径均检查 `task_id`、`run_id`、`attempt_id` 和签名。

因此，旧版普通模型文本直接触发 `SUCCEEDED` 的缺陷已经从源码中消除。

但仍存在：

- 签名未真正覆盖提交使用的完整结果。
- 进程身份识别不可靠。
- Supervisor 启动失败可能导致任务永久悬挂。
- 恢复测试没有真正验证伪造文本已经写出。

## 4. 自动唤醒与 outbox

**结论：本项核心约束通过。**

[hub.mjs:417-472](src/core/hub.mjs#L417-L472) 将以下操作纳入同一个 SQLite 事务：

- 父任务终态；
- Provider Session 绑定；
- Thread 消息；
- `delivery_outbox` 记录。

通知 ID 使用确定性 `dlv_${task_id}`，channel 固定为 `inbox_only`。

对正式源码、CLI、Sidecar 和 Hook 注册文件的检索确认，没有生产路径调用 `agentapi send-message`。

这一决策正确，应当保留。

需要修正报告中的两个表述：

1. Run 结果更新与父任务终态事务是分开的，目前依赖启动恢复完成收敛。
2. `bot_inbox` 虽已建表，但没有实际写入消费路径，Workbench 也未展示 Inbox 数据。

因此目前可以签署的是**最小持久化通知队列已经建立**。完整通知闭环尚未实现。

## 5. Git、自动化断言与 `/tmp` 探针

**结论：仓库工程化整改成立，自动化验收证据仍有缺陷。**

已确认：

- 三套 `*.test.mjs` 均已纳入 Git。
- 两份 JSON 证据均已纳入 Git。
- `package.json` 提供标准 `npm test` 入口。
- 旧 `phase0/` 探针已从当前 Git 文件树移除。
- 正式源码不存在旧 `/tmp` 固定日志写入逻辑。

测试使用 `tmpdir()` 创建临时隔离目录并在 `finally` 清理属于合理行为。

但“运行 `npm test` 即可完整复现全部准入结论”的声明不成立，详见第四节。

---

# 二、P0 阻断项

## P0-01：Hub 授权边界仍由请求方控制

**严重程度：Critical，阻断正式签署。**

### 源码证据

| 文件 | 缺陷 |
|---|---|
| [hub.mjs:554-612](src/core/hub.mjs#L554-L612) | 仅当 `surface === 'mcp_model'` 时强制要求 ticket |
| [hub.mjs:1186-1188](src/core/hub.mjs#L1186-L1188) | 直接采用 RPC 请求提供的 `meta` |
| [hub.mjs:1211-1214](src/core/hub.mjs#L1211-L1214) | 普通鉴权 RPC 同样能够签发 ticket、修改系统投递窗口 |
| [hub.mjs:1228-1229](src/core/hub.mjs#L1228-L1229) | 创建 Thread 不执行身份授权 |
| [hub.mjs:1018-1030](src/core/hub.mjs#L1018-L1030) | 取消任务未验证任务归属 |
| [server.mjs:143-148](src/mcp/server.mjs#L143-L148) | 根据工具名称推断 App 身份 |
| [pre_tool_use.mjs:61-69](src/hooks/pre_tool_use.mjs#L61-L69) | 未覆盖 `pod_thread(create)` |

目前系统混淆了三个不同概念：

- 进程持有 Hub 连接凭据；
- 请求来自可信 Hook 或 App；
- 请求被授权操作指定任务、会话或 Bot。

现有 `hub.token` 只能直接证明第一项。

此外，`hook_tickets` 虽然保存了 `tool_call_id` 和 `tool_name`，但 [hub.mjs:558-592](src/core/hub.mjs#L558-L592) 在消费时没有验证这些字段与当前操作相符。

Hook 缺失真实调用 ID 时还会使用 `Date.now()` 构造替代 ID。

**一次性票据的防重放成立，逐操作授权和可信调用身份绑定仍然不成立。**

### 整改要求

1. Hub 对所有写操作采用默认拒绝的统一授权入口。
2. 区分 Hook 签票权限、普通 MCP 权限、App 操作权限与本地管理权限。
3. 禁止根据请求方自行声明的 `surface` 授予权限。
4. 将 ticket 绑定至可信调用、具体 action、目标资源及会话。
5. 创建 Thread、取消任务、后续追问均执行资源归属检查。
6. 对缺失可信调用标识的副作用请求直接拒绝。

**该问题必须在 Phase 2 引入持久化 Bot 与私人记忆之前关闭。**

---

# 三、P1 高优先级缺陷

## P1-01：原生只读沙盒安全边界尚未得到充分证明

涉及：

- [base.mjs:5-62](src/core/adapters/base.mjs#L5-L62)
- [codex.mjs:10-36](src/core/adapters/codex.mjs#L10-L36)
- [hub.mjs:671-678](src/core/hub.mjs#L671-L678)

`getCapabilities()` 固定声明支持原生只读隔离，即使版本查询失败也没有根据验证结果调整能力。

`cwd` 来源于请求参数，没有可信工作区范围校验。

环境白名单仍允许代理配置，`extraEnv` 也可以扩展白名单之外的变量，虽然当前正式 Codex Adapter 传入空对象。

**建议：**建立经过验证的执行配置，显式约束工作区、凭据、IPC 和网络能力。未通过验证的环境关闭直接执行或降级为受限材料模式。

---

## P1-02：Supervisor 启动失败可能留下永久 RUNNING 任务

涉及 [hub.mjs:820-912](src/core/hub.mjs#L820-L912)。

当前顺序是：

1. 提交任务及 Run 数据库事务。
2. 将父任务设置为 `RUNNING`。
3. 构造 Adapter invocation。
4. 启动 Supervisor。
5. 注册 `close` 回调。

Adapter 构造、CLI 缺失、无效工作目录、进程启动错误等均可能在提交之后发生。

Hub 没有完整处理 Supervisor 的 `error` 事件，且 `close` 回调中的终态提交异常被直接吞掉。

可能产生：

- 任务长时间保持 `SPAWNING/RUNNING`；
- Provider Session 互斥状态未释放；
- 缺失 outbox；
- 未处理的进程错误影响 Hub 可用性。

**建议：**所有已提交的 Run 必须具备确定的失败收敛路径，统一处理同步异常、启动错误、正常退出及终态提交失败。

---

## P1-03：Provider Session 互斥存在首次创建和同批重复成员竞态

涉及：

- [hub.mjs:711-738](src/core/hub.mjs#L711-L738)
- [hub.mjs:851-854](src/core/hub.mjs#L851-L854)
- [db.mjs:35-50](src/core/db.mjs#L35-L50)

当前互斥主要依赖已经存在的 Provider Session UUID。

两个未闭合场景：

- 同一 Thread、同一 Bot 尚未建立 Session 时，并发首次提交可以分别创建新 Session。
- 同一批 `members` 出现重复 Bot 时，所有成员先完成检查，随后才建立互斥。

数据库的 `UNIQUE(provider, provider_session_id)` 可以阻止同一 UUID 被重复绑定，但无法保证同一 Thread/Bot 只有一个活跃轮次。

后完成的任务可能旋转先完成的绑定，造成上下文分叉。

**建议：**在任务提交事务内按 `(thread_id, bot_slug)` 预占执行权，同时建立 ACTIVE 绑定唯一约束，并拒绝重复成员。

---

## P1-04：签名回执未保护实际提交的结果与 Session UUID

涉及：

- [supervisor.mjs:113-125](src/core/supervisor.mjs#L113-L125)
- [supervisor.mjs:147-166](src/core/supervisor.mjs#L147-L166)
- [hub.mjs:243-298](src/core/hub.mjs#L243-L298)
- [hub.mjs:924-989](src/core/hub.mjs#L924-L989)

Supervisor 计算 `output_sha256`，但：

- 摘要输入缓冲区只保留约前 2 MiB 内容。
- Hub 没有重新计算并核对该摘要。
- `result_text` 与 `provider_session_id` 从独立 events 文件提取。
- events 写入失败被忽略。
- 成功判断主要依赖签名回执中的退出码。

因此可能出现：

**回执真实、进程退出成功，但结果缺失、损坏或与签名记录不一致。**

这不会恢复旧版的文本判成功漏洞，但会影响持久化结果和多轮会话可信性。

**建议：**对完整事件流进行增量摘要，将最终结果摘要、Session UUID、完整性状态纳入签名，并在正常完成与恢复时统一验证。

---

## P1-05：孤儿进程清理存在误杀与遗漏风险

涉及：

- [hub.mjs:44-81](src/core/hub.mjs#L44-L81)
- [hub.mjs:224-241](src/core/hub.mjs#L224-L241)
- [supervisor.mjs:74-100](src/core/supervisor.mjs#L74-L100)

`isExpectedWorkerProcess()` 使用命令行是否包含 `node`、`codex` 或 `supervisor.mjs` 判断身份，条件过宽。

Worker PGID 清理也没有充分核验进程组是否属于当前 attempt。

同时，Supervisor 存在创建独立进程组后、完成元数据写入及注册信号处理之前的窗口。

潜在后果包括 PID/PGID 复用后的无关进程误杀，以及启动阶段失败留下的孤儿进程。

**建议：**增加进程启动时间、任务归属、attempt 身份和启动确认机制。身份无法确认时禁止盲目操作进程组，并将异常交给明确的恢复流程。

---

## P1-06：终态重复计算会产生重复业务副作用

涉及：

- [hub.mjs:395-482](src/core/hub.mjs#L395-L482)
- [hub.mjs:484-499](src/core/hub.mjs#L484-L499)
- [hub.mjs:1018-1051](src/core/hub.mjs#L1018-L1051)

这是一个可以直接从源码确定的逻辑缺陷。

`cancelTask()` 即使没有找到任何活跃 Run，仍然调用 `#recomputeParentTaskStatus()`。

终态重算时：

- Thread 消息使用 `INSERT OR IGNORE`；
- outbox 使用 `INSERT OR IGNORE`；
- 但已有 Provider Session 的 `turn_count` 无条件加一。

因此，对已成功完成的有状态任务重复执行取消操作，可能造成 `turn_count` 虚增。

另外，[hub.mjs:439-447](src/core/hub.mjs#L439-L447) 对所有拥有 `result_text` 的 Run 写入 Bot 消息，包括失败、中断和取消的 Run，且消息表没有保存结果可信状态。

**建议：**将终态变更改为一次性条件提交，仅首次进入终态时应用业务副作用。失败和中断输出应显式标记为非正式结果，禁止自动进入长期记忆。

---

## P1-07：资源上限、RPC 健壮性及大结果保护不完整

涉及：

- [hub.mjs:333-393](src/core/hub.mjs#L333-L393)
- [hub.mjs:671-673](src/core/hub.mjs#L671-L673)
- [hub.mjs:1123-1131](src/core/hub.mjs#L1123-L1131)
- [hub.mjs:1155-1203](src/core/hub.mjs#L1155-L1203)
- [server.mjs:312-322](src/mcp/server.mjs#L312-L322)

具体问题：

1. `members` 没有成员数量上限。
2. 全局缺少并发执行配额。
3. 每 350ms 同步重新读取并解析完整 events 文件。
4. `listTasks()` 调用多个 snapshot 时，会重复同步全部活跃 Run。
5. Socket JSON 解析后缺少对象结构验证，部分异常发生在统一异常捕获范围外。
6. MCP 返回值同时包含 `content` 与 `structuredContent`，没有全响应字节预算。
7. Thread 消息分页限制只限制记录数，未限制累计字节数。

源码注释所称“保证低于 1 MiB”的结论无法成立。

**建议：**引入执行并发上限、增量事件读取、请求 Schema 校验和 UTF-8 实际序列化字节预算。

---

# 四、自动化测试与证据专项审查

这是本轮整改报告可信度下降的主要原因。

## 4.1 `hub_lock_and_recovery.test.mjs`

| 测试内容 | 独立判定 |
|---|---|
| 8 进程冷启动排他锁 | ✅ 有有效断言 |
| SIGKILL 后接管 | ✅ 有有效断言 |
| 错误 socket token | ✅ 有有效断言 |
| MCP 缺失 ticket | ✅ 有有效断言 |
| Lazy/Eager Hook 乱序关联 | ✅ 有效的组件级测试 |
| 真实宿主 overwrite 端到端 | ⚪ NOT TESTED |
| ticket 重放 | ✅ 有有效断言 |
| ticket 过期 | ⚪ NOT TESTED |
| ticket 与 action、资源匹配 | ⚪ NOT TESTED |
| 并发幂等请求 | ✅ 有有效断言 |
| PARTIAL 聚合 | 🔴 测试名称与实现不符 |
| 伪造模型成功文本 | 🔴 测试时序无效 |
| 篡改 HMAC | ✅ 有有效断言 |
| 恢复过程中再次真实崩溃 | 🟡 仅模拟数据库状态 |
| 旧 attempt 覆盖新结果 | ⚪ NOT TESTED |

### 关键问题 A：伪造成功文本实际上尚未输出

[测试第 279-298 行](tests/hub_lock_and_recovery.test.mjs#L279-L298) 设置：

```js
'__SLEEP_MS=25000__ __SPAWN_GRANDCHILD__ __FORGE_SUCCESS__'
```

随后等待约 350ms 就强杀 Hub。

但 [mock.mjs:42-51](src/core/adapters/mock.mjs#L42-L51) 的执行顺序为：

```js
await new Promise(r => setTimeout(r, delay));

// 此后才生成伪造文本
const text = input.includes('__FORGE_SUCCESS__')
  ? '__COMPLETED_OK__ SUCCEEDED'
  : ...;
```

正常测试时序下，伪造成功文本需要等待 25 秒才能出现。

因此该测试证明了运行中任务可以被中断恢复，但没有证明恢复时实际存在伪造成功文本。

必须先断言目标 events 文件已经包含伪造标记，再触发崩溃。

### 关键问题 B：PARTIAL 测试实际只断言 FAILED

[测试第 270-277 行](tests/hub_lock_and_recovery.test.mjs#L270-L277) 实际仅提交一个 `@mock`，并断言：

```js
assert.equal(failedTask.status, 'FAILED');
```

没有构造一个成功、一个失败的多成员任务，也没有断言 `PARTIAL`。

因此 T11 的 PARTIAL 结论不能据此签署。

---

## 4.2 `codex_adapter_e2e.test.mjs`

[测试第 72-82 行](tests/codex_adapter_e2e.test.mjs#L72-L82) 确实检查了受保护文件内容及新文件不存在，优于上一轮纯模型自述。

但存在三个问题：

- 模型没有执行写入尝试，也可能通过文件终态断言。
- 环境变量测试仅检查回复中不包含两个具体秘密值，没有直接断言实际环境检查结果为零。
- 没有断言 `NO_MCP_TOOLS`。

此外，resume 测试验证了随机 nonce 回忆，没有直接比较首次与续轮返回的 Session UUID 是否相等。

[已有 JSON 证据](docs/evidence/t06_t07_t10_codex_native.json) 可以支持特定环境下的观察结果，但无法独立提供完整隔离证明。

**评定：T06/T07 部分通过，T10 会话连续性具有较强正面证据。**

---

## 4.3 `hook_and_t03_host.test.mjs`

本次终于使用普通 `send-message`，且确实检查了归档状态，这项整改有价值。

但是存在明显的 ACK 假阳性。

例如 [第 127-149 行](tests/hook_and_t03_host.test.mjs#L127-L149)，发送内容本身包含：

```text
reply with exact token IDLE_ACK_552
```

随后检查完整 transcript：

```js
transcriptAfterIdle.includes('IDLE_ACK_552')
```

由于发送内容本身已经包含 ACK，单凭该断言无法证明模型实际回复。

Busy 与 Archived 测试具有相同问题。

此外：

- 未捕获真实 Busy 状态时，相关断言可以直接跳过。
- Archived 结果主要写入 JSON，缺少预期行为断言。
- 缺少宿主环境时整套测试会 skip。
- `agentapi` 路径硬编码为 `/Users/yang/...`。

[宿主实测证据](docs/evidence/t02_t03_host_delivery.json) 中归档后观察到 `RUNNING` 的记录依然具有独立价值，足以支持继续禁止自动唤醒的保守决策。

但 ACK 消费结论应降级为 `INCONCLUSIVE`，直到按 transcript 的消息角色、轮次和时间范围进行验证。

---

# 五、逐文件验收汇总

| 文件 | 结论 | 主要意见 |
|---|---|---|
| `src/core/lock.mjs` | 🟢 通过 | SQLite 生命周期排他锁方案认可 |
| `src/core/crypto.mjs` | 🟡 基本通过 | HMAC 原语正确，密钥格式及权限错误处理需加强 |
| `src/core/db.mjs` | 🟡 有条件通过 | 缺少活跃绑定唯一约束、资源归属和版本迁移机制 |
| `src/core/supervisor.mjs` | 🟡 部分通过 | 结果完整性、启动窗口及异常恢复需补强 |
| `src/core/hub.mjs` | 🔴 不通过 | 授权、任务收敛、会话互斥、终态幂等 |
| `src/core/adapters/base.mjs` | 🟡 部分通过 | 环境过滤有效，凭据隔离未证明 |
| `src/core/adapters/codex.mjs` | 🟡 部分通过 | 参数方向正确，能力声明缺少验证依据 |
| `src/core/adapters/mock.mjs` | 🟡 需调整 | 伪造输出测试时序不符 |
| `src/hooks/pre_tool_use.mjs` | 🟡 部分通过 | 并发关联改善，覆盖范围及身份绑定不足 |
| `src/mcp/client.mjs` | 🟡 基本通过 | 重试语义、UTF-8 分帧需改善 |
| `src/mcp/server.mjs` | 🔴 不通过 | App 身份推断、资源授权及 followup 上下文缺陷 |
| `src/mcp/ui/task_card.mjs` | 🟡 基本通过 | 文本渲染安全性较好，消息来源未校验 |
| `src/mcp/ui/workbench.mjs` | 🟡 基本通过 | 分页异常、Inbox 展示与消息来源需完善 |
| `tests/hub_lock_and_recovery.test.mjs` | 🟡 部分通过 | 两项核心测试与实际覆盖不符 |
| `tests/codex_adapter_e2e.test.mjs` | 🟡 部分通过 | 缺少实际尝试及明确拒绝断言 |
| `tests/hook_and_t03_host.test.mjs` | 🟡 部分通过 | ACK 假阳性及条件跳过 |
| `docs/evidence/*.json` | 🟡 可作辅助证据 | 缺少足够的原始脱敏事件及分项判定 |

---

# 六、P2 工程质量与边界缺陷

以下五项建议在整改过程中一并处理。

| 编号 | 位置 | 问题与建议 |
|---|---|---|
| P2-01 | [client.mjs:72-74](src/mcp/client.mjs#L72-L74)、[hub.mjs:1157-1159](src/core/hub.mjs#L1157-L1159) | 分块调用 `toString('utf8')` 可能破坏跨 chunk 中文字符，使用连续 UTF-8 解码器 |
| P2-02 | [server.mjs:162-178](src/mcp/server.mjs#L162-L178) | followup 未继承原任务 cwd，可能切换至 Hub 工作目录，应从可信 Thread 上下文恢复 |
| P2-03 | [task_card.mjs:166-197](src/mcp/ui/task_card.mjs#L166-L197)、[workbench.mjs:197-224](src/mcp/ui/workbench.mjs#L197-L224) | `postMessage` 使用 `*`，未检查 `ev.source`，应验证宿主窗口与允许的来源 |
| P2-04 | [workbench.mjs:83-95](src/mcp/ui/workbench.mjs#L83-L95) | 分页错误响应可能导致 offset 变为 `undefined` 并重复请求，且 256000 字符后静默截断 |
| P2-05 | [hub.mjs:680-689](src/core/hub.mjs#L680-L689)、[db.mjs:134-144](src/core/db.mjs#L134-L144) | 幂等摘要遗漏影响执行语义的参数，过期 ticket 缺少回收机制 |

额外肯定一点：两个 UI 均主要通过 `textContent` 渲染模型输出，目前未发现直接把模型输出拼接为 HTML 的明显问题。这项设计应保留。

---

# 七、进入 Phase 2 前的整改建议

建议增加一个范围明确的 **Phase 1.1 安全与一致性收口阶段**，无需推翻当前架构。

## 7.1 必须关闭的准入事项

| 优先级 | 整改事项 | 验收条件 |
|---|---|---|
| P0 | 统一 Hub 授权 | 所有副作用均验证可信身份、action、目标资源及归属 |
| P1 | 外部执行隔离 | 首次和 resume 均具备实际操作与明确拒绝证据 |
| P1 | Supervisor 生命周期 | 启动失败、异常退出均能收敛到终态 |
| P1 | 会话互斥 | 同 Thread/Bot 首轮与续轮均无法并发占用 |
| P1 | 回执完整性 | 结果缺失或不一致时禁止提交可信成功结果 |
| P1 | 进程恢复 | 验证启动窗口、身份复用、孤儿清理及恢复期间再崩溃 |
| P1 | 终态幂等 | 重复取消、恢复、回调均不重复更新业务计数 |
| P1 | 资源限制 | 并发、事件文件、RPC 和 MCP 返回��均具备明确上限 |

## 7.2 为持久化 Bot 提前预留的三个小改动

### A. 使用不可变 Bot ID

当前大量绑定使用 `bot_slug`。

建议 Phase 2 引入：

```text
bot_id          不可变身份
slug            可修改的调用别名
revision        配置版本
status          ACTIVE / ARCHIVED / DISABLED
```

Provider Session、记忆、权限和历史消息全部绑定 `bot_id`，避免 Bot 重命名或删除重建造成历史继承错误。

### B. 三层记忆防覆盖

建议在持久化设计阶段直接确立写权限矩阵。

| 记忆层 | 自动写入策略 | 防覆盖机制 |
|---|---|---|
| 人格、核心规则层 | 禁止模型直接修改 | 人工确认、不可变版本 |
| 长期事实与偏好层 | 提交候选更新 | 来源记录、版本比较、冲突保留 |
| 会话与工作记忆层 | 允许受控追加 | Append-only、摘要版本、可追溯 |

至少保留：

```text
memory_id
bot_id
layer
revision
source_task_id
source_message_id
content_hash
created_at
supersedes_id
```

特别强调，失败、取消、中断任务的残留输出不得自动成为长期事实。

### C. 受控跨 Bot 问答

建议所有跨 Bot 请求继续通过 Hub，建立独立的授权与审计记录。

最小字段包括：

```text
requester_bot_id
target_bot_id
parent_task_id
root_task_id
allowed_context
remaining_depth
expires_at
```

默认禁止：

- 直接读取其他 Bot 的完整记忆目录；
- 自动继承调用方的全部权限；
- 无限制递归问答；
- 将外部 Bot 回复直接升级为高优先级记忆或指令。

现有 Hub、Thread、TaskRun、outbox 架构完全可以承载这些机制。

---

# 八、最终签署意见

| 评审项目 | 签署结论 |
|---|---|
| v2.1 整体架构方向 | 🟢 GO |
| SQLite 内核排他锁 | 🟢 GO |
| 移除原生沙盒 bypass | 🟢 GO |
| 默认关闭自动唤醒 | 🟢 GO |
| 最小持久化 outbox | 🟢 GO |
| Hook 乱序关联方案 | 🟡 CONDITIONAL GO |
| 完整可信身份与逐资源授权 | 🔴 NO-GO |
| 外部执行整体安全定级 | 🔴 NO-GO |
| 崩溃恢复与结果完整性 | 🟡 CONDITIONAL GO |
| 自动化准入证据完整性 | 🟡 CONDITIONAL GO |
| Phase 2 数据模型与原型设计 | 🟢 GO |
| **Phase 1 正式冻结并承载真实持久化 Bot** | **🔴 NO-GO** |

## 【Phase 1 验收签署结论：NO-GO】

本轮整改具有实质工程价值。SQLite 排他锁、独立 Supervisor、HMAC 回执、一次性 Hook ticket、事务化 outbox 和原生只读 Codex Adapter 均值得保留。

**无需重构整体架构，也无需重新进行 Phase 0 全套探索。**

但当前仍存在一项明确的授权边界缺陷，以及多项会直接影响持久化记忆可信性的状态一致性问题。按照上一轮第十二节已经确定的硬性准入标准，我无法签署正式通过。

建议完成一次针对性的 Phase 1.1 整改与回归验证，再开放真实私人资料、持久化 Bot 记忆及跨 Bot 自主调用。
