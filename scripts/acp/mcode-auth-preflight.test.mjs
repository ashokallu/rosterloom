import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { ensureMcodeAuth, safeAuthFailure } from './mcode-auth-preflight.mjs';

async function fixture(t, { rotate = false, rotateDelay = 0, expired = false, hang = false, tunnel = false, remaining = 120_000 } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-system-auth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cliRoot = path.join(home, 'system-cli'); await mkdir(cliRoot);
  const authHome = path.join(home, '.minimax/auth'); await mkdir(authHome, { recursive: true, mode: 0o700 });
  const expiryFile = path.join(authHome, 'expiry'), callsFile = path.join(authHome, 'calls');
  await writeFile(path.join(home, 'secret'), 'private fixture');
  await writeFile(expiryFile, String(Date.now() + (expired ? -1000 : remaining)));
  if (rotate) await writeFile(path.join(authHome, 'rotate'), 'yes');
  if (hang) await writeFile(path.join(authHome, 'hang'), 'yes');
  if (tunnel) await writeFile(path.join(authHome, 'tunnel'), 'yes');
  await writeFile(path.join(cliRoot, 'cli.js'), `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const net = require('node:net');
const home = path.join(process.env.MINIMAX_DATA_DIR, 'auth');
fs.writeFileSync(path.join(home, 'visibility'), fs.existsSync(${JSON.stringify(path.join(home, 'secret'))}) ? 'visible' : 'hidden');
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
  const frame = JSON.parse(line);
  fs.appendFileSync(path.join(home, 'calls'), frame.method + '\\n');
  if (fs.existsSync(path.join(home, 'hang'))) return;
  if (fs.existsSync(path.join(home, 'rotate'))) {
    const rotate = () => fs.writeFileSync(path.join(home, 'expiry'), String(Date.now() + 3600000));
    if (${rotateDelay}) setTimeout(rotate, ${rotateDelay});
    else rotate();
  }
  const reply = () => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  if (!fs.existsSync(path.join(home, 'tunnel'))) return reply();
  let attempts = 0;
  function probe() {
    const connection = net.connect({ host: '127.0.0.1', port: 18443 });
    connection.on('connect', () => connection.write('fixture'));
    connection.on('data', data => { if (data.toString() === 'ok') { connection.end(); reply(); } });
    connection.on('error', () => { if (++attempts < 30) setTimeout(probe, 30); else process.exit(2); });
  }
  probe();
});
lines.on('close', () => process.exit(0));
`);
  const options = { home, projectionWaitMs: 500,
    readExpiry: async () => ({ expiresAt: new Date(Number(await readFile(expiryFile, 'utf8'))).toISOString() }),
    resolveInstall: async () => ({ node: await realpath(process.execPath), cliRoot, cliVersion: 'fixture',
      bwrap: await realpath('/usr/bin/bwrap'), socat: await realpath('/usr/bin/socat') }) };
  return { home, authHome, callsFile, options };
}

test('confined auth can reach its scoped bridge without host-home access', async t => {
  const server = net.createServer(socket => socket.once('data', () => socket.end('ok')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port, f = await fixture(t, { tunnel: true });
  const result = await ensureMcodeAuth({ ...f.options, connectAuth: () => net.connect({ host: '127.0.0.1', port }) });
  assert.equal(result.ok, true);
  assert.equal(await readFile(path.join(f.authHome, 'visibility'), 'utf8'), 'hidden');
});

test('the installed CLI can refresh without creating a session or sending a prompt', async t => {
  const f = await fixture(t, { rotate: true });
  const result = await ensureMcodeAuth(f.options);
  assert.equal(result.ok, true); assert.equal(result.refreshed, true);
  assert.equal(result.providerModelPrompts, 0);
  assert.equal(await readFile(f.callsFile, 'utf8'), 'initialize\n');
  assert.equal(await readFile(path.join(f.authHome, 'visibility'), 'utf8'), 'hidden', 'the real home is not mounted');
});

test('MiniMax waits for background OAuth projection after initialize', async t => {
  const f = await fixture(t, { rotate: true, rotateDelay: 150, remaining: 20_000 });
  const result = await ensureMcodeAuth(f.options);
  assert.equal(result.refreshed, true);
  assert.equal(result.providerModelPrompts, 0);
  assert.equal(await readFile(f.callsFile, 'utf8'), 'initialize\n');
});

test('unchanged and expired expiry are reported honestly', async t => {
  const current = await fixture(t);
  const result = await ensureMcodeAuth(current.options);
  assert.equal(result.ok, true); assert.equal(result.refreshed, false);
  const expired = await fixture(t, { expired: true });
  await assert.rejects(ensureMcodeAuth(expired.options), { code: 'MCODE_AUTH_REFRESH_FAILED' });
  const insufficient = await fixture(t, { remaining: 20_000 });
  await assert.rejects(ensureMcodeAuth(insufficient.options), { code: 'MCODE_AUTH_INSUFFICIENT_VALIDITY' });
  assert.equal(safeAuthFailure(Error('private details')).state, 'MCODE_AUTH_REFRESH_FAILED');
});

test('unknown expiry and cancellation do not leave a maintenance process running', async t => {
  const f = await fixture(t, { hang: true });
  await assert.rejects(ensureMcodeAuth({ ...f.options, readExpiry: async () => null }), { code: 'MCODE_AUTH_EXPIRY_UNKNOWN' });
  const controller = new AbortController();
  const running = ensureMcodeAuth({ ...f.options, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(running, { code: 'MCODE_AUTH_CANCELLED' });
});

test('auth maintenance refuses a credential directory with unsafe permissions', async t => {
  const f = await fixture(t);
  await chmod(f.authHome, 0o755);
  await assert.rejects(ensureMcodeAuth(f.options), { code: 'MCODE_AUTH_STORE_UNSAFE' });
  assert.equal(safeAuthFailure({ code: 'MCODE_AUTH_STORE_UNSAFE' }).state, 'MCODE_AUTH_STORE_UNSAFE');
});
