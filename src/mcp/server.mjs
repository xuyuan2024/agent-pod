import readline from 'node:readline';
import { HubRpcClient } from './client.mjs';
import { truncateUtf8ByBytes } from '../core/hub.mjs';
import { TASK_CARD_URI, renderTaskCardHtml } from './ui/task_card.mjs';
import { WORKBENCH_URI, renderWorkbenchHtml } from './ui/workbench.mjs';

const MAX_CALL_TOOL_RESULT_BYTES = 700 * 1024;
const MAX_SERIALIZED_JSONRPC_BYTES = 900 * 1024; // Hard final wire limit strictly below 1 MiB MCP Apps cap!
const hubClient = new HubRpcClient({ role: 'mcp' });

const TOOLS = [
  {
    name: 'pod_agents',
    title: 'List Agent Pod Engines',
    description: 'Lists local CLI engines (e.g. codex) with their verified Seatbelt read/write isolation mode, native session storage status, and capabilities.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'pod_submit',
    title: 'Submit Async Consultation or Advisor Task',
    description: 'Submits a read-only consultation or code/architecture review to external advisor(s) (default ["@codex"]). Uses bounded fast-wait (default 45s, max 90s) and returns task_id immediately if still running.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Self-contained review or consultation question.' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisor Bot slugs to consult (default: ["@codex"]).',
        },
        mode: {
          type: 'string',
          enum: ['independent', 'single'],
          description: '"independent" starts a clean isolated session for unbiased audit; "single" continues or starts a stateful Thread session.',
        },
        thread_id: { type: 'string', description: 'Optional logical Thread ID to continue.' },
        title: { type: 'string', description: 'Optional short title when creating a new Thread.' },
        cwd: { type: 'string', description: 'Absolute workspace directory for read-only inspection.' },
        idempotency_key: { type: 'string', description: 'Optional client idempotency key preventing duplicate runs.' },
        wait_seconds: { type: 'number', description: 'Seconds to wait inline before returning RUNNING (0..90, default 45).' },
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
    description: 'Queries async task progress ("status"), reads results or paginated full output ("result"), sends a multi-turn follow-up on the task thread ("followup"), or cancels running processes ("cancel").',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'result', 'followup', 'cancel'] },
        task_id: { type: 'string' },
        run_id: { type: 'string', description: 'Optional specific TaskRun ID for paginated full text read.' },
        offset: { type: 'number', description: 'Character offset when reading paginated full output.' },
        prompt: { type: 'string', description: 'Follow-up prompt when action="followup".' },
        wait_seconds: { type: 'number', description: 'Optional wait time in seconds (0..90) when polling status/result or followup.' },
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
        title: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_workbench',
    title: 'Agent Pod Workbench',
    description: 'Opens the Agent Pod Workbench in the right-hand Aux Pane or Global view and returns conversation-scoped Hub, task, inbox, and thread summary.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: WORKBENCH_URI, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Agent Pod' },
          { type: 'global', title: 'Agent Pod' },
        ],
      },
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
 * Final wire-level JSON-RPC serializer enforcing a hard < 900 KiB ceiling across ALL responses
 * (including normal results, resources, and error payloads!).
 */
function sendJsonRpc(obj) {
  let serialized = JSON.stringify(obj);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SERIALIZED_JSONRPC_BYTES) {
    const fallbackPayload = {
      truncated_by_wire_cap: true,
      task_id: obj?.result?.structuredContent?.task_id || null,
      status: obj?.result?.structuredContent?.status || null,
      notice: 'Response exceeded 900 KiB MCP wire safety cap; fetch paginated chunks via pod_task(action="result", run_id=..., offset=...).',
    };
    serialized = JSON.stringify({
      jsonrpc: '2.0',
      id: obj?.id ?? null,
      result: {
        isError: Boolean(obj?.result?.isError),
        content: [{ type: 'text', text: JSON.stringify(fallbackPayload, null, 2) }],
        structuredContent: fallbackPayload,
      },
    });
  }
  process.stdout.write(serialized + '\n');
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

    case 'pod_workbench':
      return await hubClient.call('workbench_overview', args);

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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'agent-pod-hub', version: '0.1.2' },
      },
    });
    return;
  }

  if (!('id' in msg)) {
    return;
  }

  if (msg.method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === 'resources/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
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
        id: msg.id,
        error: { code: -32602, message: `Unknown UI resource URI: ${uri}` },
      });
      return;
    }
    const html = uri === WORKBENCH_URI ? renderWorkbenchHtml() : renderTaskCardHtml();
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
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
        id: msg.id,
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
        id: msg.id,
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
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
});
