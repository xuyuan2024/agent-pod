---
name: agent-pod
description: Orchestrate local CLI advisors (@antigravity, @codex, @qoder, @codebuddy, @omp, @opencode) with Orca-style non-blocking dispatch, auto-wakeup, and queue_followup, controlled Codex workspace_write coding, persistent personal Bots with 3-layer protected Markdown memory and TODO items, multi-Bot Groups (independent, lead, debate, and continuous @mention chat), privacy-preserving cross-Bot consultations, autonomous schedules with SHA-256 prechecks, and the read-only Workbench. Activate whenever the user asks to consult or code with Antigravity, Codex, Qoder, CodeBuddy, OMP, or OpenCode, or manages Agent Pod Bots, Groups, schedules, memory, inbox, tasks, or threads.
---

# Agent Pod Usage Guide

When the user asks to open the foreground Bot or Group chat panel, show the clickable [Agent Pod](sidecar://agent-pod/studio/) pill.

Agent Pod runs a single-writer background Hub (`Agent Pod Hub` Sidecar; requires Node.js >= 22.13.0 for unflagged built-in `node:sqlite`) connected via `agent-pod_hub` MCP tools.

## Core Workflow

1. **Check available engines**: Call `pod_agents` to check availability and isolation. Only `@codex` supports `workspace_write`. The read-only advisors `@omp`, `@qoder`, `@codebuddy`, and `@opencode` use CLI controls without verified OS sandbox isolation.
   - Use `@antigravity` or Bot provider `antigravity` for Gemini via `agy` in read-only plan mode with `--sandbox`. Native conversations can resume and may persist even for independent tasks. Set `AGENT_POD_ANTIGRAVITY_MODEL` to override the model.
   - For parallel opinions, use `pod_submit` with `mode: "independent"` and `members: ["@codex", "@qoder", "@codebuddy", "@omp"]`.
   - Create a persistent Bot with any installed provider using its name without `@`, for example `pod_bot_manage(action="create", slug="@research", provider="qoder")`.
2. **Submit an independent review, controlled Codex coding task, Bot task, or structured Group collaboration**:
   - Call `pod_submit` with a self-contained `prompt`, `cwd` (within trusted host/admin workspaces), `members` (e.g. `["@codex"]` or persistent Bots like `["@investor"]`), OR `group_id`/`group_slug` with `mode: "independent"` (isolated Round 1), `mode: "lead"` (Round 1 specialists + Round 2 Lead synthesis), or `mode: "debate"` (`max_rounds: 2..4` structured cross-critique), plus an `idempotency_key`.
   - **Controlled Codex `workspace_write`**: Default is strictly `write_policy: "readonly"`. Only when the user explicitly requests Codex to edit code, pass `write_policy: "workspace_write"` with a single Codex target (`["@codex"]` or a Codex-backed Bot with `write_policy_max: "workspace_write"`). On macOS (Seatbelt) and Windows 11 24H2+ (`mxc`/elevated), the OS sandbox keeps `.git` metadata read-only and private directories (`~`, `~/PersonalBots`), network, and IPC denied (on Windows 10 without elevated sandbox setup, `@codex` degrades to CLI `--sandbox` mode), while Hub enforces an exclusive workspace write lock and returns a post-run git `workspace_changes` summary.
   - **Fixed Coder Thread + Independent Reviewer pattern**: Keep one stateful `Thread` (`mode: "single"`, `write_policy: "workspace_write"`) for iterative Codex coding via `pod_task(action="followup", write_policy="workspace_write")`, and spawn a separate `mode: "independent"`, `write_policy: "readonly"` Codex task for unbiased code review.
   - For Orca-style background work, pass `wait_seconds: 0` to `pod_submit`, `pod_task(action="followup")`, or `pod_send`. If still running, acknowledge dispatch in one short sentence and end your turn immediately. The user can keep chatting. The Hub wakes this conversation on completion unless you set `notify_on_complete: false`. Use `pod_task(action="result", task_id=...)` for the full result.
   - To supplement ongoing work, call `pod_task(action="queue_followup", task_id=..., prompt=...)`. The Hub combines additions into one next turn on the same thread and wakes you after that turn. If the task already finished, the follow-up starts immediately. Only cancel when explicitly requested.
3. **Multi-turn follow-up debate or coding iteration**:
   - Call `pod_task(action="followup", task_id=..., prompt="...")` to continue in the same logical `Thread` (resuming its bound native `Provider Session` ID safely; defaults strictly to `write_policy: "readonly"` unless `write_policy: "workspace_write"` is explicitly passed).
4. **Manage Persistent Bots, Protected Memory, Pinned Items, and Inbox**:
   - Call `pod_bot_manage` to `create`, `list`, `get`, `update` persistent Bots (stored in `~/PersonalBots/bots/<slug>/{bot.json, SOUL.md, MEMORY.md}`, or `%USERPROFILE%\PersonalBots\...` on Windows, with optional shareable `public_summary`; `USER.md` sections must be granted first via `node bin/agent-pod.mjs bots grant-user-sections`), mutate `## Learned Facts` (`memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` without modifying human `## User Notes`), manage conversation-scoped `pinned_items` (`item_list` / `item_add` / `item_update` / `item_complete` / `item_delete`), and manage Bot Inbox notifications (`inbox_list` / `inbox_mark_read` / `inbox_ack_all`).
5. **Manage Persistent Bot Groups & Continuous Group Chat (`pod_group_manage` + `pod_send`)**:
   - Call `pod_group_manage` to `create`, `list`, `get`, `update`, `add_member`, `remove_member` persistent Bot Groups (stored in `~/PersonalBots/groups/<slug>/{group.json, RULES.md, MEMORY.md}` with immutable `group_id` and `bot_id`-keyed membership) and manage protected Group `MEMORY.md` (`memory_append` / `memory_forget` / `memory_revisions` / `memory_undo`).
   - Call `pod_send` on a Group or Group/Bot `Thread` for continuous chat (`conversation` mode): supports `@bot_slug` / `@all` mentions, `reply_to_message_id`, 4-tier routing (`mention` / `lead` / `broadcast` / `passive`), stateful per-Bot session continuity with incremental peer message digests, and hard-bounded Bot-to-Bot `@mention` auto-relay (`max_auto_turns`).
6. **Privacy-Preserving Cross-Bot Consultation**:
   - Call `pod_bot_ask` to ask another Bot a scoped question via an ephemeral read-only turn. The Hub physically withholds `SOUL.md`, `MEMORY.md`, and `USER.md` (injecting only explicit `public_summary`), and enforces atomic SQLite ancestor-chain cycle detection, `MAX_HOPS=3`, root budget limits, and `bot_ask_audit` logging.
7. **Read-Only Workbench**:
   - Call `pod_workbench` (`action="overview"`) to open the strictly read-only right-hand Aux Pane / Global view showing tasks, threads, Bots, Groups, pinned items, and inbox.
8. **Phase 4 scheduling**
   - Use `pod_schedule_manage` to `create` an isolated, read-only Bot or Group task with `schedule_kind` set to `once`, `interval`, or `cron`. Delivery defaults to `inbox_only`. Use `list`, `get`, `update`, `pause`, `resume`, `run_now`, `runs`, or `delete` to manage schedules and inspect history.
   - Only a local admin can authorize a precheck with `node bin/agent-pod.mjs checks authorize <name> <script_path> [description...]`. Reauthorize after script changes to refresh the SHA-256 digest. Use `checks_list` to select a `check_id`. Exit code `0` runs the task, `10` skips it because nothing changed, and any other code fails the precheck.
   - Opt-in `conversation_notify` uses at-least-once delivery with up to three attempts. A crash can leave delivery unconfirmed, so retries may duplicate a notification. If the final attempt was interrupted, check the inbox for the authoritative task result and the delivery alert.
