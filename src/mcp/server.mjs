import readline from 'node:readline';
import { HubRpcClient } from './client.mjs';
import { truncateUtf8ByBytes } from '../core/utf8.mjs';
import { isDirectEntrypoint } from '../core/platform.mjs';
import { TASK_CARD_URI, renderTaskCardHtml } from './ui/task_card.mjs';
import { WORKBENCH_URI, renderWorkbenchHtml } from './ui/workbench.mjs';

export const MAX_CALL_TOOL_RESULT_BYTES = 700 * 1024;
export const MAX_SERIALIZED_JSONRPC_BYTES = 900 * 1024; // Hard final wire limit (including '\n') strictly below 1 MiB MCP Apps cap!
const MAX_JSONRPC_ID_BYTES = 128;

const hubClient = new HubRpcClient({ role: 'mcp' });

const SCHEDULE_ACTIONS = ['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'run_now', 'runs', 'checks_list'];

const ASYNC_OPTIONS = {
  timeout_ms: { type: 'number', description: 'Optional per-run timeout in milliseconds (5000..1800000; default 600000 = 10 min).' },
  wait_seconds: { type: 'number', description: 'Inline wait in seconds (0..90). Use 0 for non-blocking dispatch with automatic completion wakeup.' },
  notify_on_complete: { type: 'boolean', description: 'Wake this conversation if dispatch returns before completion (default true for user requests).' },
};

const ADVISORS = 'Only @codex supports workspace_write. @antigravity uses agy plan mode with sandboxing and native session persistence. @omp, @qoder, @codebuddy and @opencode use CLI read-only controls without verified Seatbelt isolation.';

export const TOOLS = [
  {
    name: 'pod_agents',
    title: 'List Agent Pod Engines',
    description: 'Lists installed and missing CLI engines, session support and isolation capabilities. ' + ADVISORS,
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'pod_submit',
    title: 'Submit Async Consultation, Bot, or Group Task',
    description: 'Submits a read-only consultation, controlled Codex workspace_write coding task, single Bot task, or structured Bot Group collaboration ("independent", "lead" 2-stage synthesis, or "debate" multi-round cross-critique). Defaults strictly to write_policy="readonly"; workspace_write requires explicit request, single Codex target, authorized workspace, and exclusive workspace write lock. ' + ADVISORS,
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Self-contained review, consultation, coding task, or team discussion question.' },
        group_id: { type: 'string', description: 'Optional persistent Bot Group ID for structured team collaboration (always readonly).' },
        group_slug: { type: 'string', description: 'Optional persistent Bot Group slug (e.g. "@research", always readonly).' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisor/Bot slugs to consult (default: ["@codex"], or active Group members when group_id/group_slug is set).',
        },
        mode: {
          type: 'string',
          enum: ['independent', 'single', 'lead', 'debate'],
          description: '"independent" runs isolated unbiased turns; "single" continues a stateful Thread; "lead" runs Round 1 specialists + Round 2 Lead synthesis; "debate" runs bounded multi-round cross-critique.',
        },
        write_policy: {
          type: 'string',
          enum: ['readonly', 'workspace_write'],
          description: 'Default "readonly". Set "workspace_write" ONLY when the user explicitly asks Codex to edit code inside the authorized workspace (single Codex target only; .git metadata, ~, dataRoot, network, and IPC remain kernel-denied).',
        },
        max_rounds: { type: 'number', description: 'Number of debate rounds (2..4) when mode="debate".' },
        thread_id: { type: 'string', description: 'Optional logical Thread ID to continue.' },
        title: { type: 'string', description: 'Optional short title when creating a new Thread.' },
        cwd: { type: 'string', description: 'Absolute workspace directory within trusted host/admin workspaces.' },
        idempotency_key: { type: 'string', description: 'Optional client idempotency key preventing duplicate runs.' },
        ...ASYNC_OPTIONS,
        ephemeral: { type: 'boolean', description: 'If true, avoids persisting underlying provider session file.' },
      },
      required: ['prompt'],
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'pod_task',
    title: 'Inspect, Read, Follow Up, or Cancel Task',
    description: 'Queries async task progress ("status"), reads results or paginated full output ("result"), sends a multi-turn follow-up on the task thread ("followup", defaulting strictly to readonly unless write_policy="workspace_write" is explicitly passed for Codex), appends instructions for one automatic next turn ("queue_followup"), or cancels running processes ("cancel").',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'result', 'followup', 'queue_followup', 'cancel'] },
        task_id: { type: 'string' },
        run_id: { type: 'string', description: 'Optional specific TaskRun ID for paginated full text read.' },
        offset: { type: 'number', description: 'Character offset when reading paginated full output.' },
        prompt: { type: 'string', description: 'Follow-up prompt for followup or queue_followup.' },
        write_policy: {
          type: 'string',
          enum: ['readonly', 'workspace_write'],
          description: 'Optional write policy for followup or queue_followup (always defaults to "readonly"; set "workspace_write" explicitly to continue editing code in the fixed Codex Coder Thread).',
        },
        ...ASYNC_OPTIONS,
        idempotency_key: { type: 'string' },
      },
      required: ['action', 'task_id'],
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'pod_thread',
    title: 'Manage Logical Threads',
    description: 'Creates, lists, or inspects logical Agent Pod Threads and their bound Provider Sessions for the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create'] },
        thread_id: { type: 'string' },
        group_id: { type: 'string', description: 'Optional Group ID when action="create" to open a persistent Group chat thread.' },
        group_slug: { type: 'string', description: 'Optional Group slug (e.g. "@research") when action="create".' },
        bot_id: { type: 'string', description: 'Optional Bot ID when action="create".' },
        bot_slug: { type: 'string', description: 'Optional Bot slug when action="create".' },
        title: { type: 'string' },
        default_cwd: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_bot_manage',
    title: 'Manage Persistent Bots, Protected Memory, Pinned Items, and Inbox',
    description: 'Creates, lists, inspects, and updates persistent Bots (immutable bot_id, SOUL.md, explicit public_summary, admin-granted USER.md narrowing), manages 3-layer write-protected MEMORY.md (append/forget/revisions/undo with human-edit conflict preservation), manages conversation-scoped pinned_items (TODOs/watchlists), and reads/acknowledges Bot Inbox entries. ' + ADVISORS,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'get',
            'create',
            'update',
            'memory_append',
            'memory_forget',
            'memory_revisions',
            'memory_undo',
            'item_list',
            'item_add',
            'item_update',
            'item_complete',
            'item_delete',
            'inbox_list',
            'inbox_mark_read',
            'inbox_ack_all',
            'ask_audit',
          ],
        },
        bot_id: { type: 'string' },
        slug: { type: 'string', description: 'Bot slug such as @investor or @researcher.' },
        rename_slug: { type: 'string' },
        display_name: { type: 'string' },
        provider: { type: 'string', description: 'CLI provider for a persistent Bot. Choose codex (default), antigravity, omp, qoder, codebuddy or opencode.' },
        soul: { type: 'string', description: 'SOUL.md persona & instructions (private to owner).' },
        public_summary: { type: 'string', description: 'Explicit non-sensitive shareable summary visible during cross-Bot pod_bot_ask consultations.' },
        expected_soul_sha256: { type: 'string' },
        visibility: { type: 'string', enum: ['owner_only', 'personal_global'] },
        write_policy_max: {
          type: 'string',
          enum: ['readonly', 'workspace_write'],
          description: 'Maximum write policy ceiling for this Bot (default "readonly"; "workspace_write" is permitted only for Codex-backed Bots).',
        },
        allowed_user_sections: {
          type: 'array',
          items: { type: 'string' },
          description: 'Subset of admin-granted USER.md ## section names visible to this Bot (cannot exceed admin grants; wildcards forbidden).',
        },
        allow_cross_bot_ask: { type: 'boolean' },
        status: { type: 'string' },
        include_archived: { type: 'boolean' },
        fact: { type: 'string', description: 'Learned fact text for memory_append (never modifies ## User Notes).' },
        fact_id: { type: 'string', description: 'Fact ID for memory_forget.' },
        expected_sha256: { type: 'string', description: 'Optimistic MEMORY.md SHA-256 for conflict detection.' },
        source_task_id: { type: 'string', description: 'Optional SUCCEEDED source task ID for provenance verification.' },
        source_run_id: { type: 'string', description: 'Optional SUCCEEDED + verified events_sha256 source run ID.' },
        revision_id: { type: 'string', description: 'Optional latest managed revision ID for memory_undo (init/conflict forbidden).' },
        item_id: { type: 'string' },
        bot_slug: { type: 'string' },
        title: { type: 'string' },
        detail_markdown: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        due_at: { type: 'number' },
        inbox_id: { type: 'string' },
        unread_only: { type: 'boolean' },
        all: { type: 'boolean' },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_bot_ask',
    title: 'Privacy-Preserving Cross-Bot Consultation',
    description: 'Consults a target persistent Bot via an isolated ephemeral read-only turn. Physically withholds SOUL.md, MEMORY.md, and USER.md (injecting only explicit public_summary). Enforces atomic SQLite ancestor-chain cycle detection, MAX_HOPS=3, root budget limits, and bot_ask_audit logging.',
    inputSchema: {
      type: 'object',
      properties: {
        requester_slug: { type: 'string', description: 'Requesting Bot slug/bot_id or "@coordinator" (default "@coordinator").' },
        target_slug: { type: 'string', description: 'Target persistent Bot slug (e.g. "@investor").' },
        target_bot_id: { type: 'string' },
        question: { type: 'string', description: 'Specific scoped question to ask the target Bot.' },
        parent_task_id: { type: 'string', description: 'Optional parent Task ID for authoritative hop/cycle lineage tracking.' },
        cwd: { type: 'string', description: 'Authorized workspace directory.' },
        idempotency_key: { type: 'string' },
        wait_seconds: { type: 'number' },
        timeout_ms: { type: 'number', description: 'Optional per-run timeout in milliseconds (5000..600000; default 180000 = 3 min).' },
      },
      required: ['question'],
    },
  },
  {
    name: 'pod_schedule_manage',
    title: 'Manage scheduled tasks',
    description: 'Schedule isolated read-only Bot or Group tasks. Create with name, prompt, cwd, target and schedule_kind plus interval_ms, cron_expr or run_at. Use checks_list for authorized prechecks. Other actions except list require schedule_id.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: SCHEDULE_ACTIONS },
        schedule_id: { type: 'string' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        target_kind: { type: 'string', enum: ['bot', 'group'] },
        target_slug: { type: 'string' },
        target_bot_id: { type: 'string' },
        target_group_id: { type: 'string' },
        mode: { type: 'string', enum: ['single', 'independent', 'lead', 'debate'] },
        schedule_kind: { type: 'string', enum: ['interval', 'cron', 'once'] },
        interval_ms: { type: 'integer' },
        cron_expr: { type: 'string' },
        run_at: { type: 'integer', description: 'Unix time in milliseconds' },
        catchup_policy: { type: 'string', enum: ['latest_only', 'skip'] },
        catchup_grace_ms: { type: 'integer' },
        max_runs_per_hour: { type: 'integer', minimum: 1, maximum: 60 },
        check_id: { type: ['string', 'null'], description: 'Set to null to remove a precheck.' },
        check_name: { type: 'string' },
        delivery_channel: { type: 'string', enum: ['inbox_only', 'conversation_notify'] },
        delivery_conversation_id: { type: 'string' },
        include_archived: { type: 'boolean' },
        include_revoked: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_group_manage',
    title: 'Manage Persistent Bot Groups, Charter (RULES.md), and Shared Group Memory',
    description: 'Creates, lists, inspects, and updates persistent Bot Groups (immutable group_id, member roster keyed by bot_id, RULES.md charter, default collaboration mode, routing policy, and max_rounds/max_auto_turns limits) and manages 3-layer protected Group MEMORY.md (append/forget/revisions/undo with conflict preservation).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'get',
            'create',
            'update',
            'add_member',
            'remove_member',
            'memory_append',
            'memory_forget',
            'memory_revisions',
            'memory_undo',
          ],
        },
        group_id: { type: 'string' },
        slug: { type: 'string', description: 'Group slug such as @research or @personal_team.' },
        rename_slug: { type: 'string' },
        display_name: { type: 'string' },
        status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED'] },
        visibility: { type: 'string', enum: ['owner_only', 'personal_global'] },
        default_mode: { type: 'string', enum: ['independent', 'lead', 'debate', 'conversation'] },
        routing_policy: { type: 'string', enum: ['mention', 'lead', 'broadcast', 'passive'] },
        lead_bot: { type: 'string', description: 'Lead Bot ID or slug (empty string clears lead).' },
        rules: { type: 'string', description: 'Group charter RULES.md markdown content.' },
        expected_rules_sha256: { type: 'string' },
        max_rounds: { type: 'number', description: 'Default debate round cap (1..4).' },
        max_auto_turns: { type: 'number', description: 'Max Bot-to-Bot @mention auto-relay turns per user message (0..6, default 3).' },
        members: {
          type: 'array',
          description: 'Optional initial Bot members (slugs/bot_ids or {bot_slug, role, response_policy}) when action="create".',
        },
        bot_id: { type: 'string' },
        bot_slug: { type: 'string' },
        role: { type: 'string', enum: ['lead', 'member'] },
        response_policy: { type: 'string', enum: ['default', 'mention', 'passive'] },
        include_archived: { type: 'boolean' },
        fact: { type: 'string', description: 'Learned decision fact for group memory_append.' },
        fact_id: { type: 'string', description: 'Fact ID for group memory_forget.' },
        expected_sha256: { type: 'string' },
        source_task_id: { type: 'string' },
        source_run_id: { type: 'string' },
        revision_id: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_send',
    title: 'Send Message in Continuous Group or Bot Thread Chat',
    description: 'Sends a message into a Group or Bot logical Thread in continuous chat ("conversation") mode. Supports explicit @bot_slug / @all mentions, reply_to_message_id, 4-tier routing (mention/lead/broadcast/passive), stateful per-Bot session continuity with incremental peer message digests, and hard-bounded Bot-to-Bot @mention auto-relay (max_auto_turns).',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Target Group ID (optional if thread_id is provided).' },
        group_slug: { type: 'string', description: 'Target Group slug such as "@research" (optional if thread_id is provided).' },
        thread_id: { type: 'string', description: 'Existing Group or Bot Thread ID to continue.' },
        message: { type: 'string', description: 'Message content (supports @bot_slug and @all routing mentions).' },
        reply_to_message_id: { type: 'string', description: 'Optional message_id within the same Thread being replied to.' },
        routing_override: { type: 'string', enum: ['mention', 'lead', 'broadcast', 'passive'] },
        max_auto_turns: { type: 'number', description: 'Optional override (0..6) capping Bot-to-Bot @mention auto-relay turns.' },
        cwd: { type: 'string', description: 'Authorized workspace directory for read-only inspection.' },
        title: { type: 'string', description: 'Optional title when opening a new Group Thread.' },
        idempotency_key: { type: 'string', description: 'Optional client idempotency key.' },
        ...ASYNC_OPTIONS,
      },
      required: ['message'],
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'pod_workbench',
    title: 'Agent Pod Workbench (Read-Only View)',
    description: 'Opens the strictly read-only Agent Pod Workbench in the right-hand Aux Pane or Global view showing conversation-scoped tasks, threads, Bot metadata, pinned items, and inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['overview'] },
      },
    },
    _meta: {
      ui: { resourceUri: WORKBENCH_URI, visibility: ['model', 'app'] },
    },
  },
  // App-only tools: STRICTLY READ-ONLY observability (zero write/cancel endpoints!)
  {
    name: 'pod_app_poll_task',
    title: 'Poll Task Snapshot (App Only, Read-Only)',
    description: 'Internal read-only MCP App tool to poll task progress within its authorized conversation.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, ui_read_token: { type: 'string' } },
      required: ['task_id', 'ui_read_token'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_read_page',
    title: 'Read Run Output Page (App Only, Read-Only)',
    description: 'Internal read-only MCP App tool to paginate large outputs safely below 1 MiB.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        ui_read_token: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['run_id', 'ui_read_token'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_overview',
    title: 'Workbench Overview (App Only, Read-Only)',
    description: 'Internal read-only MCP App tool to refresh conversation-scoped workbench overview.',
    inputSchema: {
      type: 'object',
      properties: { ui_read_token: { type: 'string' } },
      required: ['ui_read_token'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function stripUiTokensForModel(val) {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(stripUiTokensForModel);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === 'ui_read_token') continue;
    out[k] = stripUiTokensForModel(v);
  }
  return out;
}

export function sanitizeJsonRpcId(id) {
  if (id === null || id === undefined) return { valid: true, id: null };
  if (typeof id === 'number' && Number.isFinite(id)) return { valid: true, id };
  if (typeof id === 'string' && Buffer.byteLength(id, 'utf8') <= MAX_JSONRPC_ID_BYTES) {
    return { valid: true, id };
  }
  return { valid: false, id: null };
}

function buildBoundedToolResult(data, isAppOnly) {
  const modelSafe = isAppOnly ? { ok: true } : stripUiTokensForModel(data);
  let text = JSON.stringify(modelSafe, null, 2);
  let structured = data;

  const measure = () =>
    Buffer.byteLength(text, 'utf8') + Buffer.byteLength(JSON.stringify(structured), 'utf8');

  if (measure() > MAX_CALL_TOOL_RESULT_BYTES) {
    text = truncateUtf8ByBytes(text, 240 * 1024).text + '\n... [truncated for MCP 1 MiB safety budget]';
    if (measure() > MAX_CALL_TOOL_RESULT_BYTES && structured && typeof structured === 'object') {
      if (Array.isArray(structured.runs)) {
        structured = {
          ...structured,
          runs: structured.runs.map((r) => ({
            ...r,
            result_preview: truncateUtf8ByBytes(r.result_preview || '', 12 * 1024).text,
            has_more: true,
          })),
        };
      }
      if (typeof structured.chunk === 'string') {
        const c = truncateUtf8ByBytes(structured.chunk, 128 * 1024);
        structured = {
          ...structured,
          chunk: c.text,
          next_offset: (structured.offset || 0) + c.text.length,
        };
      }
    }
  }

  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
  };
}

/**
 * Pure wire-level JSON-RPC serializer guaranteeing:
 * 1) Total UTF-8 bytes INCLUDING trailing `\n` NEVER exceeds `maxBytes` (default 900 KiB).
 * 2) JSON-RPC protocol `error` frames retain `error` shape when truncated (never silently turned into `result`).
 * 3) Degraded fallback frames are re-verified against `maxBytes` with an absolute tiny static fallback.
 */
export function serializeBoundedJsonRpc(obj, maxBytes = MAX_SERIALIZED_JSONRPC_BYTES) {
  const safeIdCheck = sanitizeJsonRpcId(obj?.id);
  const safeId = safeIdCheck.id;
  const normalized = { ...obj, jsonrpc: '2.0', id: safeId };

  let wire = JSON.stringify(normalized) + '\n';
  if (Buffer.byteLength(wire, 'utf8') <= maxBytes) {
    return wire;
  }

  if (normalized.error && typeof normalized.error === 'object') {
    const code = typeof normalized.error.code === 'number' ? normalized.error.code : -32603;
    const msg = truncateUtf8ByBytes(String(normalized.error.message || 'Internal error'), 4096).text;
    wire = JSON.stringify({ jsonrpc: '2.0', id: safeId, error: { code, message: msg } }) + '\n';
    if (Buffer.byteLength(wire, 'utf8') <= maxBytes) {
      return wire;
    }
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message: 'Error truncated' } }) + '\n';
  }

  const rawTaskId = obj?.result?.structuredContent?.task_id;
  const rawStatus = obj?.result?.structuredContent?.status;
  const fallbackPayload = {
    truncated_by_wire_cap: true,
    task_id: typeof rawTaskId === 'string' ? truncateUtf8ByBytes(rawTaskId, 64).text : null,
    status: typeof rawStatus === 'string' ? truncateUtf8ByBytes(rawStatus, 32).text : null,
    notice: 'Response exceeded 900 KiB MCP wire safety cap; fetch paginated chunks via pod_task(action="result", run_id=..., offset=...).',
  };
  wire =
    JSON.stringify({
      jsonrpc: '2.0',
      id: safeId,
      result: {
        isError: Boolean(obj?.result?.isError),
        content: [{ type: 'text', text: JSON.stringify(fallbackPayload) }],
        structuredContent: fallbackPayload,
      },
    }) + '\n';
  if (Buffer.byteLength(wire, 'utf8') <= maxBytes) {
    return wire;
  }

  // Absolute mathematical floor (< 180 bytes)
  return (
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      result: {
        isError: true,
        content: [{ type: 'text', text: '{"truncated_by_wire_cap":true}' }],
        structuredContent: { truncated_by_wire_cap: true },
      },
    }) + '\n'
  );
}

function sendJsonRpc(obj) {
  process.stdout.write(serializeBoundedJsonRpc(obj));
}

async function handleToolCall(name, args) {
  switch (name) {
    case 'pod_agents':
      return await hubClient.call('list_agents', {});

    case 'pod_submit':
      return await hubClient.call('submit_task', args);

    case 'pod_task': {
      const action = args.action;
      if (action === 'cancel') {
        return await hubClient.call('cancel_task', args);
      }
      if (action === 'queue_followup') return await hubClient.call('queue_followup_task', args);
      if (action === 'followup') {
        return await hubClient.call('followup_task', args);
      }
      return await hubClient.call('read_task', args);
    }

    case 'pod_thread': {
      if (args.action === 'create') {
        return await hubClient.call('create_thread', args);
      }
      if (args.action === 'get') {
        return await hubClient.call('read_thread', args);
      }
      return await hubClient.call('list_threads', args);
    }

    case 'pod_bot_manage': {
      const actionMap = {
        list: 'bot_list',
        get: 'bot_get',
        create: 'bot_create',
        update: 'bot_update',
        memory_append: 'bot_memory_append',
        memory_forget: 'bot_memory_forget',
        memory_revisions: 'bot_memory_revisions',
        memory_undo: 'bot_memory_undo',
        item_list: 'item_list',
        item_add: 'item_add',
        item_update: 'item_update',
        item_complete: 'item_update',
        item_delete: 'item_delete',
        inbox_list: 'inbox_list',
        inbox_mark_read: 'inbox_mark_read',
        inbox_ack_all: 'inbox_mark_read',
        ask_audit: 'bot_ask_audit_list',
      };
      const rpcMethod = actionMap[args.action];
      if (!rpcMethod) throw new Error(`Unsupported pod_bot_manage action: ${args.action}`);
      // Pass untouched args so Hub verifies exact Hook args_sha256!
      return await hubClient.call(rpcMethod, args);
    }

    case 'pod_bot_ask':
      return await hubClient.call('bot_ask', args);

    case 'pod_schedule_manage': {
      if (!SCHEDULE_ACTIONS.includes(args.action)) throw new Error(`Unsupported pod_schedule_manage action: ${args.action}`);
      const method = args.action === 'checks_list' ? 'check_list' : `schedule_${args.action}`;
      return await hubClient.call(method, args);
    }

    case 'pod_group_manage': {
      const actionMap = {
        list: 'group_list',
        get: 'group_get',
        create: 'group_create',
        update: 'group_update',
        add_member: 'group_add_member',
        remove_member: 'group_remove_member',
        memory_append: 'group_memory_append',
        memory_forget: 'group_memory_forget',
        memory_revisions: 'group_memory_revisions',
        memory_undo: 'group_memory_undo',
      };
      const rpcMethod = actionMap[args.action];
      if (!rpcMethod) throw new Error(`Unsupported pod_group_manage action: ${args.action}`);
      return await hubClient.call(rpcMethod, args);
    }

    case 'pod_send':
      return await hubClient.call('group_send', args);

    case 'pod_workbench': {
      const action = args.action || 'overview';
      if (action !== 'overview') {
        throw Object.assign(
          new Error(`pod_workbench is strictly read-only ("overview"); use pod_bot_manage for "${action}"`),
          { code: 'INVALID_PARAMS' }
        );
      }
      return await hubClient.call('workbench_overview', args);
    }

    case 'pod_app_poll_task':
      return await hubClient.call('get_task_ui', {
        task_id: args.task_id,
        ui_read_token: args.ui_read_token,
      });

    case 'pod_app_read_page':
      return await hubClient.call('get_run_page_ui', {
        run_id: args.run_id,
        ui_read_token: args.ui_read_token,
        offset: args.offset || 0,
        limit: args.limit || 16000,
      });

    case 'pod_app_overview':
      return await hubClient.call('workbench_overview_ui', {
        ui_read_token: args.ui_read_token,
      });

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

function startStdioServer() {
  process.stdout.on('error', () => process.exit(0));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inFlight = 0;
  let stdinClosed = false;
  const maybeExit = () => {
    if (stdinClosed && inFlight === 0) process.exit(0);
  };
  rl.on('close', () => {
    stdinClosed = true;
    maybeExit();
  });

  rl.on('line', async (line) => {
    inFlight += 1;
    try {
      if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return;
    }

    if (!('id' in msg)) {
      return;
    }

    const idCheck = sanitizeJsonRpcId(msg.id);
    if (!idCheck.valid) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC id (must be null, finite number, or string <= 128 UTF-8 bytes)' },
      });
      return;
    }

    if (msg.method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: idCheck.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'agent-pod-hub', version: '0.1.3' },
        },
      });
      return;
    }

    if (msg.method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id: idCheck.id, result: { tools: TOOLS } });
      return;
    }

    if (msg.method === 'resources/list') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: idCheck.id,
        result: {
          resources: [
            {
              uri: TASK_CARD_URI,
              name: 'Agent Pod Task Execution Card',
              mimeType: 'text/html;profile=mcp-app',
              _meta: { ui: { prefersBorder: true } },
            },
            {
              uri: WORKBENCH_URI,
              name: 'Agent Pod Workbench',
              mimeType: 'text/html;profile=mcp-app',
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
      return;
    }

    if (msg.method === 'resources/read') {
      const uri = msg.params?.uri;
      if (uri !== TASK_CARD_URI && uri !== WORKBENCH_URI) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id: idCheck.id,
          error: { code: -32602, message: `Unknown UI resource URI: ${uri}` },
        });
        return;
      }
      const html = uri === WORKBENCH_URI ? renderWorkbenchHtml() : renderTaskCardHtml();
      sendJsonRpc({
        jsonrpc: '2.0',
        id: idCheck.id,
        result: {
          contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html }],
        },
      });
      return;
    }

    if (msg.method === 'tools/call') {
      const toolName = String(msg.params?.name || '');
      const isAppOnly = toolName.startsWith('pod_app_');
      try {
        const data = await handleToolCall(toolName, msg.params?.arguments || {});
        sendJsonRpc({
          jsonrpc: '2.0',
          id: idCheck.id,
          result: buildBoundedToolResult(data, isAppOnly),
        });
      } catch (err) {
        const errMsg = truncateUtf8ByBytes(String(err?.message || err), 16 * 1024).text;
        const errPayload = {
          error: errMsg,
          code: String(err?.code || 'TOOL_ERROR').slice(0, 80),
        };
        sendJsonRpc({
          jsonrpc: '2.0',
          id: idCheck.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }],
            structuredContent: errPayload,
          },
        });
      }
      return;
    }

      sendJsonRpc({
        jsonrpc: '2.0',
        id: idCheck.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
    } finally {
      inFlight -= 1;
      maybeExit();
    }
  });
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  startStdioServer();
}
