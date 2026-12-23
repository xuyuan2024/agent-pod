'use strict';

const apiFetch = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
const $ = selector => document.querySelector(selector);
const panel = $('#panel'), draft = $('#draft'), timeline = $('#timeline'), picker = $('#threads');
const routes = { mention: '提及触发', lead: '组长接收', broadcast: '全员广播', passive: '仅记录' };
const priorities = { normal: '普通', high: '高', urgent: '紧急', low: '低' };
const engines = { antigravity: 'Antigravity', codex: 'Codex', qoder: 'Qoder', codebuddy: 'CodeBuddy', omp: 'OMP', opencode: 'OpenCode' };
const tools = { todo: 'TODO', inbox: '收件箱', schedules: '定时任务' };
const active = t => ['RUNNING', 'QUEUED', 'SPAWNING', 'RECOVERING'].includes(t.status);
const stamp = ms => new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const label = target => target.display_name || target.slug;
const key = target => target.group_id || target.bot_id || target.slug;
const identity = target => target.group_id ? { group_id: target.group_id } : { bot_id: target.bot_id };
const drafts = new Map(), selectedThreads = new Map();
let seenUiVersion = '';
let state, target, tool, threadId = '', conversation, hostUri = '', workspace = '';
let pollTimer, toastTimer, revision = 0, selection = 0, sending = false, messageKey = '', listKey = '';

// Host colors may be hex, rgb or CSS color functions. Sample the computed color.
const root = document.documentElement;
const scheme = matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  const style = getComputedStyle(root);
  const ctx = document.createElement('canvas').getContext('2d');
  function lightness(name) {
    const raw = style.getPropertyValue(name).trim();
    const value = CSS.supports('color', raw) ? raw : 'hsl(' + raw + ')';
    if (!raw || !CSS.supports('color', value)) return null;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return .213 * r + .715 * g + .072 * b;
  }
  const bg = lightness('--background'), fg = lightness('--foreground');
  const dark = bg == null ? (fg == null ? scheme.matches : fg > 128) : bg < (fg ?? 128);
  root.dataset.theme = dark ? 'dark' : 'light';
}
syncTheme();
scheme.addEventListener('change', syncTheme);
new MutationObserver(syncTheme).observe(root, { attributes: true, attributeFilter: ['class', 'style'] });

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function box(cls, ...nodes) {
  const div = el('div', null, cls);
  div.append(...nodes);
  return div;
}
const row = (...nodes) => box('row', ...nodes);
const tag = text => el('span', text, 'tag');
function toast(text, error = false) {
  const node = $('#toast');
  (panel.open ? panel : document.body).append(node);
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, error ? 6000 : 2600);
}
function action(node, fn, event = 'click') {
  node.addEventListener(event, async e => {
    e.preventDefault();
    const control = event === 'submit' ? e.submitter : node;
    if (control?.disabled) return;
    if (control) control.disabled = true;
    try { await fn(); }
    catch (err) { toast(err.message, true); }
    finally { if (control) control.disabled = false; }
  });
  return node;
}
function button(text, fn, cls) {
  const btn = el('button', text, cls);
  btn.type = 'button';
  return action(btn, fn);
}
function options(select, choices, value) {
  const entries = Object.entries(choices);
  if (select.dataset.options !== JSON.stringify(entries)) {
    select.replaceChildren(...entries.map(([v, title]) => new Option(title, v)));
    select.dataset.options = JSON.stringify(entries);
  }
  if (value != null) select.value = value;
  return select;
}
const select = (choices, value) => options(el('select'), choices, value);
async function request(path, data) {
  const res = await apiFetch(path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await res.json();
  if (!result.ok) throw new Error(result.error || result.code || '请求失败');
  if (result.ui_version) {
    if (seenUiVersion && seenUiVersion !== result.ui_version) location.reload();
    seenUiVersion = result.ui_version;
  }
  return result;
}
async function mutate(path, data) {
  const result = await request('/api/' + path, data);
  if (result.status === 'CONFLICT_PRESERVED') throw new Error('文件已更改，请重新打开资料后再试');
  await refresh();
  return result;
}

const hidden = () => document.hidden || !window.innerWidth || !window.innerHeight;
const busy = () => conversation?.tasks.some(active) || state?.running_tasks.some(t => t.thread_id === threadId);
function schedulePoll() {
  clearTimeout(pollTimer);
  if (!hidden()) pollTimer = setTimeout(refresh, state?.running_tasks.length || busy() ? 1800 : 6000);
}
async function refresh() {
  clearTimeout(pollTimer);
  const seq = ++revision;
  if (hidden()) return;
  try {
    const query = hostUri ? '?' + new URLSearchParams({ host_workspace_uri: hostUri }) : '';
    const data = await request('/api/state' + query);
    if (seq !== revision) return;
    state = data;
    state.engines = state.agents.map(a => ({
      slug: '@' + a.agent_id, provider: a.agent_id, display_name: engines[a.agent_id] || a.agent_id,
    }));
    state.targets = [...state.bots, ...state.engines, ...state.groups];
    if (!tool && !target) {
      const first = state.targets.find(online) || state.targets[0];
      if (first) choose(first);
    }
    if (target) target = state.targets.find(t => key(t) === key(target)) || target;
    $('#loading').hidden = true;
    $('#connection').textContent = state.running_tasks.length ? '运行中 · ' + state.running_tasks.length : 'Hub 已连接';
    renderNav();
    if (tool) return renderTools();
    if (!target) return;
    renderHeader();
    const detail = threadId ? await request('/api/thread?' + new URLSearchParams({ thread_id: threadId })) : null;
    if (seq !== revision) return;
    conversation = detail;
    renderChat();
  } catch (err) {
    if (seq !== revision) return;
    $('#connection').textContent = '连接失败 · 自动重试中';
    $('#loading').textContent = err.message;
    toast(err.message, true);
  } finally { if (seq === revision) schedulePoll(); }
}
let paused = hidden();
function visibilityChanged() {
  if (paused === hidden()) return;
  paused = hidden();
  if (paused) { clearTimeout(pollTimer); revision++; }
  else refresh();
}
document.addEventListener('visibilitychange', visibilityChanged);
window.addEventListener('resize', visibilityChanged);

const compact = matchMedia('(max-width: 740px)');
function nav(open) {
  document.body.classList.toggle('open', open);
  $('#shade').hidden = !open;
  $('#rail').inert = compact.matches && !open;
  $('main').inert = compact.matches && open;
  $('#menu').setAttribute('aria-expanded', String(open));
}
$('#menu').onclick = () => nav(true);
$('#shade').onclick = $('#closeNav').onclick = () => nav(false);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.open) nav(false); });
compact.addEventListener('change', () => nav(false));
nav(false);

function online(t) {
  return t.group_id ? t.members.some(m => m.status === 'ACTIVE' && online(m)) :
    state.agents.some(a => a.agent_id === t.provider && a.available);
}
const glyphs = {
  antigravity: {
    fill: true,
    d: 'M19.94 20.59c1.09.82 2.73.27 1.23-1.23C16.67 15 17.62 3 12.03 3S7.39 15 2.89 19.36c-1.64 1.64.14 2.05 1.23 1.23c4.23-2.86 3.95-7.91 7.91-7.91s3.68 5.05 7.91 7.91',
  },
  codex: {
    fill: true,
    d: 'M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z',
  },
  qoder: {
    d: 'M15.4 8.6A6.8 6.8 0 1 0 9.6 17.8M10.2 18.8C9.2 15.8 9.8 11.2 13.4 9.2C16.4 7.5 19.4 9.5 19.4 13V17.4A2 2 0 0 1 17.4 19.4H12.2A2.4 2.4 0 0 1 10.2 18.8Z',
  },
  codebuddy: {
    d: 'M6 19.6C4.8 17.8 4.6 15.8 5.2 14.2L3.5 10.5C3.2 9.8 3.9 9.1 4.6 9.3L8.8 10.3C10.1 9.4 11.5 8.6 12.9 7.9L14.2 4.1C14.5 3.4 15.4 3.4 15.9 4L18.4 7.6C19.8 9 20.6 11 20.4 13.2C20.1 16.5 17.4 19.4 13.4 20.2C10.5 20.8 7.6 20.5 6 19.6ZM9.9 14.3L11.1 16.5M14.3 11.8L15.5 14',
  },
  omp: { d: 'M4.5 7.5H19.5M9 7.5V18.5M15 7.5V16a2.5 2.5 0 0 0 2.5 2.5H19' },
  opencode: { fill: true, evenodd: true, d: 'M5 4h14v16H5V4zm3.5 3.5v9h7v-9h-7z' },
  bot: { d: 'M12 7V3M10 3h4M6 7h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3ZM9 12v3M15 12v3' },
  group: { d: 'M12 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM2 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M16 5a3.5 3.5 0 0 1 0 7M18 14a5 5 0 0 1 4 5v1' },
};
function avatar(t) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const kind = t.group_id ? 'group' : t.bot_id ? 'bot' : t.provider;
  const spec = glyphs[kind] || glyphs.bot;
  if (spec.fill) svg.classList.add('solid');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', spec.d);
  if (spec.evenodd) path.setAttribute('fill-rule', 'evenodd');
  svg.append(path);
  const tile = el('span', null, 'avatar');
  tile.append(svg);
  return tile;
}
function renderNav() {
  const hints = { bots: '暂无个人 Bot，点 ＋ 新建创建长期助手', groups: '暂无群聊', engines: '暂无引擎' };
  for (const id of ['bots', 'groups', 'engines']) {
    const buttons = state[id].map(t => {
      const btn = button('', () => { choose(t); return refresh(); }, !tool && key(t) === key(target) ? 'selected' : '');
      btn.title = t.slug;
      btn.append(avatar(t), el('span', label(t), 'name'));
      const running = state.running_tasks.some(task => t.group_id ? task.group_id === t.group_id :
        task.runs.some(run => run.bot_slug === t.slug && active(run)));
      if (running) btn.append(el('span', null, 'pulse end'));
      if (t.group_id) btn.append(el('small', t.member_count + ' 人', 'end'));
      if (!online(t)) {
        btn.classList.add('offline');
        btn.append(tag('离线'));
      }
      return btn;
    });
    $('#' + id).replaceChildren(...(buttons.length ? buttons : [el('p', hints[id], 'nav-hint')]));
  }
  const counts = {
    todo: state.open_items_count, inbox: state.unread_inbox_count,
    schedules: state.schedules.filter(s => s.status === 'ACTIVE').length,
  };
  for (const btn of document.querySelectorAll('[data-view]')) {
    btn.classList.toggle('selected', tool === btn.dataset.view);
    const badge = btn.querySelector('span');
    badge.hidden = !counts[btn.dataset.view];
    badge.textContent = counts[btn.dataset.view];
    badge.classList.toggle('unread', btn.dataset.view === 'inbox' && counts.inbox > 0);
  }
}
function threadsFor(t) {
  return state.threads.filter(th => t.group_id ? th.group_id === t.group_id :
    t.bot_id ? th.bot_id === t.bot_id : th.owner_type === 'adhoc' && th.owner_slug === t.slug);
}
const draftKey = () => key(target) + ':' + threadId;
const ownedByHost = () => conversation?.thread.owner_conversation_id ||
  state.threads.find(th => th.thread_id === threadId)?.owner_conversation_id;
function choose(t, id = selectedThreads.get(key(t)) ?? threadsFor(t).find(th => !th.owner_conversation_id)?.thread_id ?? '') {
  selection++;
  tool = null;
  target = t;
  threadId = id;
  selectedThreads.set(key(t), id);
  conversation = null;
  messageKey = '';
  $('#messages').replaceChildren();
  $('#running').replaceChildren();
  draft.value = drafts.get(draftKey()) || '';
  $('#mode').value = 'conversation';
  nav(false);
  renderHeader();
  resizeDraft();
}
picker.onchange = () => { choose(target, picker.value); refresh(); };
function renderHeader() {
  $('#tools').hidden = true;
  $('#chat').hidden = $('#context').hidden = false;
  $('#title').textContent = label(target);
  $('#engine').hidden = false;
  $('#engine').textContent = target.group_id ? routes[target.routing_policy] : target.provider;
  $('#profile').hidden = !(target.bot_id || target.group_id);
  const choices = { '': '＋ 新对话' };
  for (const th of threadsFor(target)) choices[th.thread_id] = stamp(th.updated_at) + ' · ' + th.title;
  if (threadId && !choices[threadId]) choices[threadId] = threadId;
  options(picker, choices, threadId);
  const cwd = workspace || state.default_cwd;
  $('#workspace').title = cwd;
  $('#workspace span').textContent = cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || cwd;
  $('#mode').hidden = !target.group_id;
  $('#mentions').replaceChildren();
  if (target.group_id && !ownedByHost()) {
    for (const slug of ['@all', ...target.members.filter(m => m.status === 'ACTIVE').map(m => m.slug)]) {
      $('#mentions').append(button(slug, () => {
        const start = draft.selectionStart;
        const prefix = start > 0 && !/\s/.test(draft.value[start - 1]) ? ' ' : '';
        draft.setRangeText(prefix + slug + ' ', start, draft.selectionEnd, 'end');
        draft.focus();
        resizeDraft();
      }));
    }
  }
  updateSend();
}

function welcome() {
  const hint = target.group_id ? '使用 @ 提及成员，或选择会诊模式。' : '在当前工作目录中进行只读咨询。';
  const actions = row();
  if (online(target)) {
    for (const [name, text] of [['梳理项目', '请梳理当前项目的结构和主要入口。'], ['审查变更', '请审查近期变更，列出风险和改进建议。']]) {
      actions.append(button(name, () => {
        draft.value = (target.group_id ? '@all ' : '') + text;
        resizeDraft();
        draft.focus();
      }, 'outline'));
    }
  }
  return box('welcome', avatar(target), el('h3', '与 ' + label(target) + ' 开始对话'),
    el('p', online(target) ? hint : '引擎不可用，请检查本地 CLI 或选择其他成员。'), actions);
}
function message(m) {
  const user = m.role === 'user';
  const head = row(el('span', user ? '我' : m.author_slug), el('time', stamp(m.created_at)));
  const body = box('bubble');
  for (const [i, part] of m.content.split('```').entries()) {
    if (i % 2) body.append(el('pre', part.replace(/^[-\w+]*\n/, '')));
    else body.append(document.createTextNode(part));
  }
  if (m.content_truncated) body.append(el('small', '… 内容已截断'));
  return box(user ? 'message user' : 'message', head, body);
}
function renderChat() {
  const messages = conversation?.messages || [];
  const tasks = conversation?.tasks || [];
  const errors = tasks.filter(t => ['FAILED', 'PARTIAL', 'CANCELLED', 'INTERRUPTED'].includes(t.status));
  const signature = JSON.stringify([threadId, messages.at(-1)?.message_id, messages.length, online(target), errors.map(t => t.task_id)]);
  const near = !messageKey || timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 90;
  if (signature !== messageKey) {
    const top = timeline.scrollTop;
    const content = messages.length ? messages.map(message) : [welcome()];
    for (const t of errors.slice(0, 3)) {
      const reason = t.error_message || t.runs.find(r => r.error_message)?.error_message || '';
      content.push(el('p', stamp(t.created_at) + ' · ' + t.status + ' ' + reason, 'card danger'));
    }
    $('#messages').replaceChildren(...content);
    timeline.scrollTop = top;
    messageKey = signature;
  }
  $('#running').replaceChildren(...tasks.filter(active).map(t => {
    const head = row(el('i', null, 'pulse'), el('strong', '执行中'));
    if (!ownedByHost()) head.append(button('停止', () => mutate('task/cancel', { task_id: t.task_id }), 'danger end'));
    const card = box('card', head);
    for (const r of t.runs.filter(active)) {
      card.append(el('p', [r.bot_slug, r.stage || r.status, '工具 ' + r.tool_call_count + ' 次',
        Math.floor(r.elapsed_ms / 1000) + ' 秒'].join(' · ')));
    }
    return card;
  }));
  if (near) timeline.scrollTop = timeline.scrollHeight;
  updateSend();
}
function updateSend() {
  const locked = Boolean(busy());
  $('#mode').disabled = locked;
  $('#send').textContent = sending ? '发送中…' : locked ? '排队追加' : '发送 ↑';
  draft.readOnly = Boolean(ownedByHost());
  $('#workspace').disabled = locked || draft.readOnly;
  $('#send').disabled = sending || !draft.value.trim() || draft.readOnly || Boolean(threadId && !conversation);
  draft.placeholder = draft.readOnly ? '此对话由 Antigravity 管理，请新建对话' :
    locked ? '补充说明将在本轮结束后发送…' : '输入消息…';
}
function resizeDraft() {
  draft.style.height = 'auto';
  draft.style.height = draft.scrollHeight + 'px';
  drafts.set(draftKey(), draft.value);
  updateSend();
}
draft.oninput = resizeDraft;
draft.onkeydown = e => {
  if (!e.isComposing && e.key === 'Enter' && !e.shiftKey && e.keyCode !== 229) {
    e.preventDefault();
    if (!$('#send').disabled) $('#composer').requestSubmit();
  }
};
$('#composer').onsubmit = async e => {
  e.preventDefault();
  if ($('#send').disabled) return;
  const current = selection, original = draft.value, savedKey = draftKey();
  const mode = busy() ? 'conversation' : $('#mode').value;
  sending = true;
  updateSend();
  try {
    const result = await request('/api/chat/send', {
      target_kind: target.group_id ? 'group' : 'bot', target_slug: target.slug, group_id: target.group_id,
      thread_id: threadId || undefined, message: original.trim(), mode,
      cwd: workspace || state.default_cwd, host_workspace_uri: hostUri,
    });
    if (drafts.get(savedKey) === original) drafts.delete(savedKey);
    if (current === selection) {
      threadId = result.thread_id || result.task?.thread_id || threadId;
      selectedThreads.set(key(target), threadId);
      if (draft.value === original) draft.value = '';
      else drafts.delete(savedKey);
      resizeDraft();
      timeline.scrollTop = timeline.scrollHeight;
      draft.focus();
    }
    if (result.queued) toast('已排队 · ' + result.queued_count + ' 条追加消息');
    if (result.dispatched === false) toast('已记录，未触发成员回复。可使用 @ 提及成员。');
    await refresh();
  } catch (err) { toast(err.message, true); }
  finally { sending = false; updateSend(); }
};

for (const btn of document.querySelectorAll('[data-view]')) {
  btn.onclick = () => {
    if (!state) return;
    selection++;
    tool = btn.dataset.view;
    nav(false);
    renderNav();
    renderTools();
    refresh();
  };
}
function itemCard(item) {
  const done = item.status === 'DONE';
  const check = el('input');
  check.type = 'checkbox';
  check.checked = done;
  check.setAttribute('aria-label', item.title);
  action(check, () => mutate('item', { action: 'update', item_id: item.item_id, status: done ? 'OPEN' : 'DONE' }));
  const title = el('span', item.title, done ? 'grow done' : 'grow');
  return box('card', row(check, title, tag(priorities[item.priority]), button('删除', () =>
    mutate('item', { action: 'delete', item_id: item.item_id }), 'danger')));
}
function inboxCard(item) {
  const head = row(tag(item.severity === 'action_required' ? '需要处理' : '通知'), el('time', stamp(item.created_at)));
  if (item.unread) head.append(button('标为已读', () => mutate('inbox/read', { inbox_id: item.inbox_id }), 'end'));
  const detail = el('details');
  detail.open = Boolean(item.unread);
  detail.append(el('summary', item.title), el('p', item.summary), el('p', item.detail_markdown));
  return box('card', head, detail);
}
function scheduleCard(s) {
  const cadence = s.schedule_kind === 'once' ? stamp(s.run_at) :
    s.schedule_kind === 'cron' ? s.cron_expr : '每 ' + s.interval_ms / 1000 + ' 秒';
  const run = async action => {
    const result = await mutate('schedule/action', { action, schedule_id: s.schedule_id });
    if (result.run) toast('执行状态 · ' + result.run.status);
  };
  const controls = row(button('立即运行', () => run('run_now'), 'outline'));
  if (s.status === 'ACTIVE') controls.append(button('暂停', () => run('pause')));
  if (s.status === 'PAUSED') controls.append(button('恢复', () => run('resume')));
  return box('card', row(el('strong', s.name), tag(s.status)), el('p', s.target_slug + ' · ' + cadence),
    el('p', '上次执行 · ' + (s.last_status || '暂无'), 'muted'), controls);
}
function renderTools() {
  $('#chat').hidden = $('#context').hidden = $('#profile').hidden = $('#engine').hidden = true;
  $('#tools').hidden = false;
  $('#title').textContent = tools[tool];
  $('#todo').hidden = tool !== 'todo';
  $('#inbox').hidden = tool !== 'inbox';
  const entries = tool === 'todo' ? state.items : tool === 'inbox' ?
    state.inbox.filter(i => !$('#inbox input').checked || i.unread) : state.schedules;
  const sig = JSON.stringify([tool, entries]);
  if (sig === listKey) return;
  listKey = sig;
  const card = { todo: itemCard, inbox: inboxCard, schedules: scheduleCard }[tool];
  $('#list').replaceChildren(...(entries.length ? entries.map(card) : [el('p', '暂无记录', 'empty')]));
}
action($('#todo'), async () => {
  const input = $('#todo input');
  if (!input.value.trim()) return;
  await mutate('item', { action: 'add', title: input.value.trim(), priority: $('#todo select').value });
  input.value = '';
}, 'submit');
$('#inbox input').onchange = renderTools;
action($('#inbox button'), () => mutate('inbox/read', { ack_all: true }));

// Editors live outside the polling render path so refreshes preserve unsaved input.
const fields = $('#fields');
function openPanel(title, drawer = false) {
  nav(false);
  $('#heading').textContent = title;
  panel.classList.toggle('drawer', drawer);
  fields.replaceChildren();
  panel.showModal();
}
$('#closePanel').onclick = () => panel.close();
panel.onclose = () => {
  if (panel.contains($('#toast'))) $('#toast').hidden = true;
};
function field(name, control) {
  const title = el('label', name);
  title.append(control);
  return title;
}
function input(placeholder, rows = 0) {
  const node = el(rows ? 'textarea' : 'input');
  if (rows) node.rows = rows;
  node.placeholder = placeholder;
  return node;
}
function form(text, fn, ...controls) {
  const node = el('form');
  const save = el('button', text, 'primary');
  save.type = 'submit';
  node.append(...controls, save);
  return action(node, fn, 'submit');
}
action($('#workspace'), () => {
  openPanel('工作目录');
  const path = input(state.default_cwd);
  path.value = workspace || state.default_cwd;
  const apply = async value => {
    const params = new URLSearchParams({ cwd: value, host_workspace_uri: hostUri });
    const data = await request('/api/state?' + params);
    workspace = value ? data.default_cwd : '';
    panel.close();
    await refresh();
    toast('当前目录 · ' + data.default_cwd);
  };
  fields.append(form('应用', () => apply(path.value.trim()), field('本地目录的绝对路径', path),
    el('small', '无效或受保护的目录将自动回退到安全工作目录。'),
    button('恢复默认目录', () => apply(''))));
  path.select();
});

function createTarget(group) {
  if (!state) return;
  openPanel(group ? '新建群聊' : '新建 Bot');
  const slug = input(group ? '@team' : '@reader');
  slug.required = true;
  const name = input('显示名称');
  const body = input(group ? '共同目标与协作规则' : '角色、专长与回复偏好', 5);
  const providers = Object.fromEntries(state.agents.filter(a => a.available).map(a => [a.agent_id, engines[a.agent_id] || a.agent_id]));
  const engine = select(group ? routes : providers);
  const members = box('');
  if (group) {
    for (const bot of state.bots) {
      const check = el('input');
      check.type = 'checkbox';
      check.value = bot.bot_id;
      const title = field(label(bot) + ' · ' + bot.slug, check);
      title.className = 'check';
      members.append(title);
    }
    if (!state.bots.length) members.append(el('small', '先新建个人 Bot，即可添加群成员。'));
  }
  const save = async () => {
    const data = { action: 'create', slug: slug.value.trim(), display_name: name.value.trim() };
    if (group) {
      data.members = [...members.querySelectorAll(':checked')].map(c => c.value);
      if (!data.members.length) throw new Error('请选择至少一位成员');
      data.lead_bot = data.members[0];
      data.routing_policy = engine.value;
      data.rules = body.value;
    } else {
      if (!engine.value) throw new Error('没有可用引擎，请先检查本地 CLI');
      data.provider = engine.value;
      data.soul = body.value;
    }
    const result = await request(group ? '/api/group/save' : '/api/bot/save', data);
    panel.close();
    choose(result.group || result.bot, '');
    await refresh();
  };
  fields.append(form('创建', save, field('标识 · 英文字母开头', slug), field('名称', name),
    field(group ? '消息路由' : '可用引擎', engine),
    ...(group ? [box('', el('strong', '成员'), el('p', '列表中首位选中的成员担任组长，可在资料中修改。', 'muted'), members)] : []),
    field(group ? 'RULES.md' : 'SOUL.md', body)));
  slug.focus();
}
$('#newBot').onclick = () => createTarget(false);
$('#newGroup').onclick = () => createTarget(true);

action($('#profile'), async () => {
  const current = target;
  const group = Boolean(current.group_id);
  const kind = group ? 'group' : 'bot';
  const id = identity(current);
  const load = () => request('/api/' + kind + '?' + new URLSearchParams(id));
  openPanel(label(current) + ' · 资料与记忆', true);
  const loading = el('p', '正在读取…');
  fields.append(loading);
  let detail = await load();
  if (!panel.open || !loading.isConnected) return;
  const editor = input('', 9);
  editor.value = group ? detail.rules_markdown : detail.soul_markdown;
  const members = box(''), facts = box('');
  const save = async () => {
    const change = group ? { rules: editor.value, expected_rules_sha256: detail.rules_sha256 } :
      { soul: editor.value, expected_soul_sha256: detail.soul_sha256 };
    const result = await mutate(kind + '/save', { action: 'update', ...id, ...change });
    detail = result;
    toast('资料已保存');
  };
  function renderMembers() {
    const g = detail.group;
    const change = async params => {
      const result = await mutate('group/save', { ...id, ...params });
      detail.group = result.group;
      renderMembers();
    };
    members.replaceChildren(el('strong', '群成员'));
    for (const m of g.members) {
      const lead = m.bot_id === g.lead_bot_id ? tag('组长') :
        button('设为组长', () => change({ action: 'update', lead_bot: m.bot_id }));
      members.append(row(el('span', m.slug, 'name'), box('end', lead),
        button('移除', () => change({ action: 'remove_member', bot_id: m.bot_id }), 'danger')));
    }
    const available = state.bots.filter(b => !g.members.some(m => m.bot_id === b.bot_id));
    if (available.length) {
      const picker = select(Object.fromEntries(available.map(b => [b.bot_id, b.slug])));
      members.append(row(picker, button('添加成员', () => change({ action: 'add_member', bot_id: picker.value }), 'outline')));
    }
  }
  async function memory(data) {
    await mutate(kind + '/memory', { ...id, expected_sha256: detail.memory_sha256, ...data });
    const updated = await load();
    detail.memory_sha256 = updated.memory_sha256;
    detail.memory_markdown = updated.memory_markdown;
    detail.learned_facts = updated.learned_facts;
    renderMemory();
  }
  function renderMemory() {
    const fact = input('添加一条可长期使用的事实', 2);
    fact.required = true;
    const full = el('details');
    full.append(el('summary', '查看 MEMORY.md'), el('pre', detail.memory_markdown));
    facts.replaceChildren(row(el('strong', '记忆'), button('撤销上次修改', () => memory({ action: 'undo' }), 'end')), full);
    for (const item of detail.learned_facts) {
      facts.append(box('card', el('p', item.text),
        button('遗忘', () => memory({ action: 'forget', fact_id: item.fact_id }), 'end danger')));
    }
    facts.append(form('添加记忆', () => memory({ action: 'append', fact: fact.value.trim() }), fact));
  }
  fields.replaceChildren(form('保存资料', save, field(group ? 'RULES.md' : 'SOUL.md', editor)));
  if (group) { renderMembers(); fields.append(members); }
  renderMemory();
  fields.append(facts);
});

async function start() {
  try {
    const uris = await window.sidecar?.getWorkspaceUris?.();
    hostUri = uris?.[0] || '';
  } catch { /* The Hub can choose a workspace without a host URI. */ }
  await refresh();
}
start();
