---
name: agent-pod
description: Consult and manage external local CLI advisors (such as @codex) in read-only mode, create and run persistent personal Bots with 3-layer protected Markdown memory and pinned TODO items, run privacy-preserving cross-Bot consultations, track async review tasks, continue multi-turn logical Threads, and open the Agent Pod Workbench. Activate when the user asks to have Codex review a plan, code, or document, wants a second opinion, or manages Agent Pod Bots, memory, inbox, tasks, or threads.
---

# Agent Pod Usage Guide

Agent Pod runs a single-writer background Hub (`Agent Pod Hub` Sidecar) connected via `agent-pod_hub` MCP tools.

## Core Workflow

1. **Check available engines**: Call `pod_agents` on `agent-pod_hub` to verify `@codex` availability and Seatbelt read/write isolation status.
2. **Submit an independent review or Bot task**:
   - Call `pod_submit` with a self-contained `prompt`, `cwd` (within trusted host/admin workspaces), `members` (e.g. `["@codex"]` or persistent Bots like `["@investor"]`), `mode: "independent"` (clean isolated session) or `mode: "single"` (stateful Thread), and an `idempotency_key`.
   - `pod_submit` waits up to `wait_seconds` (default 45s, max 90s). If still `RUNNING`, continue other work, call `pod_task(action="status" | "result", task_id=..., wait_seconds=60)`, or run `bin/agent-pod.mjs wait <task_id>` as a background command (`WaitMsBeforeAsync: 500`).
3. **Multi-turn follow-up debate**:
   - Call `pod_task(action="followup", task_id=..., prompt="...")` to continue in the same logical `Thread` (resuming its bound native `Provider Session` UUID safely).
4. **Manage Persistent Bots, Protected Memory, and Pinned Items**:
   - Call `pod_bot_manage` to `create`, `list`, `get`, `update` persistent Bots (stored in `~/PersonalBots/bots/<slug>/{bot.json, SOUL.md, MEMORY.md}`), `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` on `## Learned Facts` (never modifying human `## User Notes`, preserving conflict artifacts on concurrent human edits, and rejecting untrusted non-`SUCCEEDED` run sources), and manage conversation-scoped `pinned_items` (`item_list` / `item_add` / `item_update` / `item_complete` / `item_delete`).
5. **Privacy-Preserving Cross-Bot Consultation**:
   - Call `pod_bot_ask` to ask another Bot a scoped question via an ephemeral read-only turn without exposing its raw `MEMORY.md` or `SOUL.md` (with SQLite lineage cycle detection, `MAX_HOPS=3`, and `bot_ask_audit` logging).
6. **Workbench & Bot Inbox**:
   - Call `pod_workbench` (`action="overview"` to open the right-hand Aux Pane; `"inbox_list"`, `"inbox_mark_read"`, `"inbox_ack_all"` to manage conversation-scoped notifications).
