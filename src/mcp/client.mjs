import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveDataPaths } from '../core/config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HubRpcClient {
  constructor({ dataDir } = {}) {
    this.paths = resolveDataPaths(dataDir);
  }

  async call(method, params = {}, meta = {}, { timeoutMs = 110000 } = {}) {
    // Respect user Sidecar lifecycle: NEVER auto-spawn Hub if stopped/disabled.
    // Only do a brief retry if hub.meta.json exists (indicating Sidecar is mid-restart).
    const maxAttempts = existsSync(this.paths.hubMetaPath) ? 4 : 1;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!existsSync(this.paths.socketPath) || !existsSync(this.paths.tokenPath)) {
        lastErr = Object.assign(
          new Error(
            'HUB_DISABLED_OR_STOPPED: Agent Pod Hub daemon is not running. Enable "Agent Pod Hub" in the Antigravity Sidecars/Automations panel (sidecar://dashboard) or start `bin/agent-pod.mjs hub`.'
          ),
          { code: 'HUB_DISABLED_OR_STOPPED' }
        );
      } else {
        try {
          const authToken = readFileSync(this.paths.tokenPath, 'utf8').trim();
          return await this.#sendOnce({ authToken, method, params, meta, timeoutMs });
        } catch (err) {
          lastErr = err;
          if (err?.code && !['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(err.code)) {
            throw err;
          }
        }
      }
      if (attempt < maxAttempts) {
        await sleep(250 * attempt);
      }
    }

    throw lastErr;
  }

  #sendOnce({ authToken, method, params, meta, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const reqId = randomUUID();
      const conn = net.createConnection(this.paths.socketPath);
      let buf = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        conn.destroy();
        reject(Object.assign(new Error(`Hub RPC timeout after ${timeoutMs}ms (${method})`), { code: 'HUB_RPC_TIMEOUT' }));
      }, timeoutMs);

      conn.on('connect', () => {
        conn.write(
          JSON.stringify({
            id: reqId,
            auth_token: authToken,
            method,
            params,
            meta,
          }) + '\n'
        );
      });

      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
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
        reject(err);
      });

      conn.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(Object.assign(new Error('Hub socket closed before response'), { code: 'EPIPE' }));
        }
      });
    });
  }
}
