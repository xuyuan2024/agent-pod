import readline from 'node:readline';
import { HubRpcClient } from './client.mjs';
import { truncateUtf8ByBytes } from '../core/hub.mjs';
import { TASK_CARD_URI, renderTaskCardHtml } from './ui/task_card.mjs';
import { WORKBENCH_URI, renderWorkbenchHtml } from './ui/workbench.mjs';

const MAX_CALL_TOOL_RESULT_BYTES = 768 * 1024; // Strictly under MCP Apps' 1 MiB persistence cap
const hubClient = new HubRpcClient({ role: 'mcp' });

const TOOLS = [
  {
    name: 'pod_agents',
    title: 'List Agent Pod Engines',
    description: 'Lists local CLI engines (e.g. codex) with their verified isolation mode, native session storage status, and capabilities.',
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
    description: 'Creates, lists, or inspects logical Agent Pod Threads and their bound Provider Sessions.',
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
    description: 'Opens the Agent Pod Workbench in the right-hand Aux Pane or Global view and returns current Hub, task, inbox, and thread summary.',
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
  // App-only tools (hidden from LLM tool list; cancel requires per-task HMAC capability token!)
  {
    name: 'pod_app_poll_task',
    title: 'Poll Task Snapshot (App Only)',
    description: 'Internal MCP App tool to poll task progress.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_read_page',
    title: 'Read Run Output Page (App Only)',
    description: 'Internal MCP App tool to paginate large outputs safely below 1 MiB.',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
      required: ['run_id'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_cancel_task',
    title: 'Cancel Task (App Only)',
    description: 'Internal MCP App tool to cancel an active task using its HMAC UI capability token.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        ui_cancel_token: { type: 'string' },
      },
      required: ['task_id', 'ui_cancel_token'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_overview',
    title: 'Workbench Overview (App Only)',
    description: 'Internal MCP App tool to load workbench overview.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function stripUiSecretsForModel(val) {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(stripUiSecretsForModel);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === 'ui_cancel_token') continue;
    out[k] = stripUiSecretsForModel(v);
  }
  return out;
}

function buildBoundedToolResult(data, isAppOnly) {
  const modelSafe = isAppOnly ? { ok: true } : stripUiSecretsForModel(data);
  let text = JSON.stringify(modelSafe, null, 2);
  let structured = data;

  const totalBytes = () =>
    Buffer.byteLength(text, 'utf8') + Buffer.byteLength(JSON.stringify(structured), 'utf8');

  if (totalBytes() > MAX_CALL_TOOL_RESULT_BYTES) {
    text = truncateUtf8ByBytes(text, 256 * 1024).text + '\n... [truncated for MCP 1 MiB safety budget]';
    if (totalBytes() > MAX_CALL_TOOL_RESULT_BYTES && structured && typeof structured === 'object') {
      // Further trim previews if structuredContent itself is unusually large
      if (Array.isArray(structured.runs)) {
        structured = {
          ...structured,
          runs: structured.runs.map((r) => ({
            ...r,
            result_preview: truncateUtf8ByBytes(r.result_preview || '', 16 * 1024).text,
            has_more: true,
          })),
        };
      }
    }
  }

  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
  };
}

function sendJsonRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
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
      if (action === 'result' && args.run_id) {
        return await hubClient.call('get_run_page', {
          run_id: args.run_id,
          offset: args.offset || 0,
          limit: 24000,
        });
      }
      return await hubClient.call('get_task', {
        task_id: args.task_id,
        wait_seconds: args.wait_seconds || 0,
        preview_chars: action === 'result' ? 16000 : 3000,
      });
    }

    case 'pod_thread': {
      if (args.action === 'create') {
        return await hubClient.call('create_thread', args);
      }
      if (args.action === 'get') {
        return await hubClient.call('get_thread', {
          thread_id: args.thread_id,
          limit: args.limit || 30,
          offset: args.offset || 0,
        });
      }
      return await hubClient.call('list_threads', { limit: args.limit || 20 });
    }

    case 'pod_workbench':
    case 'pod_app_overview':
      return await hubClient.call('workbench_overview', {});

    case 'pod_app_poll_task':
      return await hubClient.call('get_task', { task_id: args.task_id, preview_chars: 3000 });

    case 'pod_app_read_page':
      return await hubClient.call('get_run_page', {
        run_id: args.run_id,
        offset: args.offset || 0,
        limit: args.limit || 16000,
      });

    case 'pod_app_cancel_task':
      return await hubClient.call('cancel_task_ui', {
        task_id: args.task_id,
        ui_cancel_token: args.ui_cancel_token,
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
        serverInfo: { name: 'agent-pod-hub', version: '0.1.1' },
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
      const errPayload = {
        error: String(err?.message || err),
        code: err?.code || 'TOOL_ERROR',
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
