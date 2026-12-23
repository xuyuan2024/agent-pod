import { mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSafeWorkspaceCwd } from '../../src/core/config.mjs';
import { canonicalPath, isSubpathOrEqual } from '../../src/core/platform.mjs';
import { HubRpcClient } from '../../src/mcp/client.mjs';

const active = task => ['RUNNING', 'QUEUED', 'SPAWNING', 'RECOVERING'].includes(task.status);
const background = { wait_seconds: 0, notify_on_complete: false, write_policy: 'readonly' };

export function getUiVersion() {
  return ['index.html', 'styles.css', 'app.js']
    .map(file => statSync(new URL(file, import.meta.url)).mtimeMs).join('-');
}

function requireParam(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'INVALID_PARAMS' });
}

export function createStudioApi({ dataDir, defaultCwd } = {}) {
  const client = new HubRpcClient({ dataDir, role: 'admin' });
  const call = client.call.bind(client);

  function safeDir(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) return;
    try {
      const cwd = validateSafeWorkspaceCwd(path, client.paths);
      const gemini = canonicalPath(join(homedir(), '.gemini'));
      if (isSubpathOrEqual(canonicalPath(path), gemini) || isSubpathOrEqual(canonicalPath(cwd), gemini)) return;
      if (statSync(cwd).isDirectory()) return cwd;
    } catch { /* Missing or protected workspace. Try the next candidate. */ }
  }

  async function resolveWorkspaceCwd(requestedCwd, hostWorkspaceUri, trusted) {
    const requested = safeDir(requestedCwd);
    if (requested) return requested;
    if (hostWorkspaceUri?.startsWith?.('file://')) {
      try {
        const normalizedUri = hostWorkspaceUri.replace(/^file:\/\/\/([a-zA-Z])%3[aA](?=\/|$)/, 'file:///$1:');
        const host = safeDir(fileURLToPath(normalizedUri));
        if (host) return host;
      } catch { /* Ignore malformed host URIs. */ }
    }
    const fallback = safeDir(defaultCwd);
    if (fallback) return fallback;
    for (const root of trusted ?? (await call('list_trusted_workspaces')).trusted_workspaces) {
      const cwd = safeDir(root);
      if (cwd) return cwd;
    }
    const scratch = join(canonicalPath(tmpdir()), 'agent-pod-studio-workspace');
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const resolved = safeDir(scratch);
    requireParam(Boolean(resolved), 'Unsafe Studio scratch directory');
    return resolved;
  }

  async function state(params) {
    const parts = await Promise.all([
      call('list_agents'), call('bot_list'), call('group_list'), call('list_threads', { limit: 80 }),
      call('list_tasks', { limit: 40 }), call('inbox_list', { limit: 50, notifications_only: true }),
      call('item_list', { status: 'ALL', limit: 100 }), call('schedule_list', { limit: 50 }),
      call('list_trusted_workspaces'),
    ]);
    const { agents, bots, groups, threads, tasks, inbox, items, schedules, trusted_workspaces } = Object.assign({}, ...parts);
    return {
      ui_version: getUiVersion(),
      agents, bots, groups, threads, tasks, inbox, items, schedules, trusted_workspaces,
      default_cwd: await resolveWorkspaceCwd(params.cwd, params.host_workspace_uri, trusted_workspaces),
      running_tasks: tasks.filter(active),
      unread_inbox_count: inbox.filter(i => i.unread).length,
      open_items_count: items.filter(i => i.status === 'OPEN').length,
    };
  }

  async function thread({ thread_id }) {
    requireParam(thread_id, 'thread_id required');
    const [page, recent] = await Promise.all([
      call('read_thread', { thread_id, limit: 50 }), call('list_tasks', { limit: 50 }),
    ]);
    const { thread, messages, provider_sessions } = page;
    let offset = page.next_offset;
    while (offset != null) {
      const more = await call('read_thread', { thread_id, limit: 50, offset });
      messages.push(...more.messages);
      offset = more.next_offset;
    }
    return { thread, messages, provider_sessions, tasks: recent.tasks.filter(t => t.thread_id === thread_id) };
  }

  async function chat(p) {
    const { target_kind, target_slug, group_id, thread_id, message, mode = 'conversation' } = p;
    const bot = target_kind === 'bot';
    requireParam(bot ? target_slug : target_kind === 'group' && (group_id || target_slug), 'Missing chat target');
    requireParam(typeof message === 'string' && message.trim(), 'message required');
    requireParam(bot || ['conversation', 'independent', 'lead', 'debate'].includes(mode), 'Invalid Group mode');
    if (thread_id && (bot || mode === 'conversation')) {
      for (const status of ['RUNNING', 'QUEUED', 'RECOVERING']) {
        const { tasks } = await call('list_tasks', { status, limit: 50 });
        const current = tasks.find(t => t.thread_id === thread_id);
        if (current) return call('queue_followup_task', { ...background, task_id: current.task_id, prompt: message });
      }
    }
    const cwd = await resolveWorkspaceCwd(p.cwd, p.host_workspace_uri);
    const base = { ...background, thread_id, cwd };
    if (bot) return call('submit_task', { ...base, mode: 'single', members: [target_slug], prompt: message });
    const group = { ...base, group_id, group_slug: target_slug };
    return mode === 'conversation'
      ? call('group_send', { ...group, message, routing_override: p.routing_override })
      : call('submit_task', { ...group, mode, max_rounds: p.max_rounds, prompt: message });
  }

  const actions = (prefix, allowed) => ({ action, ...params }) => {
    requireParam(allowed.includes(action), 'Unsupported action');
    if (action === 'create') params.visibility ??= 'personal_global';
    // Studio owns the RPC context. Never forward a client-supplied conversation or origin.
    delete params.caller_conversation_id;
    delete params.origin;
    return call(prefix + '_' + action, params);
  };
  const memory = ['append', 'forget', 'undo'];
  const routes = {
    'GET /api/state': state,
    'GET /api/thread': thread,
    'GET /api/bot': ({ slug, bot_id }) => call('bot_get', { slug, bot_id }),
    'GET /api/group': async ({ slug, group_id }) => {
      const detail = await call('group_get', { slug, group_id });
      return { ...detail, members: detail.group.members };
    },
    'POST /api/chat/send': chat,
    'POST /api/task/cancel': ({ task_id }) => call('cancel_task', { task_id }),
    'POST /api/bot/save': actions('bot', ['create', 'update']),
    'POST /api/bot/memory': actions('bot_memory', memory),
    'POST /api/group/save': actions('group', ['create', 'update', 'add_member', 'remove_member']),
    'POST /api/group/memory': actions('group_memory', memory),
    'POST /api/item': actions('item', ['add', 'update', 'delete']),
    'POST /api/inbox/read': ({ inbox_id, ack_all }) => call('inbox_mark_read', { inbox_id, all: ack_all === true }),
    'POST /api/schedule/action': actions('schedule', ['run_now', 'pause', 'resume']),
  };

  async function handle(method, path, params = {}) {
    const route = routes[method + ' ' + path];
    if (!route) return { ok: false, code: 'NOT_FOUND', error: 'Unknown Studio route' };
    try {
      requireParam(params && typeof params === 'object' && !Array.isArray(params), 'Expected a JSON object');
      return { ok: true, ...await route(params) };
    } catch (err) {
      return { ok: false, code: err.code || 'HUB_ERROR', error: err.message };
    }
  }
  return { handle, routes: Object.keys(routes), resolveWorkspaceCwd };
}
