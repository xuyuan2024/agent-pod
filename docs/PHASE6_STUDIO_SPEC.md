# Agent Pod Phase 6 Specification — Interactive Foreground Bot & Group Studio (`sidecars/studio/`)

> **Goal**: Bring persistent Bots, multi-Bot Groups, Memories, TODOs, Inbox, and Schedules into the foreground inside Antigravity 2.0 via a lightweight native `SidecarApp` Web UI (`sidecar://agent-pod/studio/`), directly talking to the existing `Agent Pod Hub` Unix socket (`local_admin`) with **zero Antigravity LLM relay tokens**, **zero DB schema changes (`SCHEMA_VERSION` stays `17`)**, and **zero changes to `src/core/hub.mjs`**.
>
> **Scope Rule (Personal Single-User Mac Tool)**: Keep implementation clean, readable, zero external npm dependencies, and practical. No speculative enterprise auth/multi-tenant bloat.

---

## 1. Sidecar Registration & Process Separation (`sidecars/studio/`)

Keep `sidecars/hub/` completely untouched so UI tweaks never restart the Hub daemon or interrupt running external agents. Add a separate UI sidecar folder:

- **`sidecars/studio/package.json`**: `{ "name": "agent_pod_studio", "version": "0.1.0", "type": "module" }`
- **`sidecars/studio/sidecar.json`**:
  ```json
  {
    "command": "/bin/sh",
    "args": ["../../bin/run-node.sh", "main.mjs"],
    "restart_policy": "always",
    "display_name": "Agent Pod Studio",
    "description": "可交互前台 Bot 与多 Bot 群聊工作台：直接和个人 Bot、群聊对话，实时看进度，管理 SOUL/MEMORY、TODO 清单、收件箱与定时任务。",
    "has_web_ui": true,
    "agent_permissions": {
      "allows_user_interactions": false
    },
    "ui_config": {
      "display_name": "Agent Pod",
      "views": [
        {
          "path": "/",
          "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
          "title": "Agent Pod"
        }
      ]
    }
  }
  ```

---

## 2. Backend Glue (`sidecars/studio/api.mjs` & `sidecars/studio/main.mjs`)

### `sidecars/studio/api.mjs` (Pure, Testable Router)
Export `createStudioApi({ dataDir, defaultCwd } = {})`:
- Connects to Hub via `new HubRpcClient({ dataDir, role: 'admin' })`.
- **Safe Default Workspace (`resolveWorkspaceCwd(requestedCwd, hostWorkspaceUri)`)**:
  - Order: explicit `requestedCwd` (if provided) → converted `file://` path from `hostWorkspaceUri` (only if valid and NOT under `~/.gemini` or `dataRoot`) → first `trusted_workspaces` entry from Hub → auto-created safe empty scratch dir `join(realpathSync(tmpdir()), 'agent-pod-studio-workspace')`.
  - Ensures personal Bots (e.g., `@investor`, `@secretary`) always work out of the box even when no code repo is open, without ever failing `FORBIDDEN_WORKSPACE_CWD`.
- **JSON Endpoints** (all return `{ ok: true, ... }` on success or `{ ok: false, error, code }` on error; never crash the sidecar on Hub errors):
  1. `GET /api/state`: parallel calls to `list_agents`, `bot_list`, `group_list`, `list_threads({ limit: 80 })`, `list_tasks({ limit: 40 })`, `inbox_list({ limit: 50 })`, `item_list({ status: 'ALL', limit: 100 })`, `schedule_list({ limit: 50 })`, `list_trusted_workspaces` → returns normalized snapshot including `default_cwd`, `unread_inbox_count`, `open_items_count`, `running_tasks`.
  2. `GET /api/thread` (`thread_id`): returns `{ thread, messages, provider_sessions, tasks }` (with full message history via `read_thread({ thread_id, limit: 50 })` and recent tasks for that thread via `list_tasks` / `get_task` so UI shows live running stage, tool call count, elapsed time, and cancel button).
  3. `GET /api/bot` (`slug` or `bot_id`): returns `bot_get` (`bot`, `soul_markdown`, `memory_markdown`, `learned_facts`, `recent_revisions`).
  4. `GET /api/group` (`slug` or `group_id`): returns `group_get` (`group`, `members`, `rules_markdown`, `memory_markdown`, `learned_facts`).
  5. `POST /api/chat/send`:
     - Supports `target_kind: 'bot' | 'group'`, `target_slug`, `group_id`, `thread_id` (optional — omit to start a new thread), `message`, `mode` (for groups: `'conversation' | 'independent' | 'lead' | 'debate'`, default `'conversation'`), `routing_override`, `max_rounds`, `cwd`, `host_workspace_uri`.
     - Always passes `wait_seconds: 0, notify_on_complete: false` so Studio HTTP calls return immediately and never trigger Antigravity chat wakeups.
     - **Bot 1-on-1**: if `thread_id` currently has a non-terminal task (`QUEUED`/`RUNNING`), calls `queue_followup_task` so supplements never kill in-flight runs; otherwise calls `submit_task({ mode: 'single', members: [target_slug], thread_id, prompt: message, cwd, write_policy: 'readonly', wait_seconds: 0, notify_on_complete: false })`.
     - **Group**: if `mode === 'conversation'` and `thread_id` currently has a non-terminal task, calls `queue_followup_task`; else if `mode === 'conversation'`, calls `group_send({ group_id, group_slug, thread_id, message, routing_override, cwd, wait_seconds: 0, notify_on_complete: false })`; else (`independent`/`lead`/`debate`) calls `submit_task({ group_id, group_slug, thread_id, mode, max_rounds, prompt: message, cwd, write_policy: 'readonly', wait_seconds: 0, notify_on_complete: false })`.
  6. `POST /api/task/cancel` (`task_id`): calls `cancel_task`.
  7. `POST /api/bot/save`:
     - `action: 'create'` → `bot_create` with default `visibility: 'personal_global'` so Bots created in Studio are also usable from any Antigravity conversation.
     - `action: 'update'` → `bot_update` (display_name, provider, soul, public_summary, status, allow_cross_bot_ask).
  8. `POST /api/bot/memory`: `action: 'append' | 'forget' | 'undo'` → `bot_memory_append` / `bot_memory_forget` / `bot_memory_undo`.
  9. `POST /api/group/save`:
     - `action: 'create'` → `group_create` with default `visibility: 'personal_global'`.
     - `action: 'update'` → `group_update`.
     - `action: 'add_member'` → `group_add_member`.
     - `action: 'remove_member'` → `group_remove_member`.
  10. `POST /api/group/memory`: `action: 'append' | 'forget' | 'undo'` → `group_memory_append` / `group_memory_forget` / `group_memory_undo`.
  11. `POST /api/item`: `action: 'add' | 'update' | 'delete'` → `item_add` / `item_update` / `item_delete`.
  12. `POST /api/inbox/read`: `inbox_id` or `ack_all: true` → `inbox_mark_read`.
  13. `POST /api/schedule/action`: `action: 'run_now' | 'pause' | 'resume'` → `schedule_run_now` / `schedule_pause` / `schedule_resume`.

### `sidecars/studio/main.mjs` (Dual Mode: Antigravity `SidecarApp` + Standalone HTTP)
- Mirror `agent-pulse/sidecars/monitor/main.mjs`:
  - Unless `--standalone` is passed, dynamically `await import('sidecar_sdk')`, instantiate `new SidecarApp()`, serve `/` (`index.html`), `/styles.css`, `/app.js` with `Cache-Control: no-store`, and register every GET/POST route in `api.mjs` (returning `new Response(JSON.stringify(body), { contentType: 'application/json; charset=utf-8', headers: NO_STORE_HEADERS })`).
  - Fallback / `--standalone` mode: export `createStandaloneServer({ dataDir, defaultCwd })` and listen on `127.0.0.1:${process.env.PORT || 4790}` (serving `/`, `/styles.css`, `/app.js`, `/preload.js` no-op stub, and all `/api/*` routes with 1 MiB JSON body cap).

---

## 3. Interactive Frontend (`sidecars/studio/index.html`, `styles.css`, `app.js`)

- **Host Integration**:
  - Include `<script src="/preload.js"></script>`.
  - Use `const apiFetch = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;`.
  - Auto-sync Antigravity light/dark theme via `:root` `--background`/`--foreground` luminance check + `MutationObserver` (matching `agent-pulse`).
  - Auto-pause polling when hidden/collapsed (`document.hidden || window.innerWidth === 0 || window.innerHeight === 0`); poll at `1800ms` while any task is running, `6000ms` when idle; immediately refresh on user action.
  - Strict XSS safety: construct DOM with `textContent` / escaped strings only; never inject raw Bot output as unescaped HTML.
- **Clean Orca/Chat-Style Responsive Layout** (works cleanly in narrow ~380px Aux Pane AND wide standalone browser):
  - **Navigation Rail / Drawer** (toggleable on narrow screens):
    - **Bots** section: persistent Bots + built-in engines (`@codex`, `@qoder`, `@codebuddy`, `@omp`, `@opencode`) with live availability dot & running indicator + `+ 新建 Bot` modal/drawer.
    - **群聊 Groups** section: persistent Groups with member count & running indicator + `+ 新建群聊` modal/drawer.
    - **工具栏**: `TODO` (open count badge), `收件箱` (unread badge), `定时任务` (active count).
  - **Main Chat Panel** (for selected Bot or Group):
    - Top bar: Bot/Group title & engine/routing badge, thread selector dropdown (`+ 新对话` + existing threads for this Bot/Group), compact workspace `cwd` display/edit toggle, and `资料与记忆` drawer button.
    - Message stream: clear user vs Bot bubbles (with Bot slug badge, timestamp, readable pre-wrapped text), plus live **Running Task Card** showing each active run's Bot slug, stage, tool calls, elapsed seconds, and a `取消` button.
    - Bottom composer:
      - For Groups: clickable `@member` / `@all` quick-mention chips + mode selector (`群聊` / `独立会诊` / `组长汇总` / `多轮辩论`).
      - Textarea (`Enter` sends, `Shift+Enter` newline; handles IME composition `isComposing` properly for Chinese input!) + Send button (shows `"排队追加"` when a task is already running on the current thread).
    - **资料与记忆 Drawer** (slide-over/inline tab): view/edit `SOUL.md` (or Group `RULES.md` & member list), view/append/forget/undo `MEMORY.md` facts.
  - **TODO / 收件箱 / 定时任务 Panels**:
    - TODO: quick-add form (`title`, `priority`), checkbox toggle (`OPEN` ↔ `DONE`), delete button.
    - 收件箱: unread filter, single mark-read, `全部已读` button, severity badge & expandable summary.
    - 定时任务: list with schedule expression, last run status, `立即运行`, `暂停`/`恢复` buttons.

---

## 4. Docs & Skill Routing (`skills/agent-pod/SKILL.md`, `rules/AGENTS.md`)

- Mention `[Agent Pod](sidecar://agent-pod/studio/)` so when the user asks to open the foreground Bot/Group chat panel, Antigravity surfaces the one-click pill link (per Antigravity's `ui-plugin-navigation` convention).

---

## 5. Focused Verification (`tests/phase6_studio.test.mjs`)

Offline automated test suite spinning up a real `AgentPodHub({ enableTestMock: true, schedulerTickMs: 0 })` + `createStandaloneServer({ dataDir })` covering:
1. `GET /api/state` returns agents, default safe `cwd` (never inside `~/.gemini` or `dataDir`), empty/populated Bots, Groups, TODOs, Inbox, Schedules.
2. `POST /api/bot/save` creates a `personal_global` Bot + `GET /api/bot` reads its `SOUL.md`/`MEMORY.md` + `POST /api/bot/memory` appends and forgets a fact.
3. `POST /api/chat/send` starts a Bot 1-on-1 chat (`wait_seconds: 0`, `notify_on_complete: false`), queues a follow-up while a slow run (`__SLEEP_MS=600__`) is active, and `GET /api/thread` returns both messages & completed status.
4. `POST /api/group/save` creates a `personal_global` Group + `POST /api/chat/send` sends a `@mention` Group chat message and an `independent` council turn.
5. `POST /api/item` (add/complete/delete), `POST /api/inbox/read` (mark read / ack all), `POST /api/task/cancel`, and clean `{ ok: false, error, code }` error handling (zero server crashes).
6. Static asset routes (`/`, `/styles.css`, `/app.js`, `/preload.js`) return `200` with `no-store` headers and expected markers.
