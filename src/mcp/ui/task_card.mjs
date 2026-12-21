export const TASK_CARD_URI = 'ui://agent-pod/task-card.html';

export function renderTaskCardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    :root {
      color-scheme: light dark;
    }
    body {
      margin: 0;
      padding: 12px 14px;
      font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      background: var(--color-background-secondary, #f6f7f9);
      color: var(--color-text-primary, #1a1a1a);
      border: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
      border-radius: 10px;
      font-size: 13px;
    }
    .hdr { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; }
    .pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .st-RUNNING, .st-QUEUED { background: rgba(59,130,246,0.16); color: #2563eb; }
    .st-SUCCEEDED { background: rgba(16,185,129,0.16); color: #059669; }
    .st-PARTIAL, .st-INTERRUPTED { background: rgba(245,158,11,0.18); color: #d97706; }
    .st-FAILED, .st-CANCELLED { background: rgba(239,68,68,0.16); color: #dc2626; }
    .pill-rw { background: rgba(245,158,11,0.22); color: #b45309; margin-left: 6px; }
    .diff-box { margin-top: 8px; padding: 6px 8px; border-radius: 6px; font-family: monospace; font-size: 11px; white-space: pre-wrap; background: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.25); }
    .runs { display: flex; flex-direction: column; gap: 8px; }
    .run {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--color-background-primary, #ffffff);
      border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.16));
    }
    .run-top { display: flex; justify-content: space-between; font-size: 12px; color: var(--color-text-secondary, #555); margin-bottom: 4px; }
    .preview {
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 220px;
      overflow-y: auto;
      font-size: 12.5px;
      line-height: 1.48;
      margin-top: 6px;
    }
  </style>
</head>
<body>
  <div class="hdr">
    <div class="title">
      <span>Agent Pod · 任务执行进度</span>
      <span id="task-id" style="font-weight:400;opacity:0.68;font-family:monospace;"></span>
      <span id="rw-pill" class="pill pill-rw" style="display:none;">RW</span>
    </div>
    <span id="status-pill" class="pill st-RUNNING">初始化中</span>
  </div>
  <div id="runs" class="runs">等待宿主传入任务结果...</div>

  <script>
    (function() {
      let initialized = false;
      let trustedHostOrigin = null;
      let nextRpcId = 100;
      let currentTaskId = null;
      let currentReadToken = null;
      let pollTimer = null;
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
        const id = nextRpcId++;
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

      function fmtSec(ms) { return ((ms || 0) / 1000).toFixed(1) + 's'; }

      function renderSnapshot(snap) {
        if (!snap || !snap.task_id) return;
        currentTaskId = snap.task_id;
        if (typeof snap.ui_read_token === 'string' && snap.ui_read_token) {
          currentReadToken = snap.ui_read_token;
        }
        document.getElementById('task-id').textContent = snap.task_id;
        const rwPill = document.getElementById('rw-pill');
        if (rwPill) rwPill.style.display = snap.write_policy === 'workspace_write' ? 'inline-block' : 'none';
        const pill = document.getElementById('status-pill');
        pill.textContent = snap.status;
        pill.className = 'pill st-' + snap.status;

        const isRunning = snap.status === 'RUNNING' || snap.status === 'QUEUED';

        const container = document.getElementById('runs');
        container.textContent = '';
        for (const r of (snap.runs || [])) {
          const card = document.createElement('div');
          card.className = 'run';
          const top = document.createElement('div');
          top.className = 'run-top';
          top.textContent = r.bot_slug + ' (' + r.provider + ') · 阶段: ' + r.stage + ' · 工具调用: ' + r.tool_call_count + ' · 耗时: ' + fmtSec(r.elapsed_ms);
          card.appendChild(top);

          if (r.error_message) {
            const errEl = document.createElement('div');
            errEl.style.color = '#dc2626';
            errEl.style.fontSize = '12px';
            errEl.textContent = r.error_message;
            if (r.error_message.startsWith('Execution timed out') && r.result_preview?.trim()) {
              errEl.textContent += ' · 已达超时上限被中止，以下为超时前已输出内容';
            }
            card.appendChild(errEl);
          }
          if (r.result_preview) {
            const pre = document.createElement('div');
            pre.className = 'preview';
            pre.textContent = r.result_preview + (r.has_more ? '\\n\\n[结果较长，可在右侧 Agent Pod 工作台分页查看全文]' : '');
            card.appendChild(pre);
          }
          container.appendChild(card);
        }

        if (snap.workspace_changes) {
          const wc = snap.workspace_changes;
          const diffEl = document.createElement('div');
          diffEl.className = 'diff-box';
          const parts = ['[Workspace Changes]'];
          if (wc.capture_status && wc.capture_status !== 'ok') {
            parts.push('采集状态: ' + wc.capture_status + (wc.capture_error ? ' (' + wc.capture_error + ')' : ''));
          }
          if (wc.dirty_before_run === true) {
            parts.push('⚠ 注意: 运行前工作区已有未提交变更（以下可能包含既有修改）');
          } else if (wc.dirty_before_run === false) {
            parts.push('运行前基线: 工作区干净');
          }
          if (Array.isArray(wc.changed_paths_since_baseline) && wc.changed_paths_since_baseline.length > 0) {
            parts.push('本轮相对基线变更路径: ' + wc.changed_paths_since_baseline.join(', ') + (wc.changed_paths_truncated ? ' [归因已截断]' : ''));
          }
          if (wc.capture_status === 'ok' && wc.attribution_complete === false) {
            parts.push('⚠ 归因不完整（存在条目截断、大文件采样或不可读文件，请直接核查工作区）');
          }
          if (wc.status_short) {
            parts.push('--- git status ---\\n' + wc.status_short + (wc.status_short_truncated ? '\\n[status 已截断]' : ''));
          }
          if (wc.diff_stat) {
            parts.push('--- git diff --stat ---\\n' + wc.diff_stat + (wc.diff_stat_truncated ? '\\n[diff --stat 已截断]' : ''));
          }
          if (!wc.status_short && !wc.diff_stat && wc.capture_status === 'ok') {
            parts.push('(工作区无未提交变更)');
          }
          diffEl.textContent = parts.join('\\n');
          container.appendChild(diffEl);
        }

        if (isRunning && currentReadToken && !pollTimer) {
          pollTimer = setInterval(async () => {
            if (!currentTaskId || !currentReadToken) return;
            const res = await callAppTool('pod_app_poll_task', {
              task_id: currentTaskId,
              ui_read_token: currentReadToken,
            });
            if (res && res.structuredContent && !res.structuredContent.error) {
              renderSnapshot(res.structuredContent);
            }
          }, 1500);
        } else if (!isRunning && pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }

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
        } else if (msg.method === 'ui/notifications/tool-input') {
          const tid = msg.params?.arguments?.task_id;
          if (tid && !currentTaskId) {
            currentTaskId = tid;
            document.getElementById('task-id').textContent = tid;
          }
        } else if (msg.method === 'ui/notifications/tool-result') {
          if (msg.params?.structuredContent) renderSnapshot(msg.params.structuredContent);
        }
      });

      window.parent.postMessage({
        jsonrpc: '2.0', id: 1, method: 'ui/initialize',
        params: { protocolVersion: '2025-06-18', appInfo: { name: 'AgentPodTaskCard', version: '0.1.2' }, appCapabilities: {} }
      }, '*');
    })();
  </script>
</body>
</html>`;
}
