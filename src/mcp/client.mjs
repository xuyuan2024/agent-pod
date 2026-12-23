import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveDataPaths } from '../core/config.mjs';
import { isWindowsPipePath } from '../core/platform.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const READ_ONLY_METHODS = new Set([
  'ping',
  'list_agents',
  'get_task',
  'get_run_page',
  'list_tasks',
  'list_threads',
  'get_thread',
  'workbench_overview',
]);

export class HubRpcClient {
  constructor({ dataDir, role = 'mcp', tokenOverride = null } = {}) {
    this.paths = resolveDataPaths(dataDir);
    this.role = role;
    this.tokenOverride = tokenOverride;
  }

  #resolveTokenPath() {
    if (this.role === 'admin') return this.paths.adminTokenPath;
    if (this.role === 'hook') return this.paths.hookTokenPath;
    return this.paths.mcpTokenPath;
  }

  async call(method, params = {}, { timeoutMs = 110000 } = {}) {
    // Respect user Sidecar lifecycle: NEVER auto-spawn Hub if stopped/disabled.
    // Retry transient connect errors only before bytes are sent (or for read-only / idempotent calls).
    const maxAttempts = existsSync(this.paths.hubMetaPath) ? 4 : 1;
    const tokenPath = this.#resolveTokenPath();
    let lastErr = null;

    const isPipe = isWindowsPipePath(this.paths.socketPath);
    const makeHubStoppedErr = () => Object.assign(
      new Error(
        'HUB_DISABLED_OR_STOPPED: Agent Pod Hub daemon is not running. Enable "Agent Pod Hub" in the Antigravity Sidecars/Automations panel (sidecar://dashboard) or start `bin/agent-pod.mjs hub`.'
      ),
      { code: 'HUB_DISABLED_OR_STOPPED' }
    );

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if ((!isPipe && !existsSync(this.paths.socketPath)) || (!this.tokenOverride && !existsSync(tokenPath))) {
        lastErr = makeHubStoppedErr();
      } else {
        try {
          const authToken = this.tokenOverride ?? readFileSync(tokenPath, 'utf8').trim();
          return await this.#sendOnce({ authToken, method, params, timeoutMs });
        } catch (err) {
          lastErr = (isPipe && err?.code === 'ENOENT') ? makeHubStoppedErr() : err;
          const canRetryAfterSend = READ_ONLY_METHODS.has(method) || Boolean(params?.idempotency_key);
          const retryableConnect = ['ENOENT', 'ECONNREFUSED', 'EBUSY', 'EACCES'].includes(err?.code);
          const retryablePipe = ['EPIPE', 'ECONNRESET'].includes(err?.code) && (!err.requestSent || canRetryAfterSend);
          if (!retryableConnect && !retryablePipe) {
            throw lastErr;
          }
        }
      }
      if (attempt < maxAttempts) {
        await sleep(250 * attempt);
      }
    }

    throw lastErr;
  }

  #sendOnce({ authToken, method, params, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const reqId = randomUUID();
      const conn = net.createConnection(this.paths.socketPath);
      const decoder = new StringDecoder('utf8');
      let buf = '';
      let settled = false;
      let requestSent = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        conn.destroy();
        reject(Object.assign(new Error(`Hub RPC timeout after ${timeoutMs}ms (${method})`), { code: 'HUB_RPC_TIMEOUT' }));
      }, timeoutMs);

      conn.on('connect', () => {
        requestSent = true;
        conn.write(
          JSON.stringify({
            id: reqId,
            auth_token: authToken,
            method,
            params,
          }) + '\n'
        );
      });

      conn.on('data', (chunk) => {
        buf += decoder.write(chunk);
        const nl = buf.indexOf('\n');
        if (nl !== -1 && !settled) {
          settled = true;
          clearTimeout(timer);
          const line = buf.slice(0, nl);
          conn.end();
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            reject(new Error('Invalid JSON response from Hub'));
            return;
          }
          if (msg.error) {
            const err = new Error(msg.error.message || 'Hub RPC error');
            err.code = msg.error.code || 'HUB_RPC_ERROR';
            reject(err);
          } else {
            resolve(msg.result);
          }
        }
      });

      conn.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err.requestSent = requestSent;
        reject(err);
      });

      conn.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const err = Object.assign(new Error('Hub socket closed before response'), { code: 'EPIPE' });
          err.requestSent = requestSent;
          reject(err);
        }
      });
    });
  }
}
