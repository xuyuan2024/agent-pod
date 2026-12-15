import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createStudioApi, getUiVersion } from './api.mjs';

const headers = { 'Cache-Control': 'no-store' };
const json = 'application/json; charset=utf-8';
const assets = new Map([
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
].map(([path, [file, type]]) => [path, {
  file, contentType: type + '; charset=utf-8',
}]));

function renderIndex() {
  const version = getUiVersion();
  return readFileSync(new URL('index.html', import.meta.url), 'utf8')
    .replace('/styles.css', `/styles.css?v=${version}`)
    .replace('/app.js', `/app.js?v=${version}`);
}

async function startSidecar() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const api = createStudioApi();
  app.page('/', renderIndex);
  for (const [path, { file, contentType }] of assets) {
    app.api(path, () => new Response(readFileSync(new URL(file, import.meta.url), 'utf8'), { contentType, headers }), 'GET');
  }
  for (const route of api.routes) {
    const [method, path] = route.split(' ');
    app.api(path, async (data, request) => {
      const input = method === 'GET' ? request?.query ?? data?.query ?? data : data;
      const params = input instanceof URLSearchParams ? Object.fromEntries(input) : input;
      const result = await api.handle(method, path, params ?? {});
      return new Response(JSON.stringify(result), { contentType: json, headers });
    }, method);
  }
  await app.run();
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.resume();
      throw Object.assign(new Error('JSON body exceeds 1 MiB'), { code: 'BODY_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export function createStandaloneServer(options = {}) {
  const api = createStudioApi(options);
  return createServer(async (req, res) => {
    const send = (status, body, type = json) => {
      res.writeHead(status, { ...headers, 'Content-Type': type });
      res.end(type === json ? JSON.stringify(body) : body);
    };
    try {
      const { host, origin } = req.headers;
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || (origin && origin !== 'http://' + host)) {
        return send(403, { ok: false, code: 'FORBIDDEN', error: 'Local requests only' });
      }
      const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET') {
        if (pathname === '/') return send(200, renderIndex(), 'text/html; charset=utf-8');
        const asset = assets.get(pathname);
        if (asset) return send(200, readFileSync(new URL(asset.file, import.meta.url), 'utf8'), asset.contentType);
        if (pathname === '/preload.js') return send(200, '// Studio standalone preload', 'text/javascript; charset=utf-8');
      }
      const params = req.method === 'POST' ? await readJson(req) : Object.fromEntries(searchParams);
      const result = await api.handle(req.method, pathname, params);
      send(result.code === 'NOT_FOUND' ? 404 : 200, result);
    } catch (error) {
      const large = error.code === 'BODY_TOO_LARGE';
      send(large ? 413 : 400, { ok: false, code: large ? error.code : 'INVALID_JSON', error: error.message });
    }
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  if (process.argv.includes('--standalone')) {
    createStandaloneServer().listen(Number(process.env.PORT || 4790), '127.0.0.1');
  } else {
    await startSidecar();
  }
}
