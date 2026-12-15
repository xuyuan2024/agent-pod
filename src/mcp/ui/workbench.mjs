export const WORKBENCH_URI = 'ui://agent-pod/workbench.html';

export function renderWorkbenchHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 16px;
      font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #1a1a1a);
      font-size: 13px;
    }
    .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; border-bottom: 1px solid var(--color-border-primary, rgba(128,128,128,0.2)); padding-bottom: 10px; }
    .tabs { display: flex; flex-wrap: wrap; gap: 6px; }
    .tab { padding: 5px 11px; border-radius: 6px; cursor: pointer; border: 1px solid transparent; background: transparent; color: inherit; font-size: 12.5px; }
    .tab.active { background: var(--color-background-secondary, rgba(128,128,128,0.14)); border-color: var(--color-border-primary, rgba(128,128,128,0.25)); font-weight: 600; }
    .card { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.18)); background: var(--color-background-secondary, #f7f8fa); margin-bottom: 10px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .mono { font-family: monospace; font-size: 11.5px; opacity: 0.78; }
    .sec-hdr { font-weight: 600; margin: 12px 0 6px; font-size: 12.5px; opacity: 0.85; }
    .full-box { white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow-y: auto; margin-top: 8px; padding: 8px; border-radius: 6px; background: var(--color-background-primary, #fff); font-size: 12px; line-height: 1.5; }
    button.sm { cursor: pointer; padding: 3px 8px; border-radius: 5px; border: 1px solid var(--color-border-primary, rgba(128,128,128,0.3)); background: var(--color-background-primary, #fff); color: inherit; font-size: 11.5px; }
  </style>
</head>
<body>
  <div class="top">
    <div>
      <strong style="font-size:14px;">Agent Pod 工作台</strong>
      <span id="hub-meta" class="mono" style="margin-left:8px;">等待会话绑定...</span>
    </div>
    <div style="display:flex;gap:6px;align-items:center;">
      <div class="tabs">
        <button class="tab active" data-tab="tasks">任务进度</button>
        <button class="tab" data-tab="threads">对话线程</button>
        <button class="tab" data-tab="bots">Bots 与清单</button>
        <button class="tab" data-tab="schedules">定时任务</button>
        <button class="tab" data-tab="agents">引擎与收件箱</button>
      </div>
      <button id="refresh-btn" class="sm">刷新</button>
    </div>
  </div>

  <div id="view">请在当前对话中调用 pod_workbench 以加载当前会话隔离视图。</div>

  <script>
    (function() {
      const MAX_WORKBENCH_PREVIEW_CHARS = 256000;
      let initialized = false;
      let trustedHostOrigin = null;
      let currentReadToken = null;
      let viewGeneration = 0;
      let refreshSeq = 0;
      let nextId = 200;
      let activeTab = 'tasks';
      let overviewData = null;
      let refreshTimer = null;
      let refreshError = '';
      let expandedRunText = {};
      let failedRunLoad = {};
      let inFlight = 0;
      const pending = new Map();

      function postToHost(payload) {
        const target = (trustedHostOrigin && trustedHostOrigin !== 'null') ? trustedHostOrigin : '*';
        window.parent.postMessage(payload, target);
      }

      function applyVars(vars) {
        if (!vars || typeof vars !== 'object') return;
        for (const [k, v] of Object.entries(vars)) {
          if (typeof v === 'string') document.documentElement.style.setProperty(k, v);
        }
      }

      function callAppTool(name, args) {
        if (inFlight >= 2) return Promise.resolve(null);
        inFlight++;
        const id = nextId++;
        return new Promise((resolve) => {
          pending.set(id, (res) => { inFlight = Math.max(0, inFlight - 1); resolve(res); });
          postToHost({
            jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args }
          });
          setTimeout(() => {
            if (pending.has(id)) {
              pending.delete(id);
              inFlight = Math.max(0, inFlight - 1);
              resolve(null);
            }
          }, 8000);
        });
      }

      async function loadFullRun(runId) {
        if (!currentReadToken) return;
        const gen = viewGeneration;
        const tokenSnapshot = currentReadToken;
        let offset = 0;
        let acc = '';
        let hasRemaining = false;
        let loadError = false;
        while (offset !== null && acc.length < MAX_WORKBENCH_PREVIEW_CHARS) {
          const res = await callAppTool('pod_app_read_page', {
            run_id: runId,
            ui_read_token: tokenSnapshot,
            offset,
            limit: 32000,
          });
          if (gen !== viewGeneration) return;
          const sc = res && res.structuredContent;
          if (!sc || sc.error || typeof sc.chunk !== 'string') {
            loadError = true;
            break;
          }
          acc += sc.chunk;
          if (sc.next_offset === null || sc.next_offset === undefined) {
            offset = null;
            hasRemaining = false;
          } else if (typeof sc.next_offset === 'number' && sc.next_offset > offset) {
            offset = sc.next_offset;
            hasRemaining = true;
          } else {
            // Non-advancing or malformed non-null cursor is treated explicitly as a pagination error!
            loadError = true;
            break;
          }
        }
        if (gen !== viewGeneration) return;
        if (loadError) {
          failedRunLoad[runId] = true;
          acc += '\\n\\n[分页加载失败或中断，请点击下方重试按钮重新加载]';
        } else {
          delete failedRunLoad[runId];
          if (hasRemaining && acc.length >= MAX_WORKBENCH_PREVIEW_CHARS) {
            acc += '\\n\\n[已达工作台单次展示上限 256,000 字符，其余内容可通过 pod_task 分页读取]';
          }
        }
        expandedRunText[runId] = acc || '(空输出)';
        render();
      }

      function render() {
        const root = document.getElementById('view');
        root.textContent = '';
        if (refreshError) {
          const notice = document.createElement('div');
          notice.textContent = refreshError;
          root.appendChild(notice);
        }
        if (!overviewData) {
          root.textContent = refreshError || '尚未绑定会话只读视图（请在当前对话调用 pod_workbench 打开，或在终端运行 agent-pod.mjs status 查看全局状态）。';
          return;
        }
        if (overviewData.error) {
          root.textContent = refreshError || overviewData.error;
          return;
        }
        document.getElementById('hub-meta').textContent = 'PID ' + overviewData.hub_pid;

        if (activeTab === 'tasks') {
          const tasks = overviewData.recent_tasks || [];
          if (tasks.length === 0) { root.textContent = refreshError || '当前会话暂无执行任务。'; return; }
          for (const t of tasks) {
            const c = document.createElement('div');
            c.className = 'card';
            const hdr = document.createElement('div');
            hdr.className = 'row';
            const left = document.createElement('span');
            left.textContent = '[' + t.status + '] ' + (t.write_policy === 'workspace_write' ? '[RW] ' : '') + t.mode + ' · ' + t.task_id;
            left.style.fontWeight = '600';
            hdr.appendChild(left);
            c.appendChild(hdr);
            if (t.workspace_changes) {
              const wc = t.workspace_changes;
              const capCodePoints = (s, maxCp) => {
                const chars = Array.from(String(s || ''));
                return chars.length > maxCp ? (chars.slice(0, maxCp).join('') + ' [UI已截断]') : String(s || '');
              };
              const ch = document.createElement('div');
              ch.className = 'mono';
              ch.style.marginTop = '4px';
              ch.style.color = '#b45309';
              ch.style.whiteSpace = 'pre-wrap';
              const lines = [];
              if (wc.capture_status && wc.capture_status !== 'ok') {
                lines.push('RW摘要采集状态: ' + wc.capture_status + (wc.capture_error ? ' (' + wc.capture_error + ')' : ''));
              }
              if (wc.dirty_before_run === true) {
                lines.push('⚠ 运行前工作区已有未提交变更');
              } else if (wc.dirty_before_run === false) {
                lines.push('运行前基线: 干净');
              }
              if (Array.isArray(wc.changed_paths_since_baseline) && wc.changed_paths_since_baseline.length > 0) {
                lines.push('本轮变更路径: ' + capCodePoints(wc.changed_paths_since_baseline.join(', '), 180) + (wc.changed_paths_truncated ? ' [归因已截断]' : ''));
              }
              if (wc.capture_status === 'ok' && wc.attribution_complete === false) {
                lines.push('⚠ 归因不完整（存在条目截断、大文件采样或不可读文件，请直接核查工作区）');
              }
              if (wc.status_short) {
                lines.push('--- git status ---\\n' + capCodePoints(wc.status_short, 220) + (wc.status_short_truncated ? ' [status已截断]' : ''));
              }
              if (wc.diff_stat) {
                lines.push('--- git diff --stat ---\\n' + capCodePoints(wc.diff_stat, 220) + (wc.diff_stat_truncated ? ' [diff已截断]' : ''));
              }
              if (lines.length === 0 || (!wc.status_short && !wc.diff_stat && wc.capture_status === 'ok')) {
                lines.push('RW变更: (工作区无未提交变更)');
              }
              ch.textContent = lines.join('\\n');
              c.appendChild(ch);
            }

            for (const r of (t.runs || [])) {
              const sub = document.createElement('div');
              sub.style.marginTop = '6px';
              const meta = document.createElement('div');
              meta.className = 'row mono';
              meta.textContent = r.bot_slug + ' · ' + r.stage + ' · tools=' + r.tool_call_count + ' · ' + ((r.elapsed_ms || 0) / 1000).toFixed(1) + 's';
              sub.appendChild(meta);

              const full = expandedRunText[r.run_id];
              const txt = full || r.result_preview || r.error_message || '';
              if (txt) {
                const box = document.createElement('div');
                box.className = 'full-box';
                box.textContent = txt;
                sub.appendChild(box);
              }
              if ((r.has_more && !full) || failedRunLoad[r.run_id]) {
                const moreBtn = document.createElement('button');
                moreBtn.className = 'sm';
                moreBtn.style.marginTop = '6px';
                moreBtn.textContent = failedRunLoad[r.run_id]
                  ? '重试加载全文'
                  : ('分页加载全文 (' + r.result_total_chars + ' 字)');
                moreBtn.onclick = () => loadFullRun(r.run_id);
                sub.appendChild(moreBtn);
              }
              c.appendChild(sub);
            }
            root.appendChild(c);
          }
        } else if (activeTab === 'threads') {
          const threads = overviewData.recent_threads || [];
          if (threads.length === 0) { root.textContent = refreshError || '当前会话暂无逻辑对话线程。'; return; }
          for (const th of threads) {
            const c = document.createElement('div');
            c.className = 'card';
            c.textContent = th.title + ' (' + th.thread_id + ' · ' + th.owner_slug + ')';
            root.appendChild(c);
          }
        } else if (activeTab === 'schedules') {
          function section(title, rows, describe) {
            const heading = document.createElement('div');
            heading.className = 'sec-hdr';
            heading.textContent = title + ' (' + rows.length + ')';
            root.appendChild(heading);
            for (const row of rows) {
              const card = document.createElement('div');
              card.className = 'card';
              card.textContent = row.name + ' · ' + row.status;
              const detail = document.createElement('div');
              detail.className = 'mono';
              detail.textContent = describe(row);
              card.appendChild(detail);
              root.appendChild(card);
            }
          }
          section('定时任务', overviewData.schedules || [], (s) => {
            const next = s.next_run_at == null ? '—' : new Date(s.next_run_at).toLocaleString();
            return s.target_slug + ' · ' + s.schedule_kind + ' · 下次执行 ' + next + ' · ' + s.schedule_id;
          });
          section('已授权预检', overviewData.authorized_checks || [], (check) =>
            [check.description, check.check_id].filter(Boolean).join(' · '));
        } else if (activeTab === 'bots') {
          const botsTitle = document.createElement('div');
          botsTitle.className = 'sec-hdr';
          botsTitle.textContent = '持久化 Bots（只读概览）';
          root.appendChild(botsTitle);

          const bots = overviewData.bots || [];
          if (bots.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'card';
            empty.textContent = '暂无已创建的持久化 Bot（可通过 pod_bot_manage 创建）。';
            root.appendChild(empty);
          } else {
            for (const b of bots) {
              const c = document.createElement('div');
              c.className = 'card';
              const top = document.createElement('div');
              top.style.fontWeight = '600';
              top.textContent = b.slug + ' · ' + b.display_name + ' (' + b.provider + ')';
              c.appendChild(top);
              const meta = document.createElement('div');
              meta.className = 'mono';
              meta.style.marginTop = '4px';
              meta.textContent = 'id=' + b.bot_id + ' · 可见性=' + b.visibility + ' · 权限上限=' + (b.write_policy_max || 'readonly') + ' · 跨Bot咨询=' + (b.allow_cross_bot_ask ? '开' : '关') + ' · 生效USER段落=[' + (b.effective_user_sections || []).join(', ') + ']';
              c.appendChild(meta);
              root.appendChild(c);
            }
          }

          const groupsTitle = document.createElement('div');
          groupsTitle.className = 'sec-hdr';
          groupsTitle.textContent = 'Bot 协作群组 (Groups · 只读概览)';
          root.appendChild(groupsTitle);

          const groups = overviewData.groups || [];
          if (groups.length === 0) {
            const emptyG = document.createElement('div');
            emptyG.className = 'card';
            emptyG.textContent = '暂无已创建的 Bot 群组（可通过 pod_group_manage 创建）。';
            root.appendChild(emptyG);
          } else {
            for (const g of groups) {
              const c = document.createElement('div');
              c.className = 'card';
              const top = document.createElement('div');
              top.style.fontWeight = '600';
              top.textContent = g.slug + ' · ' + g.display_name + ' (' + g.member_count + ' 成员)';
              c.appendChild(top);
              const meta = document.createElement('div');
              meta.className = 'mono';
              meta.style.marginTop = '4px';
              const roster = (g.members || []).map((m) => m.slug + (m.role === 'lead' ? '[lead]' : '')).join(', ');
              meta.textContent = 'id=' + g.group_id + ' · mode=' + g.default_mode + ' · routing=' + g.routing_policy + ' · maxAuto=' + g.max_auto_turns + ' · 成员=[' + roster + ']';
              c.appendChild(meta);
              root.appendChild(c);
            }
          }

          const itemsTitle = document.createElement('div');
          itemsTitle.className = 'sec-hdr';
          itemsTitle.textContent = '置顶清单 (Pinned Items)';
          root.appendChild(itemsTitle);

          const items = overviewData.pinned_items || [];
          if (items.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'card';
            empty.textContent = '当前会话暂无待办置顶清单。';
            root.appendChild(empty);
          } else {
            for (const it of items) {
              const c = document.createElement('div');
              c.className = 'card';
              const top = document.createElement('div');
              top.style.fontWeight = '600';
              top.textContent = '[' + String(it.priority || 'normal').toUpperCase() + '] ' + it.title + ' · ' + it.bot_slug;
              c.appendChild(top);
              if (it.detail_markdown) {
                const det = document.createElement('div');
                det.style.marginTop = '4px';
                det.style.opacity = '0.85';
                det.textContent = it.detail_markdown;
                c.appendChild(det);
              }
              root.appendChild(c);
            }
          }
        } else {
          const agTitle = document.createElement('div');
          agTitle.className = 'sec-hdr';
          agTitle.textContent = '本地 Agent 引擎状态';
          root.appendChild(agTitle);

          for (const ag of (overviewData.agents || [])) {
            const c = document.createElement('div');
            c.className = 'card';
            c.textContent = ag.agent_id + ' · ' + (ag.available ? ('已就绪 (' + ag.version + ')') : '未就绪') + ' · 存储: ' + ag.session_storage + ' · 隔离: ' + ag.isolation_mode;
            root.appendChild(c);
          }

          const ibxTitle = document.createElement('div');
          ibxTitle.className = 'sec-hdr';
          ibxTitle.textContent = '权威收件箱 (Bot Inbox)';
          root.appendChild(ibxTitle);

          const inbox = overviewData.inbox || [];
          if (inbox.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'card';
            empty.textContent = '收件箱暂无消息。';
            root.appendChild(empty);
          } else {
            for (const item of inbox) {
              const c = document.createElement('div');
              c.className = 'card';
              const top = document.createElement('div');
              top.style.fontWeight = '600';
              top.textContent = (item.unread ? '[未读] ' : '') + item.bot_slug + ' · ' + item.title;
              c.appendChild(top);
              const sum = document.createElement('div');
              sum.style.marginTop = '4px';
              sum.style.opacity = '0.85';
              sum.textContent = item.summary;
              c.appendChild(sum);
              root.appendChild(c);
            }
          }
        }
      }

      function scheduleRefresh() {
        clearTimeout(refreshTimer);
        if (currentReadToken && overviewData?.recent_tasks?.some(task =>
          ['QUEUED', 'RUNNING', 'SPAWNING', 'RECOVERING'].includes(task.status))) {
          refreshTimer = setTimeout(refresh, 5000);
        }
      }

      async function refresh() {
        const seq = ++refreshSeq;
        clearTimeout(refreshTimer);
        const gen = viewGeneration;
        const res = currentReadToken && await callAppTool('pod_app_overview', { ui_read_token: currentReadToken });
        if (gen !== viewGeneration || seq !== refreshSeq) return;
        if (!res?.structuredContent || res.isError || res.structuredContent.error) {
          refreshError = '刷新失败，请重试或重新打开工作台。';
        } else {
          refreshError = '';
          overviewData = res.structuredContent;
        }
        render();
        scheduleRefresh();
      }

      document.querySelectorAll('.tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          activeTab = btn.dataset.tab;
          render();
        });
      });
      document.getElementById('refresh-btn').addEventListener('click', refresh);

      window.addEventListener('message', (ev) => {
        if (ev.source !== window.parent) return;
        const msg = ev.data;
        if (!msg || msg.jsonrpc !== '2.0') return;
        // Strictly ignore ALL business notifications/responses until ui/initialize handshake succeeds!
        if (!initialized) {
          if (msg.id === 1 && msg.result) {
            initialized = true;
            trustedHostOrigin = ev.origin;
            if (msg.result.hostContext?.styles?.variables) applyVars(msg.result.hostContext.styles.variables);
            postToHost({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
          }
          return;
        }
        if (ev.origin !== trustedHostOrigin) return;
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg.result || null);
          return;
        }
        if (msg.method === 'ui/notifications/host-context-changed') {
          applyVars(msg.params?.styles?.variables);
        } else if (msg.method === 'ui/notifications/tool-result' && msg.params?.structuredContent) {
          const sc = msg.params.structuredContent;
          // P2-04: Reset generation, caches, and token on every new tool-result context switch!
          viewGeneration += 1;
          refreshSeq += 1;
          expandedRunText = {};
          failedRunLoad = {};
          currentReadToken = (typeof sc.ui_read_token === 'string' && sc.ui_read_token) ? sc.ui_read_token : null;
          overviewData = sc;
          refreshError = '';
          render();
          scheduleRefresh();
        }
      });

      window.parent.postMessage({
        jsonrpc: '2.0', id: 1, method: 'ui/initialize',
        params: { protocolVersion: '2025-06-18', appInfo: { name: 'AgentPodWorkbench', version: '0.1.2' }, appCapabilities: {} }
      }, '*');
    })();
  </script>
</body>
</html>`;
}
