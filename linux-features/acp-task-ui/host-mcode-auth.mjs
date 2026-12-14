// The installed MiniMax CLI owns its OAuth state and token rotation. This
// maintenance probe initializes its ACP server without creating a session or
// sending a model prompt, then checks the observed expiry again.
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveMcodeSystemInstall } from './host-mcode-runtime.mjs';
import { assertSandboxRootExcludesHome, isTrustedSystemBubblewrap, isTrustedSystemExecutable } from './host-system-runtime.mjs';

const DEFAULT_CORE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'acp');
export const MIN_VALIDITY_MS = 60_000;
const AUTH_PROJECTION_WAIT_MS = 10_000;

export function safeAuthFailure(error) {
  const code = error?.code === 'MCODE_AUTH_OWNER_LOGIN_REQUIRED' ? error.code :
    error?.code === 'MCODE_AUTH_EXPIRY_UNKNOWN' ? error.code :
    error?.code === 'MCODE_AUTH_INSUFFICIENT_VALIDITY' ? error.code :
    error?.code === 'MCODE_AUTH_SANDBOX_UNAVAILABLE' ? error.code :
    error?.code === 'MCODE_AUTH_STORE_UNSAFE' ? error.code :
    error?.code === 'MCODE_AUTH_CLEANUP_UNCONFIRMED' ? error.code :
    error?.code === 'MCODE_AUTH_CANCELLED' ? error.code : 'MCODE_AUTH_REFRESH_FAILED';
  return { state: code, ok: false, ownerLoginRequired: code === 'MCODE_AUTH_OWNER_LOGIN_REQUIRED',
    ...(error?.cleanupUnconfirmed === true || code === 'MCODE_AUTH_CLEANUP_UNCONFIRMED'
      ? { cleanupUnconfirmed: true } : {}), providerModelPrompts: 0 };
}

const failure = code => Object.assign(new Error(code), { code });

// Only TLS to the MiniMax OAuth service leaves the network namespace. The
// installed CLI receives its credential directory, not the owner's HOME.
async function authSandbox({ home, install, connectAuth }) {
  if (!await isTrustedSystemBubblewrap(install.bwrap) || !await isTrustedSystemExecutable(install.socat))
    throw failure('MCODE_AUTH_SANDBOX_UNAVAILABLE');
  const authHome = path.join(home, '.minimax/auth');
  const info = await lstat(authHome);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || await realpath(authHome) !== authHome)
    throw failure('MCODE_AUTH_STORE_UNSAFE');
  await assertSandboxRootExcludesHome(install.cliRoot, home, 'MiniMax CLI');
  for (const directory of ['/usr', '/bin', '/lib'])
    await assertSandboxRootExcludesHome(directory, home, 'MiniMax auth system');
  try { await assertSandboxRootExcludesHome('/lib64', home, 'MiniMax auth system'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-auth-'));
  let server;
  const peers = new Set();
  let accepted = 0;
  try {
    const socket = path.join(root, 'auth.sock'), hosts = path.join(root, 'hosts');
    if (Buffer.byteLength(socket) > 103) throw failure('MCODE_AUTH_SANDBOX_UNAVAILABLE');
    await writeFile(hosts, '127.0.0.1 account.minimax.io\n', { mode: 0o600 });
    server = net.createServer(peer => {
      if (++accepted > 16 || peers.size >= 8) { peer.destroy(); return; }
      let upstream;
      try { upstream = connectAuth(); } catch { peer.destroy(); return; }
      peers.add(peer); peers.add(upstream);
      const close = () => { peer.destroy(); upstream.destroy(); };
      for (const stream of [peer, upstream]) {
        stream.setTimeout(30_000, close);
        stream.on('error', close);
        stream.on('close', () => peers.delete(stream));
      }
      peer.pipe(upstream).pipe(peer);
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    server.on('error', () => {});
    await chmod(socket, 0o600);
    const dirs = [];
    for (let current = path.dirname(authHome); current !== '/'; current = path.dirname(current)) dirs.unshift(current);
    const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-net',
      '--unshare-ipc', '--unshare-uts', '--clearenv', '--proc', '/proc',
      '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc', '--dir', '/opt/node-bin',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--ro-bind', hosts, '/etc/hosts',
      ...dirs.flatMap(directory => ['--dir', directory]), '--bind', authHome, authHome,
      '--dir', '/sandbox-home', '--ro-bind', root, '/broker', '--ro-bind', install.cliRoot, '/opt/mcode',
      '--ro-bind', install.node, '/opt/node-bin/node', '--ro-bind', install.socat, '/opt/mcode-socat',
      '--setenv', 'HOME', '/sandbox-home', '--setenv', 'MINIMAX_DATA_DIR', path.join(home, '.minimax'),
      '--setenv', 'PATH', '/opt/node-bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'MAVIS_REGION', 'en',
      '--setenv', 'MCODE_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT', 'https://account.minimax.io:18443/oauth2/device/code',
      '--setenv', 'MCODE_OAUTH_TOKEN_ENDPOINT', 'https://account.minimax.io:18443/oauth2/token',
      '--setenv', 'MCODE_OAUTH_REVOCATION_ENDPOINT', 'https://account.minimax.io:18443/oauth2/revoke',
      '--chdir', '/sandbox-home', '--', '/bin/sh', '-c',
      'set -eu; /opt/mcode-socat TCP-LISTEN:18443,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/broker/auth.sock >/dev/null 2>&1 & exec /opt/node-bin/node /opt/mcode/cli.js acp'];
    return { args, async close() {
      for (const peer of peers) peer.destroy();
      await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    } };
  } catch (error) {
    for (const peer of peers) peer.destroy();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function ensureMcodeAuth({ home = os.homedir(), coreDir = DEFAULT_CORE_DIR,
  readExpiry, signal, minValidityMs = MIN_VALIDITY_MS, resolveInstall = resolveMcodeSystemInstall,
  projectionWaitMs = AUTH_PROJECTION_WAIT_MS,
  connectAuth = () => net.connect({ host: 'account.minimax.io', port: 443, autoSelectFamily: false }) } = {}) {
  if (signal?.aborted) throw failure('MCODE_AUTH_CANCELLED');
  if (!Number.isSafeInteger(minValidityMs) || minValidityMs < 0 || minValidityMs > 24 * 60 * 60_000)
    throw failure('MCODE_AUTH_REFRESH_FAILED');
  if (typeof readExpiry !== 'function') throw failure('MCODE_AUTH_EXPIRY_UNKNOWN');
  const before = Date.parse((await readExpiry())?.expiresAt);
  if (!Number.isFinite(before)) throw failure('MCODE_AUTH_EXPIRY_UNKNOWN');
  const [install, { StdioJsonRpcTransport }, { AcpControlCore }] = await Promise.all([
    resolveInstall(home), import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href),
    import(pathToFileURL(path.join(coreDir, 'core.mjs')).href),
  ]);
  if (signal?.aborted) throw failure('MCODE_AUTH_CANCELLED');
  const sandbox = await authSandbox({ home, install, connectAuth });
  let transport;
  try {
  if (signal?.aborted) throw failure('MCODE_AUTH_CANCELLED');
  transport = new StdioJsonRpcTransport({ command: install.bwrap, args: sandbox.args, cwd: '/',
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, expectedExecutables: [install.bwrap, install.node] });
  let core;
  let rejectCancellation;
  const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
  const cancel = () => { try { transport.close(); } catch {} rejectCancellation(failure('MCODE_AUTH_CANCELLED')); };
  signal?.addEventListener('abort', cancel, { once: true });
  let operationError = null;
  try {
    await Promise.race([transport.ready({ timeoutMs: 5000 }), cancelled]);
    if (signal?.aborted) throw failure('MCODE_AUTH_CANCELLED');
    const id = 'mcode_auth_' + randomUUID().replaceAll('-', '');
    core = new AcpControlCore({ transport, connectionId: id, coreInstanceId: id,
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 20_000, clock: { schedule: setTimeout, cancel: clearTimeout } });
    await Promise.race([core.initialize(), cancelled]);
    if (signal?.aborted) throw failure('MCODE_AUTH_CANCELLED');
    // Mcode can acknowledge initialize before its background runtime projects
    // the renewed OAuth lease. Keep the confined process alive until that
    // projection is observable or the maintenance window expires.
    if (before - Date.now() < minValidityMs) {
      const deadline = Date.now() + projectionWaitMs;
      while (Date.now() < deadline) {
        const expiry = Date.parse((await Promise.race([readExpiry(), cancelled]))?.expiresAt);
        if (expiry > before && expiry - Date.now() >= minValidityMs) break;
        await Promise.race([delay(Math.min(100, Math.max(0, deadline - Date.now()))), cancelled]);
      }
    }
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    try { core?.shutdown(); } catch { /* The transport is closed below. */ }
    transport.close();
    const cleanup = await transport.reap({ exitGraceMs: 500, termGraceMs: 1000, killGraceMs: 1000 })
      .catch(() => ({ status: 'UNPROVEN' }));
    if (cleanup.status !== 'CONFIRMED_EMPTY') {
      if (operationError && typeof operationError === 'object') operationError.cleanupUnconfirmed = true;
      else throw failure('MCODE_AUTH_CLEANUP_UNCONFIRMED');
    }
  }
  const after = Date.parse((await readExpiry())?.expiresAt);
  if (!Number.isFinite(after)) throw failure('MCODE_AUTH_EXPIRY_UNKNOWN');
  if (after <= Date.now()) throw failure('MCODE_AUTH_REFRESH_FAILED');
  if (after - Date.now() < minValidityMs) throw failure('MCODE_AUTH_INSUFFICIENT_VALIDITY');
  return { state: 'MCODE_AUTH_READY', ok: true, cliVersion: install.cliVersion,
    refreshed: after > before, expiresAtMs: after,
    remainingSeconds: Math.floor((after - Date.now()) / 1000), providerModelPrompts: 0 };
  } finally { await sandbox.close(); }
}
