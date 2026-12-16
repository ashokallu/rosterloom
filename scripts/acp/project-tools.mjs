import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { listenOnPrivateSocketAlias, readWriterJobBubblewrapInfo,
  resolveProjectBubblewrap, startOpenCodeShellBroker, withWriterJobBubblewrapInfo } from './opencode-shell-broker.mjs';
import { inspectProjectClient } from './project-tools-provision.mjs';
import { ensureBundledProjectTools } from './project-tools-bundle.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';
import { parseBrowserRequest, startBrowserBroker } from './browser-broker.mjs';
import { startPlaywrightBrowserBroker } from './browser-playwright.mjs';
import {
  BROWSER_FIXTURE_LIMIT_CHARS, BROWSER_SELECTOR_LIMIT, BROWSER_VALUE_LIMIT,
} from './browser-page.mjs';

const PINNED_NODE_IDENTITIES = Object.freeze([
  Object.freeze({ version: '24.18.0', arch: 'x64',
    sha256: '41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c' }),
  Object.freeze({ version: '24.22.1', arch: 'x64',
    sha256: '61ab14cd750fc24d5db53490ec5fc40f756e4b6e136b78cf7004265471d9bd1d' }),
  // From the verified stable 26.1103.32239 arm64 package.
  Object.freeze({ version: '24.22.1', arch: 'arm64',
    sha256: '7ccbfb95bef5fc5ecc1d9dca7aff4d355176ea6eb7419c0c99193ea8b1274391' }),
  // From the verified stable 26.1117.41037 Linux packages.
  Object.freeze({ version: '24.22.3', arch: 'x64',
    sha256: 'acbe4b8d9153b841ed0697cbfc4f93e767386620edb745ab9358306c0a6f31aa' }),
  Object.freeze({ version: '24.22.3', arch: 'arm64',
    sha256: '746ff301e37ba453cb401702c21c4c4a44647400452b29f7310d4e78579905d5' }),
  // From the verified stable 26.1212.21740 Linux packages.
  Object.freeze({ version: '24.24.0', arch: 'x64',
    sha256: '564f3d4289b0ce68b048c6ec3555e7b37154ff4419409c7f1319ab211609d9cd' }),
  Object.freeze({ version: '24.24.0', arch: 'arm64',
    sha256: 'a781acbf9d5b0cb17da7f177bbbbab48f90a19e87e778cceec44be12876b20af' }),
]);
export const PROJECT_TOOLS_PIN = Object.freeze({ version: '1', sdk: '1.32.1', search: '2.2.7',
  nodeVersion: '24.18.0',
  nodeSha256: '41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c',
  nodeIdentities: PINNED_NODE_IDENTITIES,
  dependencyTreeSha256: 'fc4be6be2b1fc14760ebc05612896792f199e04bb22e6a855d9d0376de76180f',
  closureDir: '.local/share/codex-desktop/acp-agents/project-tools/1' });

// The project-tools helper must use the Node shipped with the same Desktop
// app as its staged ACP feature. Deliberate dev-only exception: source-only
// tests/probes running under a digest-pinned mise Node (process.execPath
// under mise installs) may use that binary after a SHA check, because the
// App itself never runs under mise. An installed Desktop app launched via
// /opt/rosterloom never reaches this branch; no other global Node manager
// path is accepted.
export function resolveDesktopProjectToolsNode(coreDir, runtimeExecutable = process.execPath, architecture = process.arch) {
  if (typeof coreDir !== 'string' || !path.isAbsolute(coreDir)) throw Error('ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE');
  const featureDir = path.dirname(coreDir), featuresDir = path.dirname(featureDir), linuxDir = path.dirname(featuresDir);
  const staged = path.basename(coreDir) === 'acp' && path.basename(featureDir) === 'acp-task-ui' &&
    path.basename(featuresDir) === 'features' && path.basename(linuxDir) === '.codex-linux';
  let appRoot = staged ? path.dirname(linuxDir) : null;
  const suffix = path.join('resources', 'cua_node', 'bin', 'node');
  if (appRoot === null && typeof runtimeExecutable === 'string' && path.isAbsolute(runtimeExecutable) &&
      runtimeExecutable.endsWith(path.sep + suffix)) appRoot = runtimeExecutable.slice(0, -(suffix.length + 1));
  // Pinned fallback: when the caller is already running under a pinned
  // mise Node (process.execPath under mise installs), accept it after a
  // digest check. No manifest is required off-app, but the binary must match
  // the exact pinned SHA — never an arbitrary version-manager binary.
  const fallbackRoot = path.join(os.homedir(), '.local/share/mise/installs/node');
  const fallbackNode = typeof runtimeExecutable === 'string' && runtimeExecutable.startsWith(fallbackRoot + path.sep)
    ? runtimeExecutable : null;
  const resolveCandidate = (nodePath, manifestPath) => {
    try {
      const info = fs.lstatSync(nodePath), manifestInfo = fs.lstatSync(manifestPath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !(info.mode & 0o111) ||
          info.mode & 0o022 || fs.realpathSync(nodePath) !== nodePath || !manifestInfo.isFile() ||
          manifestInfo.isSymbolicLink() || manifestInfo.mode & 0o022 || manifestInfo.size < 1 || manifestInfo.size > 65536 ||
          fs.realpathSync(manifestPath) !== manifestPath)
        return null;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const identity = PROJECT_TOOLS_PIN.nodeIdentities.find(pin => pin.version === manifest.node_binary_version && pin.arch === manifest.arch);
      if (manifest.platform !== 'linux' || manifest.arch !== ({ x64: 'x64', arm64: 'arm64' })[architecture] ||
          manifest.node_path !== 'bin/node' || !identity)
        return null;
      return Object.freeze({ path: nodePath, version: identity.version, sha256: identity.sha256 });
    } catch { return null; }
  };
  const resolveFallback = () => {
    if (fallbackNode === null) return null;
    const version = fallbackNode.slice(fallbackRoot.length + 1).split(path.sep)[0];
    const expected = PROJECT_TOOLS_PIN.nodeIdentities.find(pin => pin.version === version && pin.arch === ({ x64: 'x64', arm64: 'arm64' })[architecture]);
    if (!expected) return null;
    try {
      const info = fs.lstatSync(fallbackNode);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !(info.mode & 0o111) ||
          info.mode & 0o022 || fs.realpathSync(fallbackNode) !== fallbackNode)
        return null;
      const seen = createHash('sha256').update(fs.readFileSync(fallbackNode)).digest('hex');
      if (seen !== expected.sha256) return null;
      return Object.freeze({ path: fallbackNode, version: expected.version, sha256: expected.sha256 });
    } catch { return null; }
  };
  // A staged feature must use its own app's runtime. Source-only runs may
  // use the explicit Desktop executable or the digest-pinned mise fallback.
  for (const candidateRoot of [appRoot, !staged && runtimeExecutable?.endsWith(path.sep + suffix)
    ? runtimeExecutable.slice(0, -(suffix.length + 1)) : null]) {
    if (candidateRoot) {
      const candidate = resolveCandidate(path.join(candidateRoot, suffix), path.join(candidateRoot, 'resources/cua_node/manifest.json'));
      if (candidate) return candidate;
    }
  }
  const fallbackCandidate = staged ? null : resolveFallback();
  if (fallbackCandidate) return fallbackCandidate;
  throw Error('ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE');
}
export const PROJECT_TOOL_NAMES = Object.freeze(['shell', 'web_search', 'host_diagnostics', 'memory_search', 'memory_read']);
export const MEMORY_TOOL_NAMES = Object.freeze(['memory_search', 'memory_read']);
// The browser tool is served only under an owner grant. Its operations are
// fixed: the agent supplies an operation, offline HTML or a workspace fixture,
// a CSS selector and a value, never a command, a URL, a protocol method or a
// launch switch.
export const BROWSER_TOOL_NAME = 'browser';
export const BROWSER_TOOL_OPERATIONS = Object.freeze([
  'open', 'text', 'title', 'snapshot', 'click', 'fill', 'screenshot', 'close',
]);
export const BROWSER_HTML_LIMIT_CHARS = 256 * 1024;
// The only services a project-free session may carry. Host diagnostics need a
// project root, so they are not in this list. A project-free session never
// serves a shell, a web search or any other project tool.
export const PROJECT_FREE_TOOL_NAMES = Object.freeze(['memory_search', 'memory_read']);
const NS = '/opt/acp-project-tools';
const TOOL_RETIRE_TIMEOUT_MS = 6000;
const SHELL_OUTPUT_LIMIT_BYTES = 32768;
const DIAGNOSTICS_CLIENT_TIMEOUT_MS = 7000;
const DIAGNOSTICS_CLIENT_REPLY_BYTES = 256 * 1024;
const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
// Bounded vocabulary: only these error codes, refusal reasons and texts cross
// into a tool result. A failure is never described as an ended lease unless
// the lease itself ended.
const TOOL_ERROR_REASONS = new Map([
  ['OPENCODE_SHELL_CWD_INVALID', 'shell-cwd-invalid'],
  ['OPENCODE_SHELL_PERMIT_INVALID', 'shell-request-refused'],
  ['ACP_PROJECT_TOOL_ARGUMENT_INVALID', 'tool-arguments-invalid'],
  ['ACP_TOOL_CLEANUP_UNCONFIRMED', 'tool-cleanup-unconfirmed'],
  ['ACP_TOOL_RESULT_INVALID', 'tool-result-invalid'],
]);
const TOOL_REFUSAL_TEXT = new Map([
  ['shell-cwd-invalid', 'Shell cwd must be /workspace, /tmp, or a granted /agent-output, normalized, without .git.'],
  ['shell-cwd-missing', 'Shell cwd does not exist in the sandbox.'],
  ['shell-cwd-changed', 'Shell cwd is no longer the directory that was approved.'],
  ['shell-request-refused', 'Shell command or timeout_ms was refused.'],
  ['tool-arguments-invalid', 'Project tool arguments are invalid.'],
  ['tool-cleanup-unconfirmed', 'Project tool cleanup could not be confirmed.'],
  ['tool-result-invalid', 'Project tool returned an invalid result.'],
  ['BROWSER_ARGUMENT_INVALID', 'Browser request arguments are invalid.'],
  ['BROWSER_OPERATION_UNKNOWN', 'Browser operation is not supported.'],
  ['BROWSER_CLOSED', 'The shared browser is closed.'],
  ['BROWSER_GRANT_REVOKED', 'The owner browser grant is no longer current.'],
  ['BROWSER_UNAVAILABLE', 'The shared browser is unavailable on this host.'],
  ['BROWSER_PREREQUISITE_MISSING', 'The shared browser cannot start here: a required sandbox tool is missing.'],
  ['BROWSER_PREREQUISITES_UNAVAILABLE', 'The shared browser cannot start here: the sandbox prerequisites are unavailable.'],
  ['BROWSER_EXECUTABLE_REFUSED', 'The shared browser cannot start here: the system browser is not the root-owned shared install.'],
  ['BROWSER_PLAYWRIGHT_INVALID', 'The shared browser cannot start here: the pinned browser client is not a usable module tree.'],
  ['BROWSER_PLAYWRIGHT_INTEGRITY', 'The shared browser cannot start here: the pinned browser client does not match its recorded identity.'],
  ['BROWSER_BIND_INVALID', 'The shared browser cannot start here: the sandbox bind set is invalid.'],
  ['BROWSER_STATE_INVALID', 'The shared browser cannot start here: the browser state directory is invalid.'],
  ['BROWSER_LAUNCH_FAILED', 'The shared browser did not start on this host.'],
  ['BROWSER_ISOLATION_UNPROVEN', 'The shared browser isolation could not be proven.'],
  ['BROWSER_CLEANUP_REFUSED', 'The shared browser could not be cleaned up.'],
  ['BROWSER_CLEANUP_UNCONFIRMED', 'The shared browser cleanup could not be confirmed.'],
  ['BROWSER_OPERATION_FAILED', 'The shared browser operation failed.'],
]);

// The owner browser grant is a capability, not a flag. It must arrive as the
// exact pair this module understands: the shared-browser capability and the
// check that revalidates it on every call. Anything else is refused before a
// browser or a shell exists.
//
// The optional transport names which client drives the confined browser. It is
// host-owned state, never agent input, and it does not change the boundary:
// both transports answer the same fixed operations from the same confinement.
export function validateBrowserAccess(access) {
  if (access === null || access === undefined) return null;
  if (!access || typeof access !== 'object' || Array.isArray(access)) throw Error('ACP_BROWSER_ACCESS_INVALID');
  const allowedKeys = new Set(['assertCurrent', 'sharedBrowser', 'transport', 'signal', 'onRevoke']);
  for (const k of Object.keys(access)) {
    if (!allowedKeys.has(k)) throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  if (access.sharedBrowser !== true || typeof access.assertCurrent !== 'function') throw Error('ACP_BROWSER_ACCESS_INVALID');
  if (access.signal !== undefined && access.signal !== null &&
      (typeof access.signal !== 'object' || typeof access.signal.addEventListener !== 'function')) {
    throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  if (access.onRevoke !== undefined && access.onRevoke !== null && typeof access.onRevoke !== 'function') {
    throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  const base = {
    sharedBrowser: true,
    assertCurrent: access.assertCurrent,
    ...(access.signal ? { signal: access.signal } : {}),
    ...(typeof access.onRevoke === 'function' ? { onRevoke: access.onRevoke } : {}),
  };
  if (access.transport === undefined) {
    return Object.freeze(base);
  }
  const transport = access.transport;
  if (transport === null || typeof transport !== 'object' || Array.isArray(transport)) {
    throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  const transportKeys = Object.keys(transport).sort().join(',');
  if (transportKeys !== 'kind' && transportKeys !== 'kind,modulesRoot,sha256') {
    throw Error('ACP_BROWSER_ACCESS_INVALID');
  }
  if (transport.kind !== 'cdp' && transport.kind !== 'playwright') throw Error('ACP_BROWSER_ACCESS_INVALID');
  if (transport.kind === 'playwright') {
    if (typeof transport.modulesRoot !== 'string' || !path.isAbsolute(transport.modulesRoot) ||
        (transport.sha256 !== undefined && transport.sha256 !== null &&
          !(typeof transport.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(transport.sha256)))) {
      throw Error('ACP_BROWSER_ACCESS_INVALID');
    }
    return Object.freeze({
      ...base,
      transport: Object.freeze({ kind: 'playwright', modulesRoot: transport.modulesRoot, sha256: transport.sha256 ?? null }),
    });
  }
  return Object.freeze({ ...base, transport: Object.freeze({ kind: 'cdp' }) });
}

// The identity of the workspace directory the host authorized. The browser
// binds its pin to it, so a directory that replaced the workspace after this
// check is refused instead of read. The values are text, because the broker
// compares them against its own stat call.
function authorizedWorkspaceIdentity(directory) {
  let real = null;
  let info = null;
  try {
    real = fs.realpathSync(directory);
    info = fs.lstatSync(real, { bigint: true });
  } catch {
    return null;
  }
  if (!info.isDirectory()) return null;
  return { dev: String(info.dev), ino: String(info.ino) };
}

// The broker answers with a bounded reason vocabulary. Nothing else crosses
// into a tool result.
function browserRefusalReason(error) {
  const code = typeof error?.reason === 'string' ? error.reason : typeof error?.code === 'string' ? error.code : null;
  return code !== null && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : 'BROWSER_OPERATION_FAILED';
}
// The refusal may carry one bounded sentence naming what to repair on the
// host: the sandbox tool that is missing, or the browser identity that could
// not be proved. It is one short plain-text line from the confinement module,
// never a host path list, a stack trace or a payload.
function browserRefusalDetail(error) {
  const raw = typeof error?.detail === 'string' ? error.detail
    : typeof error?.message === 'string' ? error.message : null;
  if (raw === null) return null;
  const detail = raw.replace(/\s+/gu, ' ').trim();
  if (detail.length === 0 || detail.length > 200) return null;
  return /^[A-Za-z0-9 /:._-]+$/u.test(detail) ? detail : null;
}
export async function inspectProjectToolDependencies(home = os.homedir()) {
  const root = path.join(home, PROJECT_TOOLS_PIN.closureDir);
  return inspectProjectToolsRoot(root);
}
export async function inspectProjectToolsRoot(root) {
  const require = createRequire(path.join(root, 'package.json'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.dependencies?.['@modelcontextprotocol/sdk'] !== PROJECT_TOOLS_PIN.sdk ||
      manifest.dependencies?.['duck-duck-scrape'] !== PROJECT_TOOLS_PIN.search ||
      JSON.parse(fs.readFileSync(path.join(root, 'node_modules/@modelcontextprotocol/sdk/package.json'), 'utf8')).version !== PROJECT_TOOLS_PIN.sdk ||
      require('duck-duck-scrape/package.json').version !== PROJECT_TOOLS_PIN.search)
    throw Error('ACP_PROJECT_TOOLS_DEPENDENCIES_STALE');
  if (await piTreeDigest(path.join(root, 'node_modules')) !== PROJECT_TOOLS_PIN.dependencyTreeSha256)
    throw Error('ACP_PROJECT_TOOLS_DEPENDENCY_TREE_CHANGED');
  return { root, require };
}
async function executeSearch({ root, node, worker, query, signal, bwrap, writerJobRegistry = null,
  writerJobGate = null, callerSessionId = null, callerCallId = null }) {
  const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--new-session', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/etc',
    '--ro-bind', '/etc/ssl', '/etc/ssl', '--ro-bind', fs.realpathSync('/etc/resolv.conf'), '/etc/resolv.conf',
    '--dir', '/opt', '--ro-bind', root, '/opt/acp-tool-deps', '--ro-bind', node, '/opt/node',
    '--ro-bind', worker, '/opt/search.mjs', '--dir', '/home', '--tmpfs', '/home/research', '--clearenv',
    '--setenv', 'HOME', '/home/research', '--setenv', 'LANG', 'C.UTF-8', '--',
    '/opt/node', '--max-old-space-size=96', '/opt/search.mjs', query];
  let registration = null;
  const commandDigest = createHash('sha256').update(JSON.stringify({
    kind: 'web-search', query, node, worker,
  })).digest('hex');
  if (writerJobRegistry !== null) {
    if (typeof writerJobRegistry.intent !== 'function' ||
        typeof writerJobRegistry.started !== 'function' ||
        typeof writerJobRegistry.settled !== 'function' ||
        typeof writerJobRegistry.failed !== 'function' ||
        !Number.isSafeInteger(writerJobGate?.fd) || writerJobGate.fd < 3 ||
        ['sandboxArgs', 'stdio', 'attach'].some(name => typeof writerJobGate?.[name] !== 'function'))
      throw Error('ACP_PROJECT_TOOLS_WRITER_JOB_REGISTRY_INVALID');
    registration = await writerJobRegistry.intent({ jobKind: 'web-search',
      jobId: callerCallId, callerSessionId, callerCallId,
      commandDigest, timeoutMs: 15000 });
  }
  try { await resolveProjectBubblewrap(bwrap); }
  catch (error) {
    if (registration !== null)
      try { await writerJobRegistry.failed(registration, 'pre-spawn-refused'); } catch {}
    throw error;
  }
  if (signal.aborted) {
    if (registration !== null)
      try { await writerJobRegistry.failed(registration, 'lease-retired-before-spawn'); } catch {}
    throw Error('ACP_TOOL_LEASE_RETIRED');
  }
  return new Promise((resolve, reject) => {
    let child, gateChild = null;
    try {
      const effectiveArgs = writerJobRegistry === null ? args : withWriterJobBubblewrapInfo(args);
      const stdio = writerJobGate === null ? ['ignore', 'pipe', 'ignore']
        : writerJobGate.stdio(['pipe', 'pipe', 'ignore']);
      if (writerJobRegistry !== null) stdio.push('pipe');
      child = spawn(bwrap,
        writerJobGate === null ? effectiveArgs : writerJobGate.sandboxArgs(effectiveArgs), {
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        stdio,
      });
      gateChild = writerJobGate === null ? null : writerJobGate.attach(child);
    } catch (error) {
      try { child?.kill('SIGKILL'); } catch {}
      if (registration !== null)
        void writerJobRegistry.failed(registration, 'spawn-failed').catch(() => {});
      return reject(error);
    }
    let output = Buffer.alloc(0), overflow = false, childError = null;
    const stop = () => {
      try { child.kill('SIGKILL'); }
      catch (error) { childError ??= error; }
    };
    const timeout = setTimeout(stop, 15000);
    signal.addEventListener('abort', stop, { once: true });
    const collectOutput = chunk => {
      if (output.length + chunk.length > 32768) { overflow = true; stop(); } else output = Buffer.concat([output, chunk]);
    };
    if (gateChild === null) child.stdout.on('data', collectOutput);
    else {
      gateChild.setOutputSink(collectOutput);
      gateChild.ready.catch(() => {});
    }
    // A signal error can occur while the process is still alive. Keep the
    // worker tracked until close rather than treating the error as an exit.
    child.on('error', error => { childError ??= error; });
    let registrationFailed = false;
    const execution = (async () => {
      let stage = 'identity';
      try {
        if (registration !== null) {
          const sandbox = await readWriterJobBubblewrapInfo(child);
          await writerJobRegistry.started(registration, child, sandbox);
        }
        if (gateChild !== null) {
          stage = 'gate';
          await gateChild.ready;
          if (signal.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
          await gateChild.release();
        }
      } catch (error) {
        if (registration !== null) {
          registrationFailed = true;
          try {
            await writerJobRegistry.failed(registration,
              stage === 'identity' ? 'identity-unavailable' : 'gate-release-failed');
          } catch {}
        }
        stop();
        throw error;
      }
    })();
    execution.catch(() => {});
    child.once('close', async code => {
      clearTimeout(timeout); signal.removeEventListener('abort', stop);
      if (registration !== null) {
        try {
          await execution;
          if (!registrationFailed)
            await writerJobRegistry.settled(registration, {
              exitCode: Number.isInteger(code) ? code : null,
              terminationSignal: Number.isInteger(code) ? null : 'SIGKILL',
            });
        } catch (error) {
          return reject(error);
        }
      }
      if (childError) return reject(childError);
      if (code !== 0 || overflow || signal.aborted) return reject(Error('ACP_WEB_SEARCH_UNAVAILABLE'));
      try { resolve(JSON.parse(output)); } catch { reject(Error('ACP_WEB_SEARCH_INVALID_RESULT')); }
    });
  });
}
async function shellResult(broker, socketPath, lease, args) {
  const command = args?.command, cwd = args?.cwd ?? '/workspace', timeout = args?.timeout_ms ?? 120000;
  broker.allow({ jobId: lease.id, sessionId: lease.sessionId, callId: randomUUID(), command, cwd,
    timeout, check: () => !lease.signal.aborted });
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const outputParts = [];
    let buffer = '', bytes = 0, captured = 0, settled = false;
    const stop = () => socket.destroy(Error('ACP_TOOL_LEASE_RETIRED'));
    lease.signal.addEventListener('abort', stop, { once: true });
    socket.once('connect', () => socket.write(JSON.stringify({ command, cwd }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return stop();
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const row = JSON.parse(line);
          for (const key of ['stdout', 'stderr']) if (row[key]) {
            const data = Buffer.from(row[key], 'base64'); bytes += data.length;
            if (captured < SHELL_OUTPUT_LIMIT_BYTES) {
              const count = Math.min(data.length, SHELL_OUTPUT_LIMIT_BYTES - captured);
              const text = decoders[key].write(data.subarray(0, count));
              if (text) outputParts.push(text);
              captured += count;
            }
          }
          if (Number.isInteger(row.exit)) {
            // The broker refused the cwd before any sandbox started. Its bounded
            // reason is the failure; nothing ran, so there is no output to decode.
            if (typeof row.reason === 'string') { settled = true; return reject(Object.assign(Error('ACP_SHELL_REFUSED'), { reason: row.reason })); }
            // Decode each stream separately so an interleaved stderr frame
            // cannot break a split stdout character (or vice versa). If the
            // byte cap cuts a character, keep only complete output and report
            // truncation instead of flushing its incomplete suffix.
            const truncated = bytes > captured;
            if (!truncated) for (const decoder of Object.values(decoders)) {
              const tail = decoder.end(); if (tail) outputParts.push(tail);
            }
            settled = true; resolve({ exitCode: row.exit, output: outputParts.join(''), outputBytes: bytes, truncated });
          }
        } catch { socket.destroy(Error('ACP_TOOL_RESULT_INVALID')); }
      }
    });
    socket.on('error', reject);
    socket.once('close', () => { lease.signal.removeEventListener('abort', stop); if (!settled) reject(Error('ACP_TOOL_CLEANUP_UNCONFIRMED')); });
  });
}

// The project-free memory route. A session with no workspace mount can still
// use the bounded memory tools when the launch scope carries the memory
// capability and the session allowlist keeps at least one of them. The
// capability's own grant check decides whether a call may run; this only
// decides whether the route exists at all.
export function projectFreeMemoryToolNames(allowedTools = null) {
  const capability = process[Symbol.for('codex-desktop.acp.memory-access.v1')]?.getStore?.() ?? null;
  if (capability === null) return null;
  const names = allowedTools === null ? MEMORY_TOOL_NAMES
    : MEMORY_TOOL_NAMES.filter(name => allowedTools.includes(name));
  if (names.length === 0) return null;
  // The current exact grant decides whether the route exists. A revoked,
  // pending or differently selected grant leaves the session with no memory
  // route instead of a route that cannot answer.
  try { capability.assertCurrent(); }
  catch (error) {
    if (error?.message !== 'ACP_MEMORY_GRANT_UNAVAILABLE') throw error;
    return null;
  }
  return Object.freeze([...names]);
}

export async function startProjectTools({ workspace, writable = false, gitPlaceholder = null, workspaceMounts = undefined, workspaceMountRefusal = null, dependencies, bwrap = null,
  temporaryRoot = os.tmpdir(),
  node = process.execPath, expectedNodeSha256 = null, coreDir = path.dirname(new URL(import.meta.url).pathname), grok = false, assertTarget = () => {},
  publicFetchCoreDir = coreDir,
  // Read-only host diagnostics use either a host-only socket endpoint or a
  // host-local capability. Neither is mounted into the sandbox or included in
  // a tool result, argument or log.
  diagnostics = null, allowedTools = null, toolNetworkDisabled = false, writerJobRegistry = null, writerJobGate = null,
  // The owner browser grant. It is a capability with its own revalidation
  // check, never a plain flag, and it is refused when malformed.
  browserAccess = null }) {
  const memory = process[Symbol.for('codex-desktop.acp.memory-access.v1')]?.getStore?.() ?? null;
  const outputFolder = process[Symbol.for('codex-desktop.acp.output-folder.v1')]?.getStore?.() ?? null;
  // The sandboxed route receives the owner browser grant as a host capability
  // in the launch context. The trusted-host route passes the grant of its
  // selection explicitly, and an explicit value always wins.
  const browserCapability = process[Symbol.for('codex-desktop.acp.browser-access.v1')]?.getStore?.() ?? null;
  // A malformed browser grant is refused before any sandbox, shell or browser
  // exists, so a broken grant can never reach a launch.
  const browser = validateBrowserAccess(browserAccess === null || browserAccess === undefined
    ? browserCapability : browserAccess);
  if (memory !== null && (typeof memory.call !== 'function' || typeof memory.assertCurrent !== 'function' ||
      typeof memory.validateArgs !== 'function' ||
      !Array.isArray(memory.tools) || memory.tools.length > 2 ||
      memory.tools.some(tool => !['memory_search', 'memory_read'].includes(tool?.name)) ||
      new Set(memory.tools.map(tool => tool.name)).size !== memory.tools.length)) throw Error('ACP_MEMORY_ACCESS_INVALID');
  if (typeof toolNetworkDisabled !== 'boolean') throw Error('ACP_TOOL_NETWORK_POLICY_INVALID');
  // A project-free agent has no workspace to bind. It still gets the same
  // bounded memory tools, served from the host over the private socket.
  // Host diagnostics need a project root and are not a route here.
  const memoryOnly = workspace === null;
  if (memoryOnly) {
    // A project-free server needs the memory feature. Diagnostics alone are
    // not a route.
    if (memory === null) throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
  }
  else if (!workspace) throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
  else if (writable && !gitPlaceholder) {
    // Scoped project folders are plain writable directories with no .git
    // entry to protect. A Git workspace still requires its read-only
    // placeholder so the sandbox cannot rewrite repository metadata.
    if (typeof workspace !== 'string') throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
    const assertNoGitEntry = () => {
      let gitEntry = null;
      try { gitEntry = fs.lstatSync(path.join(workspace, '.git')); }
      catch (error) {
        if (error?.code === 'ENOTDIR') throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
        if (error?.code !== 'ENOENT') throw error;
      }
      if (gitEntry !== null) throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
    };
    assertNoGitEntry();
    // An entry created after startup would be writable, so every later target
    // check looks again.
    const assertHostTarget = assertTarget;
    assertTarget = () => { assertHostTarget(); assertNoGitEntry(); };
  }
  // The host's own view of the workspace directory. The browser binds its
  // pin to this identity, so a directory that replaced the workspace between
  // this check and the browser's pin is refused instead of read.
  const workspaceIdentity = workspace === null ? null : authorizedWorkspaceIdentity(workspace);
  if (typeof temporaryRoot !== 'string' || !path.isAbsolute(temporaryRoot))
    throw Error('ACP_PROJECT_TOOLS_TARGET_INVALID');
  // A project-free server starts no sandbox of its own, so it needs no
  // Bubblewrap. Its only reachable effect is the bounded memory read.
  if (!memoryOnly) bwrap = await resolveProjectBubblewrap(bwrap);
  if ((writerJobRegistry === null) !== (writerJobGate === null) ||
      (writerJobGate !== null &&
        (!Number.isSafeInteger(writerJobGate?.fd) || writerJobGate.fd < 3 ||
          ['sandboxArgs', 'stdio', 'attach'].some(name => typeof writerJobGate?.[name] !== 'function'))))
    throw Error('ACP_PROJECT_TOOLS_WRITER_JOB_GATE_INVALID');
  if (diagnostics !== null) {
    if (!diagnostics || typeof diagnostics !== 'object' || Array.isArray(diagnostics)) {
      throw Error('ACP_DIAGNOSTICS_ENDPOINT_INVALID');
    }
    const { socketPath, token, request, close } = diagnostics;
    if (request !== undefined || close !== undefined) {
      if (typeof request !== 'function' || typeof close !== 'function' || socketPath !== undefined || token !== undefined)
        throw Error('ACP_DIAGNOSTICS_ENDPOINT_INVALID');
      diagnostics = Object.freeze({ request, close });
    } else {
      if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) ||
          path.normalize(socketPath) !== socketPath || socketPath.includes('\0') ||
          typeof token !== 'string' || token.length < 32 || token.length > 256 ||
          /[\u0000-\u001f\u007f]/u.test(token)) throw Error('ACP_DIAGNOSTICS_ENDPOINT_INVALID');
      diagnostics = Object.freeze({ socketPath, token });
    }
  }
  let allowed = null;
  if (allowedTools !== null) {
    // The browser tool is never an ordinary member of the allowlist: it is
    // admissible only while the owner grant is present.
    const known = browser === null ? PROJECT_TOOL_NAMES : [...PROJECT_TOOL_NAMES, BROWSER_TOOL_NAME];
    if (!Array.isArray(allowedTools) || allowedTools.length < 1 || allowedTools.length > known.length ||
        new Set(allowedTools).size !== allowedTools.length ||
        allowedTools.some(name => !known.includes(name)) ||
        diagnostics === null && allowedTools.includes('host_diagnostics') ||
        memory === null && allowedTools.some(name => ['memory_search', 'memory_read'].includes(name)) ||
        memoryOnly && allowedTools.some(name => !PROJECT_FREE_TOOL_NAMES.includes(name))) {
      throw Error('ACP_PROJECT_TOOLS_ALLOWLIST_INVALID');
    }
    allowed = new Set(allowedTools);
  }
  if (memoryOnly) {
    // A project-free server carries the bounded memory tools and nothing else.
    // It has no workspace, no shell and no network.
    let memoryGranted = false;
    if (memory !== null) {
      // The current exact grant must permit the memory route now. A revoked,
      // pending or differently selected grant narrows that route away.
      try { memory.assertCurrent(); memoryGranted = true; }
      catch (error) { if (error?.message !== 'ACP_MEMORY_GRANT_UNAVAILABLE') throw error; }
    }
    const granted = new Set();
    if (memoryGranted) for (const tool of memory.tools) granted.add(tool.name);
    allowed = allowed === null ? granted : new Set([...allowed].filter(name => granted.has(name)));
  }
  if (toolNetworkDisabled) {
    allowed ??= new Set(PROJECT_TOOL_NAMES);
    allowed.delete('web_search');
    // A host diagnostics collector is an external effect too; it cannot be
    // assumed offline merely because the project shell is isolated.
    allowed.delete('host_diagnostics');
    // The shared browser reaches no network: it runs in its own network
    // namespace with every host name mapped to NOTFOUND, so an offline
    // session keeps a granted browser.
    if (browser !== null) allowed.add(BROWSER_TOOL_NAME);
  }
  const stagedCore = path.basename(coreDir) === 'acp' && path.basename(path.dirname(coreDir)) === 'acp-task-ui' &&
    path.basename(path.dirname(path.dirname(coreDir))) === 'features' &&
    path.basename(path.dirname(path.dirname(path.dirname(coreDir)))) === '.codex-linux';
  const deps = dependencies ?? (stagedCore ? await ensureBundledProjectTools({ coreDir }) :
    await inspectProjectToolDependencies());
  const client = await inspectProjectClient(deps.root);
  const { Server } = deps.require('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = deps.require('@modelcontextprotocol/sdk/types.js');
  const nodeHash = createHash('sha256');
  for await (const chunk of fs.createReadStream(node)) nodeHash.update(chunk);
  const observedNodeSha256 = nodeHash.digest('hex');
  if (!PROJECT_TOOLS_PIN.nodeIdentities.some(identity => identity.arch === process.arch && identity.sha256 === observedNodeSha256) ||
      (expectedNodeSha256 !== null && expectedNodeSha256 !== observedNodeSha256))
    throw Error('ACP_PROJECT_TOOLS_NODE_CHANGED');
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'acp-project-tools-')); fs.chmodSync(root, 0o700);
  const scratchDir = path.join(root, 'scratch');
  fs.mkdirSync(scratchDir, { mode: 0o700 });
  const socketPath = path.join(root, 'socket'), shellPath = path.join(root, 'shell');
  const token = randomBytes(32).toString('hex'), workers = new Set(), peers = new Set();
  let lease = null, retired = null, closed = false, closing = null, revoking = null, counter = 0;
  let toolQueue = Promise.resolve();
  const policyFiles = [];
  let shell = null, server = null, socketAlias = null;
  function closeProjectListener(options) { return socketAlias?.closeListener(options) ?? Promise.resolve(); }
  function removeOwnedProjectSocket(options) { socketAlias?.removePublic(options); }
  async function closeUnpublishedProjectServer() {
    if (!server?.listening) return;
    await new Promise((resolve, reject) => {
      let timer;
      try {
        timer = setTimeout(() => reject(Error('ACP_PROJECT_TOOLS_SERVER_CLEANUP_UNCONFIRMED')), 5000);
        server.close(error => { clearTimeout(timer); error ? reject(error) : resolve(); });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
  }
  // The shared browser is broker-owned. It starts on the first granted call,
  // lives in its own confined namespace, and stops when the owner grant ends
  // or the server closes. A closed browser is never relaunched behind the
  // agent's back. The state lives outside the startup block so the cleanup
  // path can always reach it.
  let browserBroker = null;
  let browserStarting = null;
  let browserClosing = null;
  let browserStopped = false;
  async function ensureBrowser() {
    if (browserStopped) throw Object.assign(Error('ACP_BROWSER_CLOSED'), { reason: 'BROWSER_CLOSED' });
    if (browserBroker !== null) return browserBroker;
    if (browserStarting === null) {
      if (workspace !== null && workspaceIdentity === null) {
        throw Object.assign(Error('ACP_BROWSER_WORKSPACE_UNAVAILABLE'), { reason: 'BROWSER_WORKSPACE_IDENTITY_CHANGED' });
      }
      const transport = browser?.transport ?? { kind: 'cdp' };
      // The workspace is the session's own root. A fixture may only be read
      // from it, and the browser receives the content, never a path.
      // The browser learns the session's write authority too: a development
      // server the agent asks for runs with exactly that authority, so the
      // browser never widens what the session may write.
      //
      // The authority is the session's own mount table over its workspace, in
      // the session's order. A route that has no table of its own gets the
      // table its own session runs with: the workspace, and the Git entry
      // read-only over it. A table that could not be read leaves the
      // development server without a workspace, which refuses the route.
      const writeAuthority = workspaceMounts === undefined
        ? {
          workspace,
          mode: writable === true ? 'rw' : 'ro',
          overlays: [
            ...(gitPlaceholder === null ? [] : [{ source: gitPlaceholder, relative: '.git', mode: 'ro' }]),
          ],
        }
        : workspaceMountRefusal === null
          ? workspaceMounts
          : { workspace: null, mode: 'ro', overlays: [] };
      const start = transport.kind === 'playwright'
        ? startPlaywrightBrowserBroker({ temporaryRoot, workspaceRoot: workspace, workspaceIdentity, writeAuthority,
          modulesRoot: transport.modulesRoot, sha256: transport.sha256 })
        : startBrowserBroker({ temporaryRoot, workspaceRoot: workspace, workspaceIdentity, writeAuthority });
      browserStarting = start.then(async broker => {
        browserStarting = null;
        let grantValid = true;
        try { browser?.assertCurrent?.(); } catch { grantValid = false; }
        if (browserStopped || !grantValid) {
          // The broker that was started is still owned. It is kept as the owned
          // handle until its close is confirmed, so a close that fails is
          // reported instead of being swallowed and then claimed as a clean
          // stop.
          browserBroker = broker;
          // A close already waiting for startup owns this handle. Joining it
          // here would deadlock because that close is waiting for this start.
          if (browserClosing === null) {
            try {
              await closeBrowser({ permanent: true });
            } catch {
              // The handle is retained for reconciliation on failure.
            }
          }
          if (!grantValid) {
            browserStopped = true;
            throw Object.assign(Error('ACP_BROWSER_GRANT_UNAVAILABLE'), { reason: 'BROWSER_GRANT_REVOKED' });
          }
          throw Object.assign(Error('ACP_BROWSER_CLOSED'), { reason: 'BROWSER_CLOSED' });
        }
        browserBroker = broker;
        return broker;
      }, error => {
        browserStarting = null;
        throw Object.assign(Error('ACP_BROWSER_UNAVAILABLE'), { reason: browserRefusalReason(error),
          detail: browserRefusalDetail(error) });
      });
    }
    return browserStarting;
  }
  let browserCleanupError = null;
  // A browser that could not be closed is an unconfirmed cleanup. The owned
  // handle is kept so a later close can retry it, and the failure is reported
  // instead of being reported as a clean stop.
  function browserCleanupFailure(error) {
    if (error !== null && typeof error === 'object' && error.reason === 'BROWSER_CLEANUP_UNCONFIRMED') return error;
    return Object.assign(Error('BROWSER_CLEANUP_UNCONFIRMED'),
      { reason: 'BROWSER_CLEANUP_UNCONFIRMED', cause: error });
  }
  function closeBrowser({ permanent = false } = {}) {
    if (permanent) browserStopped = true;
    if (browserClosing !== null) return browserClosing;
    const closing = closeOwnedBrowser();
    let shared;
    shared = closing.then(
      result => { if (browserClosing === shared) browserClosing = null; return result; },
      error => { if (browserClosing === shared) browserClosing = null; throw error; },
    );
    browserClosing = shared;
    return shared;
  }
  async function closeOwnedBrowser() {
    const starting = browserStarting;
    browserStarting = null;
    let started = null;
    if (starting !== null) {
      try { started = await starting; }
      catch (error) {
        // The browser never started, so nothing it owned survived. The
        // refusal is still recorded: the close reports what happened instead
        // of claiming a clean stop.
        browserCleanupError = browserCleanupError ?? error;
      }
    }
    // One owned handle: a broker that finished starting after the close was
    // requested is closed here too, instead of being dropped on the floor.
    const broker = browserBroker ?? started;
    if (broker === null) return;
    if (browserBroker === null) browserBroker = broker;
    try {
      await browserBroker.close();
      browserBroker = null;
      // The close is confirmed, so the earlier failure it replaces is no
      // longer outstanding.
      browserCleanupError = null;
    } catch (error) {
      browserCleanupError = browserCleanupError ?? browserCleanupFailure(error);
      throw browserCleanupError;
    }
  }
  if (typeof browser?.onRevoke === 'function') {
    browser.onRevoke(() => {
      void closeBrowser({ permanent: true }).catch(() => {});
    });
  }
  if (browser?.signal) {
    // A grant that was revoked before the broker existed leaves an aborted
    // signal, and an aborted signal never fires again. The browser is closed
    // here so a revoked grant never starts one.
    const stopOnRevocation = () => { void closeBrowser({ permanent: true }).catch(() => {}); };
    if (browser.signal.aborted) stopOnRevocation();
    else browser.signal.addEventListener('abort', stopOnRevocation, { once: true });
  }
  async function browserCall(args) {
    // The owner grant is revalidated on every call, so a revocation stops the
    // browser at its next operation instead of at the next session.
    try { browser.assertCurrent(); }
    catch (error) {
      // The grant is gone, so the browser stops now. A close that cannot be
      // confirmed is recorded for the session's own cleanup, and the caller
      // still receives the grant refusal.
      await closeBrowser({ permanent: true }).catch(() => {});
      throw Object.assign(Error('ACP_BROWSER_GRANT_UNAVAILABLE'), { reason: 'BROWSER_GRANT_REVOKED' });
    }
    let request;
    try { request = parseBrowserRequest(args); }
    catch (error) {
      throw Object.assign(Error('ACP_BROWSER_ARGUMENT_INVALID'), { reason: browserRefusalReason(error) });
    }
    const broker = await ensureBrowser();
    try { browser.assertCurrent(); }
    catch (error) {
      await closeBrowser({ permanent: true }).catch(() => {});
      throw Object.assign(Error('ACP_BROWSER_GRANT_UNAVAILABLE'), { reason: 'BROWSER_GRANT_REVOKED' });
    }
    try {
      // The request is already normalized: every field the broker may see has
      // passed the operation shape and the bounds above.
      return await broker.call(request);
    } catch (error) {
      throw Object.assign(Error('ACP_BROWSER_OPERATION_FAILED'), { reason: browserRefusalReason(error),
        detail: browserRefusalDetail(error) });
    }
  }
  try {
  if (grok) {
    for (const [name, rule] of [
      ['requirements.toml', 'server_command = ["/opt/acp-project-tools/client"]'],
      ['managed_config.toml', 'server_name = "codex-project-tools"\n\n[mcp_servers.codex-project-tools]\ncommand = "/opt/acp-project-tools/client"\nargs = []\nenv = { ACP_PROJECT_TOOLS_TOKEN = "${ACP_PROJECT_TOOLS_TOKEN}" }'],
    ]) {
      const file = path.join(root, name);
      fs.writeFileSync(file, 'allow_managed_mcp_servers_only = true\nenable_all_project_mcp_servers = false\n[[allowed_mcp_servers]]\n' + rule + '\n', { mode: 0o400, flag: 'wx' });
      policyFiles.push({ file, identity: fs.lstatSync(file) });
    }
  }
  // One authenticated frame, one bounded reply. The token is sent once and the
  // socket is closed immediately, so a slow or hostile peer cannot hold it.
  async function diagnosticsCall(args, signal) {
    if (signal?.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
    if (diagnostics.request) {
      const frame = await diagnostics.request({ operation: args.operation, filters: args.filters, signal });
      if (signal?.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
      if (frame?.ok === true && Object.hasOwn(frame, 'result') && frame.result != null) return frame.result;
      if (frame?.ok !== false) throw Error('ACP_DIAGNOSTICS_INVALID_FRAME');
      const reason = typeof frame.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(frame.reason) ? frame.reason : null;
      const error = Error(reason ?? 'ACP_DIAGNOSTICS_REFUSED');
      error.code = 'ACP_DIAGNOSTICS_REFUSED'; error.reason = reason;
      throw error;
    }
    const socket = net.createConnection(diagnostics.socketPath);
    try {
      return await new Promise((resolve, reject) => {
        const frameBuffer = Buffer.alloc(DIAGNOSTICS_CLIENT_REPLY_BYTES);
        let frameLength = 0, authed = false, settled = false;
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        const finish = (error, result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          socket.destroy();
          if (error) reject(error); else resolve(result);
        };
        const abort = () => finish(Error('ACP_TOOL_LEASE_RETIRED'));
        const timer = setTimeout(() => {
          const error = Error('ACP_DIAGNOSTICS_TIMEOUT');
          error.reason = 'request-timeout';
          finish(error);
        }, DIAGNOSTICS_CLIENT_TIMEOUT_MS);
        socket.on('error', error => finish(error));
        socket.on('close', () => finish(Error('ACP_DIAGNOSTICS_CLOSED')));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        socket.on('data', (chunk) => {
          if (settled) return;
          const newline = chunk.indexOf(0x0a);
          const part = newline < 0 ? chunk : chunk.subarray(0, newline);
          if (frameLength + part.length > DIAGNOSTICS_CLIENT_REPLY_BYTES)
            return finish(Error('ACP_DIAGNOSTICS_OVERSIZED'));
          part.copy(frameBuffer, frameLength);
          frameLength += part.length;
          if (newline < 0) return;
          // Neither the ready response nor the one result may contain an
          // unsolicited second frame or trailing bytes.
          if (newline + 1 !== chunk.length) return finish(Error('ACP_DIAGNOSTICS_UNEXPECTED_FRAME'));
          let frame;
          try { frame = JSON.parse(decoder.decode(frameBuffer.subarray(0, frameLength))); }
          catch { return finish(Error('ACP_DIAGNOSTICS_INVALID_FRAME')); }
          frameLength = 0;
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
            return finish(Error('ACP_DIAGNOSTICS_INVALID_FRAME'));
          }
          if (!authed) {
            if (frame.ok !== true || frame.ready !== true) return finish(Error('ACP_DIAGNOSTICS_AUTH_FAILED'));
            authed = true;
            socket.write(JSON.stringify({ operation: args.operation, filters: args.filters }) + '\n');
            return;
          }
          if (frame.ok === true && Object.hasOwn(frame, 'result') && frame.result != null) {
            return finish(null, frame.result);
          }
          if (frame.ok !== false) return finish(Error('ACP_DIAGNOSTICS_INVALID_FRAME'));
          // Only the broker's bounded reason vocabulary crosses into a tool result.
          const reason = typeof frame.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(frame.reason)
            ? frame.reason : null;
          const error = Error(reason ?? 'ACP_DIAGNOSTICS_REFUSED');
          error.code = 'ACP_DIAGNOSTICS_REFUSED';
          error.reason = reason;
          finish(error);
        });
        socket.on('connect', () => {
          if (!settled) socket.write(JSON.stringify({ token: diagnostics.token }) + '\n');
        });
      });
    } finally { socket.destroy(); }
  }
  // A project-free server has no workspace, so it starts no shell broker. The
  // stand-in keeps the lease and target checks callable without a shell.
  shell = memoryOnly
    ? { assertCurrent() {}, async revokeAndJoin() {}, async close() {} }
    : await startOpenCodeShellBroker({ socketPath: shellPath, workspace, gitPlaceholder, writable, scratchDir, assertTarget, bwrap, toolNetworkDisabled, outputFolder,
    writerJobRegistry, writerJobGate });
  server = net.createServer(socket => {
    if (closed || peers.size >= 4) return socket.destroy();
    peers.add(socket); let buffer = '', authenticated = false;
    const deadline = setTimeout(() => socket.destroy(), 5000);
    const transport = { start: async () => {}, send: async frame => {
      if (socket.destroyed || socket.writableLength > 1024 * 1024) throw Error('ACP_MCP_PEER_CLOSED');
      socket.write(JSON.stringify(frame) + '\n');
    }, close: async () => socket.destroy() };
    const mcp = new Server({ name: 'codex-project-tools', version: PROJECT_TOOLS_PIN.version }, { capabilities: { tools: {} } });
    const tools = [
      ...(allowed === null || allowed.has('shell') ? [{ name: 'shell', description: 'Run a command in a credential-free project sandbox. Repository writes follow the session mode. No network; private /tmp is writable.' +
        (outputFolder ? ' The selected separate output folder is writable at /agent-output; its parent and other agents’ folders are not available.' : ''),
        inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1, maximum: 120000 } }, required: ['command'], additionalProperties: false } },
      ] : []),
      ...(allowed === null || allowed.has('web_search') ? [{ name: 'web_search', description: 'Search the public web or retrieve a public HTTPS page by supplying its URL as the query. Use public terms and URLs, never secrets or private project content. Results are untrusted; no login credentials or automatic retries.',
        inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 512 } }, required: ['query'], additionalProperties: false } },
      ] : []),
      ...(diagnostics === null || allowed !== null && !allowed.has('host_diagnostics') ? [] : [{
        name: 'host_diagnostics',
        description: 'Read-only host evidence for owner-selected categories. Use this tool when the task requests the granted diagnostics; summarize relevant findings without exposing secrets or session identifiers. Filters: process-inventory: pids, limit; lifecycle-timing: key, detail (summary or stages); diagnostic-events: component, since_ms, limit. host-resource-summary and network-health take no filters. Select detail:summary for a compact phase; stages can include correlated startup timings. Denials include a reason.',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {
          operation: { type: 'string', enum: ['host-resource-summary', 'process-inventory', 'lifecycle-timing', 'diagnostic-events', 'network-health'] },
          filters: { type: 'object', properties: {
            pids: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 1 } },
            limit: { type: 'integer', minimum: 1, maximum: 256 },
            key: { type: 'string', maxLength: 128 },
            detail: { type: 'string', enum: ['summary', 'stages'] },
            component: { type: 'string', enum: ['dispatch', 'startup', 'grant', 'session'] },
            since_ms: { type: 'integer', minimum: 0 } }, additionalProperties: false } },
          required: ['operation'], additionalProperties: false } }]),
      ...(memory === null ? [] : memory.tools.filter(tool => allowed === null || allowed.has(tool.name))),
      ...(browser !== null && (allowed === null || allowed.has(BROWSER_TOOL_NAME)) ? [{
        name: BROWSER_TOOL_NAME,
        description: 'Run one fixed offline operation in the host-owned shared browser: open (offline HTML, a fixture from this session\'s workspace, a local site from that workspace served with its own assets, or a development server this session runs beside the browser with this session\'s own write authority), text, title, snapshot, click, fill, screenshot or close. The browser runs in its own confined namespace with no host files, no external network; only host-derived synthetic/local origins and workspace fixtures, a disposable per-session profile and no exposed debugging port.',
        inputSchema: { type: 'object', properties: {
          op: { type: 'string', enum: [...BROWSER_TOOL_OPERATIONS] },
          html: { type: 'string', maxLength: BROWSER_HTML_LIMIT_CHARS },
          fixture: { type: 'string', maxLength: BROWSER_FIXTURE_LIMIT_CHARS },
          site: { type: 'string', maxLength: BROWSER_FIXTURE_LIMIT_CHARS },
          dev: { type: 'object', additionalProperties: false, properties: {
            command: { type: 'array', items: { type: 'string', maxLength: 256 }, minItems: 1, maxItems: 32 },
            cwd: { type: 'string', maxLength: BROWSER_FIXTURE_LIMIT_CHARS },
            port: { type: 'integer', minimum: 1024, maximum: 65535 },
            path: { type: 'string', maxLength: 256 } } },
          selector: { type: 'string', maxLength: BROWSER_SELECTOR_LIMIT },
          value: { type: 'string', maxLength: BROWSER_VALUE_LIMIT } },
        required: ['op'], additionalProperties: false },
      }] : []),
    ];
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    mcp.setRequestHandler(CallToolRequestSchema, async request => {
      const active = lease;
      if (closed || !active || active.signal.aborted || workers.size >= 32) return { ...textResult({ error: 'Project tool lease unavailable or its queue is full.' }), isError: true };
      if (allowed !== null && !allowed.has(request.params.name)) {
        return { ...textResult({ error: 'Project tool is not allowed for this session.', reason: 'tool-not-allowed' }), isError: true };
      }
      const args = request.params.arguments ?? {};
      const work = toolQueue.then(async () => {
        if (closed || lease !== active || active.signal.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
        assertTarget(); shell.assertCurrent();
        if (memoryOnly && !PROJECT_FREE_TOOL_NAMES.includes(request.params.name))
          throw Error('ACP_PROJECT_TOOL_ARGUMENT_INVALID');
        if (request.params.name === 'shell' && Object.keys(args).every(k => ['command', 'cwd', 'timeout_ms'].includes(k)) &&
            (args.timeout_ms === undefined || Number.isInteger(args.timeout_ms) && args.timeout_ms >= 1 && args.timeout_ms <= 120000))
          return shellResult(shell, shellPath, active, args);
        if (request.params.name === 'host_diagnostics' && diagnostics !== null) {
          // The sandbox sends only the operation and filters. The host broker
          // re-authorizes against its own state; nothing here is trusted.
          const allowed = ['operation', 'filters'];
          if (Object.keys(args).some((key) => !allowed.includes(key))) throw Error('ACP_PROJECT_TOOL_ARGUMENT_INVALID');
          if (typeof args.operation !== 'string') throw Error('ACP_PROJECT_TOOL_ARGUMENT_INVALID');
          return await diagnosticsCall(args, active.signal);
        }
        if (memory !== null && ['memory_search', 'memory_read'].includes(request.params.name)) {
          // The host bounds the request before the read starts. The reader
          // repeats the same bounds, so a malformed request never reaches it.
          if (memory.validateArgs(request.params.name, args) !== true) throw Error('ACP_PROJECT_TOOL_ARGUMENT_INVALID');
          return memory.call(request.params.name, args, () => {
            if (closed || lease !== active || active.signal.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
            assertTarget(); shell.assertCurrent();
          });
        }
        if (request.params.name === BROWSER_TOOL_NAME && browser !== null) {
          // The broker owns the browser. The agent supplies only an operation
          // and offline HTML; the broker names every protocol method it sends.
          return await browserCall(args);
        }
        if (request.params.name === 'web_search' && Object.keys(args).join() === 'query' && typeof args.query === 'string' &&
            args.query.trim() && args.query.length <= 512 && !/[\x00-\x1f]/.test(args.query))
          return executeSearch({ root: deps.root, node, bwrap, worker: path.join(/^https:\/\//i.test(args.query) ? publicFetchCoreDir : coreDir, 'project-search-worker.mjs'),
            query: args.query, signal: active.signal, writerJobRegistry, writerJobGate,
            callerSessionId: active.sessionId, callerCallId: active.id });
        throw Error('ACP_PROJECT_TOOL_ARGUMENT_INVALID');
      });
      toolQueue = work.catch(() => {});
      workers.add(work);
      try {
        const result = await work;
        if (active.signal.aborted) throw Error('ACP_TOOL_LEASE_RETIRED');
        if (memory !== null && ['memory_search', 'memory_read'].includes(request.params.name)) memory.assertCurrent();
        return textResult(result);
      }
      catch (error) {
        // A denial names its reason. Collapsing every refusal into one generic
        // message hid whether the owner withheld the category, the grant
        // expired, or the request was malformed.
        const reason = typeof error?.reason === 'string' && error.reason.length <= 128 ? error.reason : null;
        if (active.signal.aborted || error?.message === 'ACP_TOOL_LEASE_RETIRED')
          return { ...textResult({ error: 'Project tool failed or its turn lease ended. No automatic retry.',
            ...(reason === null ? {} : { reason }) }), isError: true };
        // Any other failure is not a lease denial: name its reason instead.
        const refusal = reason ?? TOOL_ERROR_REASONS.get(error?.message) ?? null;
        // One bounded sentence may follow the reason, so an unavailable shared
        // browser says what to repair instead of only that it is unavailable.
        const detail = typeof error?.detail === 'string' && error.detail.length <= 200 ? error.detail : null;
        return { ...textResult({ error: `${TOOL_REFUSAL_TEXT.get(refusal) ?? 'Project tool failed.'} No automatic retry.`,
          ...(refusal === null ? {} : { reason: refusal }),
          ...(detail === null ? {} : { detail }) }), isError: true };
      }
      finally { workers.delete(work); }
    });
    socket.on('error', error => transport.onerror?.(error));
    socket.once('close', () => { clearTimeout(deadline); peers.delete(socket); transport.onclose?.(); });
    socket.on('data', chunk => {
      buffer += chunk; if (buffer.length > 1024 * 1024) return socket.destroy();
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const frame = JSON.parse(line);
          if (!authenticated) {
            const supplied = Buffer.from(typeof frame.token === 'string' ? frame.token : '');
            if (Object.keys(frame).join() !== 'token' || supplied.length !== token.length || !timingSafeEqual(supplied, Buffer.from(token))) return socket.destroy();
            authenticated = true; clearTimeout(deadline);
            mcp.connect(transport).catch(() => socket.destroy());
          } else transport.onmessage?.(frame);
        } catch { socket.destroy(); }
      }
    });
  });
  socketAlias = await listenOnPrivateSocketAlias({ server, socketPath, aliasPrefix: '.socket-alias-',
    socketChangedCode: 'ACP_TOOL_SOCKET_CHANGED',
    cleanupCode: 'ACP_PROJECT_TOOLS_STARTUP_CLEANUP_UNCONFIRMED',
    serverCleanupCode: 'ACP_PROJECT_TOOLS_SERVER_CLEANUP_UNCONFIRMED' });
  function revoke() {
    if (revoking) return revoking;
    if (!retired) {
      const previous = lease; lease = null;
      if (!previous && workers.size === 0) return Promise.resolve();
      // Keep the identity after a failed join: otherwise a later activation
      // could overlap a shell that the host never proved stopped.
      retired = { jobId: previous?.id ?? null, drain: null };
      previous?.controller.abort();
      if (revoking) return revoking;
    }
    const retiring = retired;
    if (!retiring.drain) {
      const work = (async () => {
        if (retiring.jobId !== null) await shell.revokeAndJoin(retiring.jobId);
        await Promise.allSettled([...workers]);
        // The browser must not outlive the lease that authorized it.
        await closeBrowser();
      })();
      retiring.drain = work.then(() => { if (retired === retiring) retired = null; })
        .finally(() => { retiring.drain = null; });
      // A caller can time out before the actual work settles. Keep observing
      // its result without releasing the retirement fence.
      retiring.drain.catch(() => {});
    }
    let timer;
    revoking = Promise.race([retiring.drain, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('ACP_PROJECT_TOOLS_CLEANUP_UNCONFIRMED')), TOOL_RETIRE_TIMEOUT_MS);
    })]).finally(() => { clearTimeout(timer); revoking = null; });
    return revoking;
  }
  return { root, socketPath, token,
    memoryToolNames: memory === null ? [] : memory.tools.filter(tool => allowed === null || allowed.has(tool.name)).map(tool => tool.name),
    browserToolNames: browser === null || allowed !== null && !allowed.has(BROWSER_TOOL_NAME) ? [] : [BROWSER_TOOL_NAME],
    config: { name: 'codex-project-tools', command: NS + '/client', args: [], env: [{ name: 'ACP_PROJECT_TOOLS_TOKEN', value: token }] },
    mounts: ['--dir', NS, '--ro-bind', socketPath, NS + '/socket', '--ro-bind', client.file, NS + '/client',
      '--ro-bind', node, '/opt/node', '--ro-bind', deps.root, '/opt/acp-tool-deps',
      // The broker socket is not mounted into the sandbox. The host process
      // makes the call, so a compromised sandbox has no path to the broker and
      // cannot occupy its peer slots.
      ...(grok ? ['--dir', '/etc/grok', ...policyFiles.flatMap(({ file }) => ['--ro-bind', file, '/etc/grok/' + path.basename(file)])] : [])],
    activate(sessionId) {
      if (closed || lease || retired || revoking || typeof sessionId !== 'string' || !sessionId) throw Error('ACP_TOOL_PROMPT_OVERLAP');
      assertTarget(); shell.assertCurrent();
      const controller = new AbortController(); lease = { id: 'tool-turn-' + (++counter), sessionId, controller, signal: controller.signal };
    },
    revoke,
    revokeBrowser: () => closeBrowser({ permanent: true }),
    close() { return closing ??= (async () => {
      closed = true;
      let revokeFailure = null;
      try { await revoke(); } catch (error) { revokeFailure = error; }
      // Do not remove the project socket or claim cleanup while host-local
      // collection still runs. A later close may confirm it and retry.
      if (diagnostics?.close && (await diagnostics.close())?.closed !== true)
        throw Error('ACP_DIAGNOSTICS_CLEANUP_UNCONFIRMED');
      await Promise.all([...peers].map(peer => new Promise(resolve => {
        peer.once('close', resolve); peer.destroy();
      })));
      await closeProjectListener(); await shell.close();
      let browserFailure = null;
      try { await closeBrowser({ permanent: true }); }
      catch (error) { browserFailure = error; }
      // The socket and the policy files are removed before a cleanup failure
      // is reported: a browser that could not be closed must not leave this
      // session's files behind on every lease close. The removal is
      // idempotent, so a retried close does not fail on its own first
      // attempt's work.
      removeOwnedProjectSocket();
      for (const { file, identity } of policyFiles) {
        let current = null;
        try { current = fs.lstatSync(file); }
        catch (error) { if (error?.code !== 'ENOENT') throw error; continue; }
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) throw Error('ACP_TOOL_POLICY_CHANGED');
        fs.unlinkSync(file);
      }
      fs.rmSync(scratchDir, { recursive: true, force: true });
      try { fs.rmdirSync(root); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      // Every unconfirmed cleanup is surfaced together, so a caller never sees
      // a clean close while one of them is still open.
      const failures = [];
      for (const error of [revokeFailure, browserFailure, browserCleanupError]) {
        if (error === null || error === undefined) continue;
        if (!failures.includes(error)) failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'ACP_PROJECT_TOOLS_CLEANUP_UNCONFIRMED');
      return { closed: true, workers: workers.size, peers: peers.size, socketRemoved: true };
    })().catch(error => { closing = null; throw error; }); },
  };
  } catch (error) {
    try {
      await Promise.all([...peers].map(peer => new Promise(resolve => { peer.once('close', resolve); peer.destroy(); })));
      await closeProjectListener({ checkPublic: false });
      if (!socketAlias) await closeUnpublishedProjectServer();
      await shell?.close();
      await closeBrowser({ permanent: true });
      if (diagnostics?.close && (await diagnostics.close())?.closed !== true)
        throw Error('ACP_DIAGNOSTICS_CLEANUP_UNCONFIRMED');
      removeOwnedProjectSocket({ strict: false });
      for (const { file, identity } of policyFiles) {
        const current = fs.lstatSync(file);
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino)
          throw Error('ACP_TOOL_POLICY_CHANGED');
        fs.unlinkSync(file);
      }
      fs.rmSync(scratchDir, { recursive: true, force: true });
      fs.rmdirSync(root);
    } catch (cleanup) { throw new AggregateError([error, cleanup], 'ACP_PROJECT_TOOLS_STARTUP_CLEANUP_UNCONFIRMED'); }
    throw error;
  }
}
