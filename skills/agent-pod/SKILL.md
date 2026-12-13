---
name: agent-pod
description: Consult and manage external local CLI advisors (such as @codex) in read-only mode, track async review tasks, continue multi-turn logical Threads, and open the Agent Pod Workbench. Activate when the user asks to have Codex review a plan, code, or document, wants a second opinion, or manages Agent Pod tasks and threads.
---

# Agent Pod Usage Guide

Agent Pod runs a single-writer background Hub (`Agent Pod Hub` Sidecar) connected via `agent-pod_hub` MCP tools.

## Core Workflow

1. **Check available engines**: Call `pod_agents` on `agent-pod_hub` to verify `@codex` availability and read-only sandbox status.
2. **Submit an independent review or consultation**:
   - Call `pod_submit` with a self-contained `prompt`, `cwd` (current workspace absolute path), `mode: "independent"` (clean isolated session) or `mode: "single"` (stateful Thread), and an `idempotency_key`.
   - `pod_submit` waits up to `wait_seconds` (default 45s, max 90s). If the review finishes in time, its output is returned directly.
   - If `status === "RUNNING"` is returned for a deep multi-minute audit, you can either continue other work, call `pod_task(action="status" | "result", task_id=..., wait_seconds=60)`, or run `bin/agent-pod.mjs wait <task_id>` as a background command (`WaitMsBeforeAsync: 500`) to be woken automatically without polling loops.
3. **Multi-turn follow-up debate**:
   - Call `pod_task(action="followup", task_id=..., prompt="...")` to continue debating or probing the advisor in the same logical `Thread` (resuming its bound native `Provider Session` UUID safely).
4. **Open Workbench**:
   - Call `pod_workbench` to open the Agent Pod panel in the right-hand auxiliary pane.
