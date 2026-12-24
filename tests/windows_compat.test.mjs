import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  IS_WIN,
  pathCompareKey,
  isSubpathOrEqual,
  isWindowsPipePath,
  isWindowsReservedBasename,
  isDirectEntrypoint,
} from '../src/core/platform.mjs';
import {
  buildSafeChildEnv,
  getStandardBinDirs,
  resolveExecutable,
  resolveNodeRuntime,
  resolveSpawnCommand,
} from '../src/core/adapters/base.mjs';
import {
  CodexAdapter,
  buildWorkspaceFilesystemToml,
  resolveWinProbeNodePath,
} from '../src/core/adapters/codex.mjs';
import { AntigravityAdapter, estimateWinCommandLineLength } from '../src/core/adapters/antigravity.mjs';
import { terminateProcessTree, isPidAlive, getWinPowerShellPath, getWinTaskkillPath } from '../src/core/proc.mjs';
import { normalizeBotSlug, normalizeGroupSlug } from '../src/core/memory.mjs';
import { signSupervisorReceipt, sha256Hex } from '../src/core/crypto.mjs';
import { AgentPodHub } from '../src/core/hub.mjs';
import { createStudioApi } from '../sidecars/studio/api.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeExecutable(dir, name, scriptBody) {
  const p = join(dir, name);
  writeFileSync(p, scriptBody, 'utf8');
  chmodSync(p, 0o755);
  return p;
}

function collectTransitiveLocalImports(entryPath, seen = new Set()) {
  const abs = resolve(entryPath);
  if (seen.has(abs)) return seen;
  seen.add(abs);
  const src = readFileSync(abs, 'utf8');
  for (const m of src.matchAll(/(?:import|export)\s+[^"'\n]*from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
    const spec = m[1] || m[2];
    if (spec.startsWith('.')) {
      collectTransitiveLocalImports(resolve(dirname(abs), spec), seen);
    }
  }
  return seen;
}

test('platform.mjs: Win32 path matching, pipes, reserved basenames, and direct entrypoint', () => {
  assert.equal(isSubpathOrEqual('C:\\Users\\Alice\\Repo\\sub', 'c:/users/alice/repo', { platform: 'win32' }), true);
  assert.equal(isSubpathOrEqual('\\\\?\\C:\\Users\\Alice\\Repo', 'c:\\users\\alice', { platform: 'win32' }), true);
  assert.equal(isSubpathOrEqual('C:\\Users\\Alice', 'C:\\', { platform: 'win32' }), true);
  assert.equal(isSubpathOrEqual('C:\\', 'c:\\', { platform: 'win32' }), true);
  assert.equal(isSubpathOrEqual('D:\\Users\\Alice', 'C:\\', { platform: 'win32' }), false);
  assert.equal(isSubpathOrEqual('D:\\proj', 'C:\\proj', { platform: 'win32' }), false);
  assert.equal(isSubpathOrEqual('C:\\Users\\Alice2', 'C:\\Users\\Alice', { platform: 'win32' }), false);

  assert.equal(isWindowsPipePath('\\\\.\\pipe\\agent-pod-1234'), true);
  assert.equal(isWindowsPipePath('\\\\?\\pipe\\agent-pod-1234'), true);
  assert.equal(isWindowsPipePath('/tmp/hub.sock'), false);
  assert.equal(isWindowsPipePath('C:\\pipe\\hub'), false);

  for (const bad of ['CON', 'con.txt', 'PRN', 'aux.json', 'NUL', 'COM1', 'lpt9.log', ' nul ']) {
    assert.equal(isWindowsReservedBasename(bad), true, bad);
  }
  for (const ok of ['console.js', 'com0', 'lpt10', 'my-nul.txt', 'normal']) {
    assert.equal(isWindowsReservedBasename(ok), false, ok);
  }

  const selfPath = fileURLToPath(import.meta.url);
  assert.equal(isDirectEntrypoint(import.meta.url, selfPath), true);
  assert.equal(isDirectEntrypoint(import.meta.url, join(REPO_ROOT, 'bin', 'run-node.mjs')), false);
  assert.equal(isDirectEntrypoint(import.meta.url, ''), false);
});

test('adapters/base.mjs: Win32 buildSafeChildEnv, resolveExecutable, and resolveSpawnCommand', (t) => {
  const winEnv = buildSafeChildEnv({
    platform: 'win32',
    runTmpDir: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\run-1',
    env: {
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\Alice',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      SECRET_TOKEN: 'should-not-leak',
    },
    extraEnv: { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1' },
    homedirFn: () => 'C:\\Users\\Alice',
  });
  assert.equal(winEnv.PATH.includes(';'), true);
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.USERPROFILE, 'C:\\Users\\Alice');
  assert.equal(winEnv.TEMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp\\run-1');
  assert.equal(winEnv.TMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp\\run-1');
  assert.equal(winEnv.GIT_CONFIG_GLOBAL, 'NUL');
  assert.equal(winEnv.SECRET_TOKEN, undefined);
  assert.throws(
    () => buildSafeChildEnv({ platform: 'win32', extraEnv: { GIT_CONFIG_GLOBAL: '/dev/null' }, homedirFn: () => 'C:\\Users\\Alice' }),
    /GIT_CONFIG_GLOBAL/
  );

  const binDir = makeTempDir(t, 'pod-win-bin-');
  writeFileSync(join(binDir, 'tool'), '#!/bin/sh\n', 'utf8');
  assert.equal(resolveExecutable('tool', { platform: 'win32', pathDirs: [binDir] }), null);
  writeFileSync(join(binDir, 'tool.cmd'), '@echo off\r\n', 'utf8');
  assert.equal(resolveExecutable('tool', { platform: 'win32', pathDirs: [binDir] }), join(binDir, 'tool.cmd'));
  writeFileSync(join(binDir, 'tool.exe'), 'MZ', 'utf8');
  assert.equal(resolveExecutable('tool', { platform: 'win32', pathDirs: [binDir] }), join(binDir, 'tool.exe'));

  // npm Node .cmd shim unwrap
  const cliJs = join(binDir, 'node_modules', 'demo', 'cli.js');
  mkdirSync(dirname(cliJs), { recursive: true });
  writeFileSync(cliJs, 'console.log(1);\n', 'utf8');
  const npmShim = join(binDir, 'demo.cmd');
  writeFileSync(npmShim, '@ECHO off\r\n"%_prog%" --no-warnings "%dp0%\\node_modules\\demo\\cli.js" %*\r\n', 'utf8');
  const unwrapped = resolveSpawnCommand(npmShim, ['--version'], { platform: 'win32', nodeExecPath: 'C:\\nodejs\\node.exe' });
  assert.equal(unwrapped.cmd, 'C:\\nodejs\\node.exe');
  assert.deepEqual(unwrapped.args, ['--no-warnings', cliJs, '--version']);

  // opencode .cmd -> native .exe unwrap
  const ocJs = join(binDir, 'node_modules', 'opencode-ai', 'bin', 'opencode');
  const ocExe = join(binDir, 'node_modules', 'opencode-windows-x64', 'bin', 'opencode.exe');
  mkdirSync(dirname(ocJs), { recursive: true });
  mkdirSync(dirname(ocExe), { recursive: true });
  writeFileSync(ocJs, '#!/usr/bin/env node\n', 'utf8');
  writeFileSync(ocExe, 'MZ', 'utf8');
  const ocShim = join(binDir, 'opencode.cmd');
  writeFileSync(ocShim, '"%_prog%" "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n', 'utf8');
  const unwrappedOc = resolveSpawnCommand(ocShim, ['run', 'hi'], { platform: 'win32', arch: 'x64' });
  assert.equal(unwrappedOc.cmd, ocExe);
  assert.deepEqual(unwrappedOc.args, ['run', 'hi']);

  // Unknown .cmd fails closed
  const badShim = join(binDir, 'unknown.cmd');
  writeFileSync(badShim, '@echo off\r\npowershell -Command "echo hi" %*\r\n', 'utf8');
  assert.throws(
    () => resolveSpawnCommand(badShim, ['a'], { platform: 'win32' }),
    (err) => err?.code === 'UNSUPPORTED_CMD_SHIM'
  );

  // P2-5: resolveNodeRuntime skips earlier node.cmd/node.bat and selects standalone node.exe (or falls back to execPath)
  const shimOnlyNodeDir = makeTempDir(t, 'pod-win-node-cmd-');
  const standaloneNodeDir = makeTempDir(t, 'pod-win-node-');
  const emptyDir = makeTempDir(t, 'pod-win-empty-');
  writeFileSync(join(shimOnlyNodeDir, 'node.cmd'), '@echo off\r\n', 'utf8');
  writeFileSync(join(shimOnlyNodeDir, 'node.bat'), '@echo off\r\n', 'utf8');
  const standaloneNodeExe = join(standaloneNodeDir, 'node.exe');
  writeFileSync(standaloneNodeExe, 'MZ', 'utf8');
  assert.equal(
    resolveNodeRuntime({ platform: 'win32', isElectron: true, pathDirs: [shimOnlyNodeDir, standaloneNodeDir] }),
    standaloneNodeExe
  );
  assert.equal(
    resolveNodeRuntime({ platform: 'win32', isElectron: true, pathDirs: [shimOnlyNodeDir] }),
    process.execPath
  );
  assert.equal(
    resolveNodeRuntime({ platform: 'win32', isElectron: true, pathDirs: [emptyDir] }),
    process.execPath
  );
  const electronUnwrapped = resolveSpawnCommand(npmShim, ['--version'], {
    platform: 'win32',
    isElectron: true,
    pathDirs: [shimOnlyNodeDir, standaloneNodeDir],
  });
  assert.equal(electronUnwrapped.cmd, standaloneNodeExe);
});

test('adapters/codex.mjs & antigravity.mjs: Win32 tmpdir in homedir, Win 10 degraded Codex, and Antigravity fallback', (t) => {
  const root = makeTempDir(t, 'pod-win-adp-');
  const fakeHome = join(root, 'UserHome');
  const fakeWinTmp = join(fakeHome, 'AppData', 'Local', 'Temp');
  const fakeRunTmp = join(fakeWinTmp, 'run-42');
  const fakeWork = join(root, 'repo');
  const fakeData = join(fakeHome, 'PersonalBots');
  for (const d of [fakeRunTmp, fakeWork, fakeData]) mkdirSync(d, { recursive: true });

  const winToml = buildWorkspaceFilesystemToml({
    realWorkspaceCwd: fakeWork,
    realDataRoot: fakeData,
    writePolicy: 'workspace_write',
    realRunTmpDir: fakeRunTmp,
    platform: 'win32',
    realHomeOverride: fakeHome,
    osTmpRealOverride: fakeWinTmp,
  });
  assert.equal(winToml.includes(JSON.stringify(fakeRunTmp)), true);
  assert.throws(
    () => buildWorkspaceFilesystemToml({
      realWorkspaceCwd: fakeWork,
      realDataRoot: fakeData,
      writePolicy: 'workspace_write',
      realRunTmpDir: fakeRunTmp,
      platform: 'darwin',
      realHomeOverride: fakeHome,
      osTmpRealOverride: fakeWinTmp,
    }),
    /FORBIDDEN_RUN_TMP_DIR/
  );

  // Win 10 degraded Codex fallback (valid flags, sandbox probe fails)
  const fakeCodex = makeFakeExecutable(root, 'fake-codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  echo "--config --ignore-user-config --ignore-rules --disable --ephemeral --json"; exit 0
fi
echo "sandbox unsupported on win10" >&2; exit 1
`);
  const codexWin10 = new CodexAdapter({ platform: 'win32', releaseStr: '10.0.19045', binaryOverride: fakeCodex });
  const caps = codexWin10.getCapabilities();
  assert.equal(caps.available, true);
  assert.equal(caps.isolation_mode, 'codex_windows_cli_sandbox_degraded');
  const roInv = codexWin10.buildInvocation({ prompt: 'inspect', cwd: fakeWork, writePolicy: 'readonly' });
  assert.equal(roInv.args.includes('--sandbox') && roInv.args.includes('read-only'), true);
  assert.equal(roInv.extraEnv.GIT_CONFIG_GLOBAL, 'NUL');
  assert.deepEqual(roInv.pathPrepend, []);
  const rwInv = codexWin10.buildInvocation({ prompt: 'edit', cwd: fakeWork, writePolicy: 'workspace_write' });
  assert.equal(rwInv.args.includes('--sandbox') && rwInv.args.includes('workspace-write'), true);

  // P1-2: Win 11 24H2+ stays strictly fail-closed when read isolation fails
  const codexWin11Fail = new CodexAdapter({ platform: 'win32', releaseStr: '10.0.26100', binaryOverride: fakeCodex });
  const win11Caps = codexWin11Fail.getCapabilities();
  assert.equal(win11Caps.available, false);
  assert.equal(win11Caps.isolation_mode, 'unverified_disabled');
  assert.throws(() => codexWin11Fail.buildInvocation({ prompt: 'inspect', cwd: fakeWork, writePolicy: 'readonly' }));

  // P1-2: Win 10 with readIso && !writeIso stays readonly-only (no silent degraded workspace_write)
  const fakeCodexRoOnly = makeFakeExecutable(root, 'fake-codex-ro', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  echo "--config --ignore-user-config --ignore-rules --disable --ephemeral --json"; exit 0
fi
if [ "$1" = "sandbox" ] && [ "$2" = "--help" ]; then echo "windows"; exit 0; fi
case "$*" in
  *"-P pod_ro"*"pub.txt"*) echo "OK"; exit 0 ;;
  *"-P pod_ro"*) echo "Access is denied" >&2; exit 1 ;;
  *) echo "pod_rw denied" >&2; exit 1 ;;
esac
`);
  const codexWin10Ro = new CodexAdapter({ platform: 'win32', releaseStr: '10.0.19045', binaryOverride: fakeCodexRoOnly });
  const roOnlyCaps = codexWin10Ro.getCapabilities();
  assert.equal(roOnlyCaps.available, true);
  assert.equal(roOnlyCaps.seatbelt_read_isolation_verified, true);
  assert.equal(roOnlyCaps.seatbelt_workspace_write_verified, false);
  assert.deepEqual(roOnlyCaps.supported_write_policies, ['readonly']);
  assert.throws(() => codexWin10Ro.buildInvocation({ prompt: 'edit', cwd: fakeWork, writePolicy: 'workspace_write' }));

  // Antigravity Win 10 vs Win 11 24H2 + >20k-char & quote-heavy P2-7 NDJSON stdin fallback
  const fakeAgy = makeFakeExecutable(root, 'fake-agy', '#!/bin/sh\necho "agy 1.2.3"\n');
  const agyWin10 = new AntigravityAdapter({ binaryOverride: fakeAgy, platform: 'win32', releaseStr: '10.0.19045' });
  assert.equal(agyWin10.getCapabilities().isolation_mode, 'cli_plan_mode_win10');
  assert.equal(agyWin10.buildArgs().includes('--sandbox'), false);
  const shortInv = agyWin10.buildInvocation({ prompt: 'hello', cwd: fakeWork });
  assert.equal(shortInv.args.includes('-p'), true);
  assert.equal(shortInv.stdinPrompt, '');
  const longPrompt = 'A'.repeat(20_500);
  const longInv = agyWin10.buildInvocation({ prompt: longPrompt, cwd: fakeWork });
  assert.equal(longInv.args.includes('--input-format') && longInv.args.includes('stream-json'), true);
  assert.equal(longInv.args.includes('-p'), false);
  const parsedNdjson = JSON.parse(longInv.stdinPrompt.trim());
  assert.equal(parsedNdjson.event, 'user');
  assert.equal(parsedNdjson.message.content.includes(longPrompt), true);

  const quoteHeavyPrompt = '"'.repeat(14_000);
  assert.equal(quoteHeavyPrompt.length < 20_000, true);
  assert.equal(estimateWinCommandLineLength(['agy.exe', '-p', quoteHeavyPrompt]) > 24_000, true);
  const quoteInv = agyWin10.buildInvocation({ prompt: quoteHeavyPrompt, cwd: fakeWork });
  assert.equal(quoteInv.args.includes('--input-format') && quoteInv.args.includes('stream-json'), true);
  assert.equal(quoteInv.args.includes('-p'), false);
  assert.equal(JSON.parse(quoteInv.stdinPrompt.trim()).message.content.includes(quoteHeavyPrompt), true);

  const agyWin11 = new AntigravityAdapter({ binaryOverride: fakeAgy, platform: 'win32', releaseStr: '10.0.26100' });
  assert.equal(agyWin11.getCapabilities().isolation_mode, 'cli_plan_sandbox');
  assert.equal(agyWin11.buildArgs().includes('--sandbox'), true);
});

test('hooks/pre_tool_use.mjs & mcp/server.mjs: async stdin, %3A URI normalization, and zero node:sqlite imports', async (t) => {
  for (const rel of ['src/hooks/pre_tool_use.mjs', 'src/mcp/server.mjs']) {
    const files = collectTransitiveLocalImports(join(REPO_ROOT, rel));
    for (const f of files) {
      assert.equal(readFileSync(f, 'utf8').includes('node:sqlite'), false, `unexpected node:sqlite in ${f}`);
    }
  }

  const root = makeTempDir(t, 'pod-win-hook-');
  const runtimeDir = join(root, '.runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'hub.hook.token'), 'test-hook-token\n', 'utf8');
  const sockPath = join(root, 'h.sock');
  let capturedParams = null;

  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const req = JSON.parse(buf.slice(0, nl));
        capturedParams = req.params;
        conn.end(JSON.stringify({ id: req.id, result: { allow: true, ticket_id: 'tkt_win_1' } }) + '\n');
      }
    });
  });
  await new Promise((res) => server.listen(sockPath, res));
  t.after(() => server.close());

  const hookPayload = {
    conversationId: 'conv-win-1',
    workspacePaths: ['file:///c%3A/Users/Alice/Repo', pathToFileURL(root).href],
    toolCall: { id: 'tc-1', name: 'mcp_agent-pod_hub_pod_submit', args: { prompt: 'hi' } },
  };
  const hookRes = await new Promise((res, rej) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'src/hooks/pre_tool_use.mjs')], {
      env: { ...process.env, AGENT_POD_DATA_DIR: root, AGENT_POD_SOCKET_PATH: sockPath },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', rej);
    child.on('close', (status) => res({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(hookPayload));
  });
  assert.equal(hookRes.status, 0, hookRes.stderr);
  const out = JSON.parse(hookRes.stdout);
  assert.equal(out.decision, 'allow');
  assert.equal(out.overwrite._pod_ticket, 'tkt_win_1');
  assert.equal(capturedParams.trusted_workspace_roots.some((r) => r.includes('c:/Users/Alice/Repo') || r.includes('c:\\Users\\Alice\\Repo')), true);
  assert.equal(capturedParams.trusted_workspace_roots.includes(root), true);
});

test('sidecars/studio/api.mjs & app.js: %3A URI, .gemini case-insensitive block, and backslash basename', async (t) => {
  const root = makeTempDir(t, 'pod-win-studio-');
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const apiSrc = readFileSync(join(REPO_ROOT, 'sidecars/studio/api.mjs'), 'utf8');
  assert.match(apiSrc, /file:\\\/\\\/\\\/\(\[a-zA-Z\]\)%3\[aA\]/);

  const studio = createStudioApi({ dataDir, defaultCwd: wsDir });
  assert.equal(await studio.resolveWorkspaceCwd('', pathToFileURL(wsDir).href, [wsDir]), wsDir);
  assert.equal(await studio.resolveWorkspaceCwd('', 'file:///c%3A/nonexistent-win-dir', [wsDir]), wsDir);
  assert.equal(await studio.resolveWorkspaceCwd(join(homedir(), '.gemini'), '', [wsDir]), wsDir);
  assert.equal(await studio.resolveWorkspaceCwd(join(homedir(), '.GEMINI'), '', [wsDir]), wsDir);
  assert.equal(isSubpathOrEqual('C:\\Users\\Alice\\.GEMINI\\antigravity', 'C:\\Users\\Alice\\.gemini', { platform: 'win32' }), true);

  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars/studio/app.js'), 'utf8');
  assert.equal(appSrc.includes("cwd.replace(/[/\\\\]+$/, '').split(/[/\\\\]/).pop() || cwd"), true);
  const basenameOf = (cwd) => cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || cwd;
  assert.equal(basenameOf('C:\\Users\\Alice\\MyRepo\\'), 'MyRepo');
  assert.equal(basenameOf('C:\\Users\\Alice\\MyRepo'), 'MyRepo');
  assert.equal(basenameOf('/Users/alice/repo/'), 'repo');
});

test('bin/run-node.mjs: node:sqlite capability probe, docs >= 22.13, in-process execution, and argv preservation', async (t) => {
  const runnerSrc = readFileSync(join(REPO_ROOT, 'bin/run-node.mjs'), 'utf8');
  assert.match(runnerSrc, /await import\(['"]node:sqlite['"]\)/);
  assert.match(runnerSrc, /import\("node:sqlite"\)/);
  assert.match(readFileSync(join(REPO_ROOT, 'README.md'), 'utf8'), /Node\.js >= 22\.13\.0/);
  assert.match(readFileSync(join(REPO_ROOT, 'skills/agent-pod/SKILL.md'), 'utf8'), /Node\.js >= 22\.13\.0/);

  const root = makeTempDir(t, 'pod-win-runner-');
  const probeScript = join(root, 'probe.mjs');
  writeFileSync(
    probeScript,
    'process.stdout.write(JSON.stringify({ pid: process.pid, argv: process.argv }));\n',
    'utf8'
  );
  const { status, stdout, stderr, childPid } = await new Promise((res, rej) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'bin/run-node.mjs'), probeScript, '--flag', 'value with spaces']);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', rej);
    child.on('close', (code) => res({ status: code, stdout: out, stderr: err, childPid: child.pid }));
  });
  assert.equal(status, 0, stderr);
  const res = JSON.parse(stdout);
  assert.equal(res.pid, childPid);
  assert.equal(res.argv[0], process.execPath);
  assert.equal(res.argv[1], probeScript);
  assert.deepEqual(res.argv.slice(2), ['--flag', 'value with spaces']);
});

test('Codex review regressions: proc.mjs { ok } contract, memory.mjs macOS @aux slugs, and mcp/server.mjs stdout drain on EOF', async () => {
  // P1-3: terminateProcessTree returns { ok: boolean }
  const noopRes = await terminateProcessTree(0);
  assert.equal(typeof noopRes, 'object');
  assert.equal(noopRes.ok, true);

  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  assert.equal(isPidAlive(sleeper.pid), true);
  const killRes = await terminateProcessTree(sleeper.pid, 500);
  assert.equal(killRes.ok, true);
  assert.equal(isPidAlive(sleeper.pid), false);

  // P2-6: on macOS (!IS_WIN), reserved Windows device names like @aux remain valid slugs
  if (!IS_WIN) {
    assert.equal(normalizeBotSlug('@aux'), '@aux');
    assert.equal(normalizeGroupSlug('@aux'), '@aux');
  }

  // P2-4: 100 tools/list requests + immediate stdin EOF with delayed reader must drain all 100 untruncated responses
  const mcp = spawn(process.execPath, [join(REPO_ROOT, 'src/mcp/server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  mcp.stdout.pause();
  const payload = Array.from({ length: 100 }, (_, i) =>
    JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list', params: {} })
  ).join('\n') + '\n';
  mcp.stdin.end(payload);

  await new Promise((r) => setTimeout(r, 120));
  const { status, stdout, stderr } = await new Promise((res, rej) => {
    const chunks = [];
    let err = '';
    mcp.stdout.on('data', (d) => chunks.push(d));
    mcp.stderr.on('data', (d) => { err += d.toString('utf8'); });
    mcp.on('error', rej);
    mcp.on('close', (code) => res({ status: code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: err }));
    mcp.stdout.resume();
  });
  assert.equal(status, 0, stderr);
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 100);
  const ids = lines.map((line) => {
    const msg = JSON.parse(line);
    assert.equal(Array.isArray(msg.result?.tools), true);
    return msg.id;
  });
  assert.deepEqual(ids, Array.from({ length: 100 }, (_, i) => i + 1));
});

test('P1-3: signed receipt with cleanup_failed=true interrupts workspace_write run, invalidates session, and activates quarantine', async (t) => {
  const root = makeTempDir(t, 'pod-win-p13-');
  const dataDir = join(root, 'data');
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  let hubStopped = false;
  t.after(async () => { if (!hubStopped) await hub.stop(); });

  const runDir = join(hub.paths.runsDir, 'run_p13_cleanup');
  mkdirSync(runDir, { recursive: true });
  const eventsPath = join(runDir, 'events.jsonl');
  const receiptPath = join(runDir, 'receipt.json');
  const eventsBuf = Buffer.from(JSON.stringify({ type: 'turn.completed' }) + '\n', 'utf8');
  writeFileSync(eventsPath, eventsBuf);

  const signedReceipt = signSupervisorReceipt(hub.receiptKey, {
    task_id: 'tsk_p13_cleanup',
    run_id: 'run_p13_cleanup',
    attempt_id: 'att_p13_cleanup',
    provider: 'mock_rw',
    status: 'SUCCEEDED',
    exit_code: 0,
    signal: null,
    events_sha256: sha256Hex(eventsBuf),
    events_bytes: eventsBuf.length,
    events_overflow: false,
    events_write_error: null,
    cleanup_failed: true,
    cleanup_error: 'taskkill failed (exit 1)',
    finished_at: Date.now(),
  });
  writeFileSync(receiptPath, JSON.stringify(signedReceipt), 'utf8');

  const now = Date.now();
  hub.db.prepare(
    "INSERT INTO threads (thread_id, title, owner_type, owner_slug, default_cwd, status, created_at, updated_at) VALUES ('thr_p13', 'P13', 'adhoc', '@mock_rw', ?, 'ACTIVE', ?, ?)"
  ).run(workDir, now, now);
  hub.db.prepare(
    "INSERT INTO provider_sessions (binding_id, thread_id, member_key, bot_slug, provider, provider_session_id, status, created_at, updated_at) VALUES ('bnd_p13', 'thr_p13', '@mock_rw', '@mock_rw', 'mock_rw', 'sess_p13_active', 'ACTIVE', ?, ?)"
  ).run(now, now);
  hub.db.prepare(
    "INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, status, created_at, updated_at) VALUES ('tsk_p13_cleanup', 'thr_p13', 'single', 'local_admin', 'hp13', 'edit file', ?, 'workspace_write', 'RUNNING', ?, ?)"
  ).run(workDir, now, now);
  hub.db.prepare(
    "INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, supervisor_pid, worker_pgid, receipt_path, events_path, updated_at) VALUES ('run_p13_cleanup', 'tsk_p13_cleanup', 1, '@mock_rw', 'mock_rw', 'att_p13_cleanup', 'RUNNING', 999999, 999999, ?, ?, ?)"
  ).run(receiptPath, eventsPath, now);

  await hub.recoverInFlightTasks();

  const runRow = hub.db.prepare("SELECT status, error_message FROM task_runs WHERE run_id = 'run_p13_cleanup'").get();
  assert.equal(runRow?.status, 'INTERRUPTED');
  assert.match(String(runRow?.error_message || ''), /taskkill failed \(exit 1\)/);

  const sessRow = hub.db.prepare("SELECT status FROM provider_sessions WHERE binding_id = 'bnd_p13'").get();
  assert.equal(sessRow?.status, 'INVALIDATED');

  const quarRow = hub.db.prepare("SELECT quarantine_id, status, reason FROM workspace_quarantines WHERE run_id = 'run_p13_cleanup'").get();
  assert.equal(quarRow?.status, 'ACTIVE');
  assert.match(String(quarRow?.reason || ''), /taskkill failed \(exit 1\)/);

  // 2nd Hub restart must keep quarantine ACTIVE and re-populate activeWorkspaceWriteLocks
  await hub.stop();
  hubStopped = true;

  const hub2 = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub2.start();
  t.after(() => hub2.stop());

  const quarAfterRestart = hub2.db.prepare("SELECT quarantine_id, status, reason FROM workspace_quarantines WHERE quarantine_id = ?").get(quarRow.quarantine_id);
  assert.equal(quarAfterRestart?.status, 'ACTIVE');
  assert.equal(hub2.activeWorkspaceWriteLocks.get(pathCompareKey(workDir)), 'run_p13_cleanup');

  await assert.rejects(
    () => hub2.clearWorkspaceQuarantine({ quarantine_id: quarRow.quarantine_id, force: false }),
    (err) => err?.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
  );

  await hub2.clearWorkspaceQuarantine({ quarantine_id: quarRow.quarantine_id, force: true });
  const quarCleared = hub2.db.prepare("SELECT status, release_reason FROM workspace_quarantines WHERE quarantine_id = ?").get(quarRow.quarantine_id);
  assert.equal(quarCleared?.status, 'RELEASED');
  assert.equal(quarCleared?.release_reason, 'admin_force_clear');
  assert.equal(hub2.activeWorkspaceWriteLocks.size, 0);
});

test('P1-3 edge: unprefixed quarantine (no receipt) persists newly discovered [UNVERIFIED_DESCENDANT_CLEANUP] across recovery & non-forced clear', async (t) => {
  const root = makeTempDir(t, 'pod-win-p13-edge-');
  const dataDir = join(root, 'data');
  const workDir1 = join(root, 'work1');
  const workDir2 = join(root, 'work2');
  mkdirSync(workDir1, { recursive: true });
  mkdirSync(workDir2, { recursive: true });

  const hub1 = new AgentPodHub({
    dataDir,
    enableTestMock: true,
    fenceWorkerProcessesAdapter: async ({ attemptId }) => ({
      fenced: false,
      unverifiedAlive: true,
      reason: `[UNVERIFIED_DESCENDANT_CLEANUP] taskkill failed for ${attemptId}`,
    }),
  });
  await hub1.start();
  let hub1Stopped = false;
  t.after(async () => { if (!hub1Stopped) await hub1.stop(); });

  const now = Date.now();
  // 1) Recovery path: unprefixed ACTIVE quarantine (no receipt) discovers unverified descendant cleanup
  hub1.db.prepare(
    "INSERT INTO workspace_quarantines (quarantine_id, cwd, task_id, run_id, attempt_id, worker_pgid, reason, status, created_at) VALUES ('quar_rec_1', ?, 'tsk_rec_1', 'run_rec_1', 'att_rec_1', 999999, 'Initial orphan fence', 'ACTIVE', ?)"
  ).run(workDir1, now);

  await hub1.recoverInFlightTasks();
  const recRow = hub1.db.prepare("SELECT status, reason FROM workspace_quarantines WHERE quarantine_id = 'quar_rec_1'").get();
  assert.equal(recRow?.status, 'ACTIVE');
  assert.equal(recRow?.reason.startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]'), true);

  // 2) Non-forced clear path: unprefixed ACTIVE quarantine (no receipt) discovers unverified descendant cleanup
  hub1.db.prepare(
    "INSERT INTO workspace_quarantines (quarantine_id, cwd, task_id, run_id, attempt_id, worker_pgid, reason, status, created_at) VALUES ('quar_clr_1', ?, 'tsk_clr_1', 'run_clr_1', 'att_clr_1', 999998, 'Initial clear fence', 'ACTIVE', ?)"
  ).run(workDir2, now);

  await assert.rejects(
    () => hub1.clearWorkspaceQuarantine({ quarantine_id: 'quar_clr_1', force: false }),
    (err) => err?.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
  );
  const clrRow = hub1.db.prepare("SELECT status, reason FROM workspace_quarantines WHERE quarantine_id = 'quar_clr_1'").get();
  assert.equal(clrRow?.status, 'ACTIVE');
  assert.equal(clrRow?.reason.startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]'), true);

  // 3) Restart with default real fenceWorkerProcesses (sees dead PIDs 999999/999998): BOTH must stay ACTIVE & locked!
  await hub1.stop();
  hub1Stopped = true;

  const hub2 = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub2.start();
  t.after(() => hub2.stop());

  assert.equal(hub2.db.prepare("SELECT status FROM workspace_quarantines WHERE quarantine_id = 'quar_rec_1'").get()?.status, 'ACTIVE');
  assert.equal(hub2.db.prepare("SELECT status FROM workspace_quarantines WHERE quarantine_id = 'quar_clr_1'").get()?.status, 'ACTIVE');
  assert.equal(hub2.activeWorkspaceWriteLocks.get(pathCompareKey(workDir1)), 'run_rec_1');
  assert.equal(hub2.activeWorkspaceWriteLocks.get(pathCompareKey(workDir2)), 'run_clr_1');

  await assert.rejects(
    () => hub2.clearWorkspaceQuarantine({ quarantine_id: 'quar_rec_1', force: false }),
    (err) => err?.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
  );
  await assert.rejects(
    () => hub2.clearWorkspaceQuarantine({ quarantine_id: 'quar_clr_1', force: false }),
    (err) => err?.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
  );

  // 4) Concurrent clearWorkspaceQuarantine race: 1st fence fails with [UNVERIFIED_DESCENDANT_CLEANUP] after delay,
  //    2nd sees dead PIDs -> per-quarantine lock serializes them so BOTH reject and row stays ACTIVE.
  await hub2.stop();
  let fenceCalls = 0;
  const hub3 = new AgentPodHub({
    dataDir: join(root, 'data_race'),
    enableTestMock: true,
    fenceWorkerProcessesAdapter: async () => {
      const callNum = ++fenceCalls;
      if (callNum === 1) {
        await new Promise((r) => setTimeout(r, 60));
        return {
          fenced: false,
          unverifiedAlive: true,
          reason: '[UNVERIFIED_DESCENDANT_CLEANUP] concurrent taskkill timeout',
        };
      }
      return { fenced: true, unverifiedAlive: false, reason: null };
    },
  });
  await hub3.start();
  t.after(() => hub3.stop());

  hub3.db.prepare(
    "INSERT INTO workspace_quarantines (quarantine_id, cwd, task_id, run_id, attempt_id, worker_pgid, reason, status, created_at) VALUES ('quar_race_1', ?, 'tsk_race_1', 'run_race_1', 'att_race_1', 999997, 'Initial race fence', 'ACTIVE', ?)"
  ).run(workDir1, Date.now());

  const [r1, r2] = await Promise.allSettled([
    hub3.clearWorkspaceQuarantine({ quarantine_id: 'quar_race_1', force: false }),
    hub3.clearWorkspaceQuarantine({ quarantine_id: 'quar_race_1', force: false }),
  ]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r1.reason?.code, 'WORKSPACE_QUARANTINE_STILL_ACTIVE');
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.reason?.code, 'WORKSPACE_QUARANTINE_STILL_ACTIVE');
  const raceRow = hub3.db.prepare("SELECT status, reason FROM workspace_quarantines WHERE quarantine_id = 'quar_race_1'").get();
  assert.equal(raceRow?.status, 'ACTIVE');
  assert.equal(raceRow?.reason.startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]'), true);
});

test('Win32 standard bin dirs, System32 absolute paths, and Scoop/symlink Node sandbox read grants', (t) => {
  const dirs = getStandardBinDirs({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Alice',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      NVM_SYMLINK: 'C:\\nvm4w\\nodejs',
      VOLTA_HOME: 'C:\\Volta',
      PNPM_HOME: 'C:\\pnpm',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      SystemRoot: 'C:\\Windows',
    },
    homedirFn: () => 'C:\\Users\\Alice',
  });
  const lower = new Set(dirs.map((d) => d.toLowerCase()));
  for (const expected of [
    'c:\\nvm4w\\nodejs',
    'c:\\volta\\bin',
    'c:\\pnpm',
    'c:\\users\\alice\\appdata\\local\\pnpm',
    'c:\\users\\alice\\appdata\\local\\programs\\nodejs',
    'c:\\users\\alice\\.cargo\\bin',
    'c:\\program files (x86)\\git\\cmd',
  ]) {
    assert.equal(lower.has(expected), true, `missing expected Win32 bin dir: ${expected}`);
  }

  assert.equal(
    getWinPowerShellPath({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, existsSyncFn: () => true }),
    'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  );
  assert.equal(
    getWinPowerShellPath({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, existsSyncFn: () => false }),
    'powershell.exe'
  );
  assert.equal(
    getWinTaskkillPath({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, existsSyncFn: () => true }),
    'D:\\Windows\\System32\\taskkill.exe'
  );
  assert.equal(
    getWinTaskkillPath({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, existsSyncFn: () => false }),
    'taskkill'
  );

  // Scoop shim & symlinked node.exe resolve to canonical target dir and receive read grant under denied realHome
  const root = makeTempDir(t, 'pod-win-scoop-');
  const fakeHome = join(root, 'UserHome');
  const shimDir = join(fakeHome, 'scoop', 'shims');
  const realNodeDir = join(fakeHome, 'scoop', 'apps', 'nodejs', '22.14.0');
  const currentLink = join(fakeHome, 'scoop', 'apps', 'nodejs', 'current');
  const workDir = join(root, 'work');
  const dataDir = join(fakeHome, 'PersonalBots');
  for (const d of [shimDir, realNodeDir, workDir, dataDir]) mkdirSync(d, { recursive: true });
  const realNodeExe = join(realNodeDir, 'node.exe');
  writeFileSync(realNodeExe, 'MZ', 'utf8');
  symlinkSync(realNodeDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir');
  const shimExe = join(shimDir, 'node.exe');
  writeFileSync(shimExe, 'MZ', 'utf8');
  writeFileSync(join(shimDir, 'node.shim'), `path = "${join(currentLink, 'node.exe')}"\r\n`, 'utf8');

  const resolvedNode = resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: shimExe });
  assert.equal(resolvedNode, realNodeExe);

  const toml = buildWorkspaceFilesystemToml({
    realWorkspaceCwd: workDir,
    realDataRoot: dataDir,
    writePolicy: 'readonly',
    platform: 'win32',
    realHomeOverride: fakeHome,
    nodeExecPathOverride: shimExe,
  });
  assert.equal(toml.includes(`${JSON.stringify(realNodeDir)}="read"`), true);
  assert.equal(toml.includes(`${JSON.stringify(shimDir)}="read"`), true);

  // P1 hardening: reject non-node.exe targets, directories, relative targets, non-node shims, and drive roots
  const sshDir = join(fakeHome, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  const sshCfg = join(sshDir, 'config');
  writeFileSync(sshCfg, 'Host *\n', 'utf8');

  // 1) node.shim pointing to .ssh/config must be ignored
  const badShimDir = join(fakeHome, 'bad_shim');
  mkdirSync(badShimDir, { recursive: true });
  const badShimExe = join(badShimDir, 'node.exe');
  writeFileSync(badShimExe, 'MZ', 'utf8');
  writeFileSync(join(badShimDir, 'node.shim'), `path = "${sshCfg}"\r\n`, 'utf8');
  assert.equal(resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: badShimExe }), badShimExe);
  const badToml = buildWorkspaceFilesystemToml({
    realWorkspaceCwd: workDir,
    realDataRoot: dataDir,
    writePolicy: 'readonly',
    platform: 'win32',
    realHomeOverride: fakeHome,
    nodeExecPathOverride: badShimExe,
  });
  assert.equal(badToml.includes(JSON.stringify(sshDir)), false);

  // 2) node.shim pointing to a directory or relative path must be ignored
  writeFileSync(join(badShimDir, 'node.shim'), `path = "${sshDir}"\r\n`, 'utf8');
  assert.equal(resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: badShimExe }), badShimExe);
  writeFileSync(join(badShimDir, 'node.shim'), 'path = "relative/node.exe"\r\n', 'utf8');
  assert.equal(resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: badShimExe }), badShimExe);

  // 3) non-node.exe (e.g. Electron binary) must never parse a sibling .shim
  const helperExe = join(badShimDir, 'Antigravity.exe');
  writeFileSync(helperExe, 'MZ', 'utf8');
  writeFileSync(join(badShimDir, 'Antigravity.shim'), `path = "${realNodeExe}"\r\n`, 'utf8');
  assert.equal(resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: helperExe }), helperExe);

  // 4) drive root, extended-path drive root, UNC share root, and extended realHome must never receive a read grant
  for (const [candidate, forbiddenDir] of [
    ['C:\\node.exe', 'C:\\'],
    ['\\\\?\\C:\\node.exe', '\\\\?\\C:\\'],
    ['\\\\server\\share\\node.exe', '\\\\server\\share'],
    ['\\\\?\\UNC\\server\\share\\node.exe', '\\\\?\\UNC\\server\\share'],
    ['\\\\?\\C:\\Users\\Alice\\node.exe', '\\\\?\\C:\\Users\\Alice'],
  ]) {
    const rootToml = buildWorkspaceFilesystemToml({
      realWorkspaceCwd: workDir,
      realDataRoot: dataDir,
      writePolicy: 'readonly',
      platform: 'win32',
      realHomeOverride: 'C:\\Users\\Alice',
      nodeExecPathOverride: candidate,
    });
    assert.equal(rootToml.includes(`${JSON.stringify(forbiddenDir)}="read"`), false, `unexpected read grant for ${candidate}`);
    assert.equal(rootToml.includes(`${JSON.stringify(forbiddenDir + '\\')}="read"`), false, `unexpected trailing-slash read grant for ${candidate}`);
  }
});
