// Muse ACP 1.4.1 confined candidate runtime with separately gated writers.
//
// One bwrap namespace per child: the Muse ACP agent (scripts/acp/muse-acp-agent.mjs)
// disables writes/shell for readers and exposes both for isolated writers, with no host network,
// and a private Muse home whose settings point the provider endpoint at a
// loopback socat relay. The relay reaches the host-side credential broker over
// a Unix socket; only the broker holds the owner's Meta key and it forwards
// exclusively to api.meta.ai for the admitted model. Muse itself carries a
// synthetic key that is worthless outside this namespace.
//
// Registration checks the staged runtime and selected access mode; this
// module alone enables nothing.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from "./host-project-context.mjs";
import { verifyRecordedCheckout, scopedCustodyFields } from "./host-isolated-worktree.mjs";
import { resolveSystemExecutable, systemFileDigest, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { prepareSessionHome } from './host-session-home.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';

const execFileAsync = promisify(execFile);
const modelPolicyUrl = new URL('./acp/muse-model-policy.mjs', import.meta.url);
const { MUSE_MODEL_CATALOG_READ, validMuseEffortId, validMuseModelId } = await import(existsSync(fileURLToPath(modelPolicyUrl))
  ? modelPolicyUrl.href : new URL('../../scripts/acp/muse-model-policy.mjs', import.meta.url).href);
export const MUSE_DEFAULT_EFFORT = "max";
export { validMuseEffortId };
export const MUSE_ROLE_ID = "muse-143-readonly-contributor";
export const MUSE_NATIVE_ROLE_ID = "muse-143-readonly-native";
export const MUSE_WRITE_ROLE_ID = "muse-native-isolated-writer";
export const MUSE_AUTHORITY = "api.meta.ai:443";
const CLI_VERSION = TESTED_ACP_VERSIONS.muse.cli;
export const SDK_VERSION = TESTED_ACP_VERSIONS.muse.adapter;
const TARGET = "/workspace";
const RELAY_PORT = 38123;
const MAX_SESSIONS_PER_INSTANCE = 1;

// The discovery adapter owns this snapshot; compare it with its bound ACP
// session before exposing any of the advertised models and per-model efforts.
export async function collectMuseModelCatalog(core, job) {
  const model = job.configSelections.find(entry => entry.id === 'model' && entry.type === 'select');
  const effort = job.configSelections.find(entry => entry.id === 'thought_level' && entry.type === 'select');
  if (!model?.options.length || model.options.length > 512 || !effort?.options.length)
    throw Error('Muse ACP returned no usable model catalog');
  const snapshot = await core.readSessionExtension(job.jobId, MUSE_MODEL_CATALOG_READ);
  if (!Array.isArray(snapshot?.models) || snapshot.models.length !== model.options.length)
    throw Error('Muse ACP catalog snapshot did not match its session');
  const modelOptions = snapshot.models.map((row, index) => {
    const advertised = model.options[index];
    if (!validMuseModelId(row?.id) || row.id !== advertised.value || row.label !== advertised.name ||
        !Array.isArray(row.efforts) || row.efforts.length < 1 || row.efforts.length > 64 ||
        row.efforts.some(value => !validMuseEffortId(value)) || new Set(row.efforts).size !== row.efforts.length)
      throw Error('Muse ACP catalog snapshot did not match its session');
    return { id: row.id, label: row.label,
      effortOptions: row.efforts.map(value => ({ id: value, label: value })) };
  });
  const current = modelOptions.find(row => row.id === model.currentValue);
  if (!current || !current.effortOptions.some(option => option.id === effort.currentValue) ||
      JSON.stringify(current.effortOptions.map(option => option.id)) !== JSON.stringify(effort.options.map(option => option.value)))
    throw Error('Muse ACP catalog snapshot did not match its current effort');
  return modelOptions;
}
const SOURCE_FILES = Object.freeze([
  "host-output-folder.mjs", "host-project-folder.mjs", "host-project-folder-launch.mjs",
  "agent-failure-signals.mjs", "host-owner-mcp-client.mjs", "host-assignment-mcp-client.mjs",
  "host-runtime.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-memory-access.mjs", "host-agent-config.mjs", "host-trusted-host-scopes.mjs", "host-route-pause-policy.mjs", "host-muse-runtime.mjs", "host-muse-adapter.mjs", "host-project-context.mjs", "host-system-runtime.mjs",
  "host-isolated-worktree.mjs",
  "host-pi-api-key-providers.mjs", "host-catalog-lease.mjs", "host-plan-approval-store.mjs",
  "host-trusted-host-config.mjs", "host-trusted-host-access.mjs", "host-trusted-host-launch.mjs",
  "host-startup-timing.mjs", "host-usage-tokens.mjs", "host-live-usage-companion.mjs",
  "child-task-journal.mjs", "host-codex-runtime.mjs", "host-codex-system.mjs",
  "host-route-timing.mjs", "host-session-home.mjs", "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "acp/core.mjs", "acp/claude-usage-limit-policy.mjs", "acp/evidence.mjs", "acp/protocol-v1.mjs",
  "acp/schema-v1-validator.mjs", "acp/verify-schema-pin.mjs",
  "acp/schema-pin.json", "acp/schema/v1/meta.json", "acp/schema/v1/schema.json",
  "acp/stdio-transport.mjs", "acp/pi-tree-digest.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs", "acp/bubblewrap-argv.mjs",
  'acp/project-tools.mjs', 'acp/browser-broker.mjs', 'acp/browser-cdp.mjs', 'acp/browser-confinement.mjs', 'acp/browser-proof.mjs', 'acp/browser-playwright.mjs', 'acp/browser-page.mjs', 'acp/browser-playwright-child.mjs', 'acp/project-tools-transport.mjs', 'acp/project-tools-client.c', 'acp/project-tools-provision.mjs', 'acp/project-tools-bundle.mjs', 'acp/project-search-worker.mjs', 'acp/project-tools-policy.mjs', 'acp/pi-project-tools.mjs', 'acp/opencode-shell-broker.mjs',
  "acp/muse-acp-agent.mjs", "acp/muse-model-policy.mjs", "acp/muse-approval-policy.mjs", "acp/muse-provider-broker.mjs", "acp/muse-credential.mjs",
  // The Muse adapter reaches the shared ACP assignment plane through a literal
  // dynamic import, and the shared host reaches the native dispatch plane and
  // the Grok route the same way. A digest that skips those edges would not
  // change when the modules they load change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs", "host-native-dispatch.mjs", "host-task-context-resolver.mjs",
  "host-grok-auth.mjs", "host-grok-cleanup.mjs", "host-credential-cleanup.mjs", "host-grok-runtime.mjs",
  "acp/grok-connect-proxy.mjs", "acp/connect-budget.mjs",
  // The writer scope plane and the child-task stores are reached through
  // multi-line imports, which a single-line scan would not see.
  "host-writer-scope.mjs", "host-scope-gate-actor.mjs", "host-release-contracts.mjs",
  "child-task-store.mjs", "journal-lock-holds.mjs", "child-task-store-v2.mjs",
  "host-council-continuity.mjs", "host-council-demand.mjs",
  "acp/project-tools-research-transport.mjs", "host-auth-refresh.mjs", "host-codex-connect-proxy.mjs",
  "host-deepseek-adapter.mjs", "host-deepseek-broker.mjs", "host-deepseek-custom-providers.mjs",
  "host-deepseek-prompt-budget.mjs", "host-deepseek-runtime.mjs", "host-deepseek-upstream.mjs",
  "host-input-staging.mjs", "host-mcode-adapter.mjs", "host-mcode-auth.mjs",
  "host-mcode-broker.mjs", "host-mcode-credential.mjs", "host-mcode-prompt-budget.mjs",
  "host-mcode-runtime.mjs", "host-mcode-upstream.mjs", "host-mimo-adapter.mjs",
  "host-mimo-broker.mjs", "host-mimo-contract.mjs", "host-mimo-native.mjs",
  "host-mimo-runtime.mjs", "host-mimo-upstream.mjs", "host-owner-mcp-broker.mjs",
  "host-owner-mcp-config.mjs", "host-pi-provider-catalog.mjs", "host-qwen-adapter.mjs",
  "host-qwen-broker.mjs", "host-qwen-credentials.mjs", "host-qwen-native.mjs",
  "host-qwen-prompt-budget.mjs", "host-qwen-runtime.mjs", "host-qwen-upstream.mjs",
  "host-session-supervisor.mjs", "host-trusted-host-mcp.mjs", "host-vibe-catalog.mjs",
  "host-vibe-credential.mjs", "host-vibe-system.mjs", "host-vibe-trusted.mjs",
  // The shared host loads the child-task service and its readiness evaluation
  // through a literal feature-dir edge (host-runtime.mjs). The service plane
  // and every adapter it reaches decide grants, intents, acknowledgements and
  // results, so each module it loads is part of this identity.
  "host-child-task-service.mjs", "host-compaction.mjs", "host-workflow-readiness.mjs", "host-send-intent.mjs",
  "host-dispatch-ack.mjs", "host-grant-changes.mjs", "host-checkout-reuse.mjs",
  "host-credential-expiry.mjs", "host-child-transfer-ledger.mjs", "host-session-lifecycle.mjs",
  "host-assigned-folder.mjs", "host-auto-resume.mjs", "host-complete-result.mjs",
  "host-council-defaults.mjs", "host-current-checkout-response-binding.mjs",
  "host-current-checkout-target.mjs", "host-diagnostics.mjs", "host-diagnostics-broker.mjs",
  "host-model-wait-policy.mjs", "host-output-inventory.mjs", "host-output-sink.mjs",
  "host-recovery-policy.mjs", "host-route-health.mjs", "pi-acp-reply-source.mjs",
  "host-agy-adapter.mjs", "host-agy-candidate.mjs", "host-agy-connect-deadline.mjs",
  "host-agy-connect-guard.mjs", "host-agy-connect-proxy.mjs", "host-agy-namespace-relay.mjs",
  "host-agy-project-view.mjs", "host-agy-runtime.mjs", "host-agy-sandbox-supervisor.mjs",
  "host-claude-adapter.mjs", "host-claude-candidate.mjs", "host-claude-connect-proxy.mjs",
  "host-claude-runtime.mjs", "host-claude-system.mjs", "host-codex-adapter.mjs",
  "host-connect-tls.mjs",
  "host-grok-adapter.mjs",
  "host-grok-protocol.mjs", "host-opencode-adapter.mjs", "host-opencode-candidate.mjs",
  "host-opencode-extended-adapter.mjs", "host-opencode-oauth-adapter.mjs",
  "host-opencode-oauth-candidate.mjs", "host-opencode-oauth-credential-store.mjs",
  "host-opencode-oauth-launcher.mjs", "host-opencode-oauth-runtime.mjs",
  "host-opencode-runtime.mjs", "host-opencode-xai-auth.mjs", "host-pi-adapter.mjs",
  "host-pi-api-key-adapter.mjs", "host-pi-api-key-runtime.mjs", "host-pi-runtime.mjs",
  "host-pi-system.mjs", "host-pi-trusted-host.mjs", "host-vibe-acp-session.mjs",
  "host-vibe-adapter.mjs", "host-vibe-runtime.mjs",
  "acp/claude-notification-transport.mjs", "acp/codex-notification-transport.mjs",
  "acp/meta-connect-proxy.mjs", "acp/opencode-adapter.mjs",
  "acp/opencode-credential-proxy.mjs", "acp/opencode-credential-store.mjs",
  "acp/opencode-development-shell.sh", "acp/opencode-direct-key-candidates.mjs",
  "acp/opencode-fileops.py", "acp/opencode-shell-client.py",
  "acp/opencode-tool-contract.mjs", "acp/pi-compat-transport.mjs",
  "acp/tool-layout.mjs",
  "contract.v1.json", "council-adapters.mjs", "council-judgment.mjs", "council-obligations.mjs",
  "host-candidate-observation.mjs", "host-council-admission.mjs", "host-council-attempts.mjs",
  "host-council-brief-compat.mjs", "host-council-capture.mjs", "host-council-observation.mjs",
  "host-council-policy.mjs", "host-council-production-routes.mjs", "host-council-production.mjs",
  "host-council-rollout.mjs", "host-council-routes.mjs", "host-council-store.mjs",
  "host-evidence-policy.mjs", "host-mcode-xiaomi.mjs", "host-native-sessions.mjs",
  "host-projectless-eligibility.mjs", "host-provider-accounts.mjs", "host-qwen-tree-digest-worker.mjs",
  "host-read-only-branch.mjs", "host-reconciliation-progress.mjs", "host-resource-custody.mjs",
  "host-resource-identity.mjs", "host-slash-commands.mjs", "host-workspace-trust.mjs",
  "markdown-preview/vendor/marked.umd.js",
]);

const digest = systemFileDigest;

async function exactFile(file, expected, executable = false) {
  if (await realpath(file) !== file) throw new Error("Muse prerequisite is a symlink: " + file);
  const info = await stat(file);
  if (!info.isFile() || (executable && (info.mode & 0o111) === 0) ||
      (expected && await digest(file) !== expected)) {
    throw new Error("Muse prerequisite identity mismatch: " + file);
  }
  return file;
}

async function processBirth(pid) {
  const line = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = line.slice(line.lastIndexOf(")") + 2).trim().split(/\s+/);
  return { pid, parent: Number(fields[1]), startTicks: fields[19] };
}

export async function museActiveShellProcessGone(proof) {
  if (!Number.isSafeInteger(proof?.process?.pid) || !/^\d+$/.test(proof.process.startTicks ?? '')) return false;
  try { return (await processBirth(proof.process.pid)).startTicks !== proof.process.startTicks; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return true; throw error; }
}

export async function museProcessThreadChildren(pid, procRoot = '/proc') {
  const invalid = () => { throw Error('MUSE_ACTIVE_SHELL_PROCESS_UNPROVEN'); };
  if (!Number.isSafeInteger(pid) || pid < 1) return invalid();
  const taskRoot = path.join(procRoot, String(pid), 'task');
  const threads = await readdir(taskRoot);
  if (!threads.length || threads.length > 256 || threads.some(t => !/^[1-9][0-9]*$/.test(t) || !Number.isSafeInteger(Number(t)))) return invalid();
  const children = new Set();
  for (const tid of threads) {
    const threadRoot = path.join(taskRoot, tid);
    let text;
    try { text = await readFile(path.join(threadRoot, 'children'), 'utf8'); }
    catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      const live = await stat(threadRoot).catch(e => {
        if (!['ENOENT', 'ESRCH'].includes(e.code)) throw e;
        return null;
      });
      if (live) return invalid();
      continue;
    }
    if (Buffer.byteLength(text) > 65536) return invalid();
    const ids = text.trim() ? text.trim().split(/\s+/) : [];
    if (ids.length > 256 || ids.some(id => !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)))) return invalid();
    for (const id of ids) children.add(Number(id));
    if (children.size > 256) return invalid();
  }
  return [...children].sort((a, b) => a - b);
}

export async function attestMuseActiveShell(transport, projectRoot, agent, { nodeFile, nonce, script, marker, startedAfterTicks }) {
  const same = (a, b) => a.pid === b.pid && a.parent === b.parent && a.startTicks === b.startTicks;
  const ns = pid => Promise.all(['mnt', 'net', 'pid', 'user'].map(n => readlink(`/proc/${pid}/ns/${n}`)));
  const expectedNs = ['mount', 'network', 'pid', 'user'].map(k => agent.namespaces[k]);
  if (!/^\d+$/.test(startedAfterTicks ?? '') || !transport.hasExactLiveIdentity() || agent.transport.pid !== transport.identity.pid ||
      agent.transport.startTicks !== transport.identity.startTicks) throw Error('MUSE_ACTIVE_SHELL_OWNER_CHANGED');
  const file = await open(path.join(projectRoot, marker), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let record;
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.size > 1024 || st.mode & 0o077)
      throw Error('MUSE_ACTIVE_SHELL_MARKER_INVALID');
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    if (bytesRead !== st.size || bytesRead > 1024 || after.size !== st.size || after.mtimeMs !== st.mtimeMs ||
        after.ctimeMs !== st.ctimeMs) throw Error('MUSE_ACTIVE_SHELL_MARKER_INVALID');
    record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await file.close(); }
  if (Object.keys(record).sort().join(',') !== 'nonce,pid,startTicks' || record.nonce !== nonce ||
      !Number.isSafeInteger(record.pid) || record.pid < 1 || !/^\d+$/.test(record.startTicks ?? ''))
    throw Error('MUSE_ACTIVE_SHELL_MARKER_INVALID');
  const expectedNode = await stat(await realpath(nodeFile)), workspace = await stat(projectRoot);
  const queue = [{ pid: transport.identity.pid, chain: [] }], matches = [];
  let count = 0;
  while (queue.length && count++ < 256) {
    const next = queue.shift();
    try {
      const birth = await processBirth(next.pid), chain = [...next.chain, birth];
      if (next.chain.length && birth.parent !== next.chain.at(-1).pid) continue;
      // Native CLI workers can spawn children on any TID, not only the leader.
      if (chain.length < 16) for (const pid of await museProcessThreadChildren(next.pid))
        queue.push({ pid, chain });
      const exe = await stat(`/proc/${next.pid}/exe`);
      if (exe.dev !== expectedNode.dev || exe.ino !== expectedNode.ino) continue;
      const argv = (await readFile(`/proc/${next.pid}/cmdline`, 'utf8')).split('\0').slice(0, -1);
      if (argv.length !== 3 || argv[1] !== '-e' || argv[2] !== script) continue;
      if (JSON.stringify(await ns(next.pid)) !== JSON.stringify(expectedNs)) continue;
      const cwd = await stat(`/proc/${next.pid}/cwd`);
      if (cwd.dev !== workspace.dev || cwd.ino !== workspace.ino) continue;
      const status = await readFile(`/proc/${next.pid}/status`, 'utf8');
      const namespacePid = Number(status.match(/^NSpid:\s+([\d\s]+)$/m)?.[1].trim().split(/\s+/).at(-1));
      if (namespacePid !== record.pid || birth.startTicks !== record.startTicks || BigInt(birth.startTicks) <= BigInt(startedAfterTicks) ||
          !agent.processChain.every((p, i) => same(p, chain[i] ?? {}))) continue;
      const current = await Promise.all(chain.map(p => processBirth(p.pid)));
      const liveExe = await stat(`/proc/${next.pid}/exe`);
      if (!transport.hasExactLiveIdentity() || !chain.every((p, i) => same(p, current[i])) ||
          JSON.stringify(await ns(next.pid)) !== JSON.stringify(expectedNs) ||
          liveExe.dev !== expectedNode.dev || liveExe.ino !== expectedNode.ino ||
          (await readFile(`/proc/${next.pid}/cmdline`, 'utf8')) !== argv.join('\0') + '\0') continue;
      matches.push({ process: birth, processChain: chain, namespaces: { ...agent.namespaces },
        transport: { ...agent.transport }, agentProcess: { ...agent.processChain.at(-1) },
        workspace: { device: workspace.dev, inode: workspace.ino },
        executable: { device: exe.dev, inode: exe.ino }, commandSha256: createHash('sha256').update(script).digest('hex'),
        marker: record, startedAfterTicks, observedAtMs: Date.now() });
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  if (queue.length || matches.length !== 1) throw Error('MUSE_ACTIVE_SHELL_PROCESS_UNPROVEN');
  return matches[0];
}

async function attestMuseAgentNamespace(transport, projectRoot, { writable }) {
  const identity = transport.identity;
  const hostNet = await readlink("/proc/self/ns/net");
  const deadline = Date.now() + 5_000;
  const namespaceIds = pid => Promise.all(["mnt", "net", "pid", "user"].map(n => readlink(`/proc/${pid}/ns/${n}`)));
  const sameBirth = (a, b) => a.pid === b.pid && a.parent === b.parent && a.startTicks === b.startTicks;
  while (Date.now() < deadline) {
    if (!transport.hasExactLiveIdentity()) throw Error("Muse transport process identity changed");
    const queue = [{ pid: identity.pid, chain: [] }]; let count = 0;
    while (queue.length && count++ < 128) {
      const next = queue.shift();
      try {
        const birth = await processBirth(next.pid), chain = [...next.chain, birth];
        if (next.chain.length && birth.parent !== next.chain.at(-1).pid) continue;
        if (chain[0].startTicks !== identity.startTicks) throw Error("Muse transport birth identity changed");
        if (chain.length < 8) {
          const children = await readFile(`/proc/${next.pid}/task/${next.pid}/children`, "utf8");
          for (const pid of children.trim().split(/\s+/).filter(Boolean)) queue.push({ pid: Number(pid), chain });
        }
        if (await readlink(`/proc/${next.pid}/exe`) !== "/opt/node-bin/node") continue;
        const ns = await namespaceIds(next.pid), root = `/proc/${next.pid}/root`;
        if (ns[1] === hostNet) continue;
        const workspace = await stat(root + "/workspace");
        if (projectRoot) {
          const source = await stat(projectRoot);
          if (workspace.dev !== source.dev || workspace.ino !== source.ino) continue;
        } else if ((await readdir(root + "/workspace")).length !== 0) continue;
        const mounts = (await readFile(`/proc/${next.pid}/mountinfo`, "utf8")).trim().split("\n").map(l => l.split(" "));
        const at = name => mounts.filter(m => m[4] === name);
        const rootMount = at('/');
        if (rootMount.length !== 1 || !rootMount[0][5].split(',').includes('ro')) continue;
        const workspaceMount = at(projectRoot ? "/workspace" : "/"), gitMount = at("/workspace/.git");
        if (workspaceMount.length !== 1 || projectRoot &&
            !workspaceMount[0][5].split(",").includes(writable ? "rw" : "ro")) continue;
        let git = null;
        if (writable) {
          const expected = await stat(path.join(projectRoot, ".git")), mounted = await stat(root + "/workspace/.git");
          if (gitMount.length !== 1 || !gitMount[0][5].split(",").includes("ro") ||
              expected.dev !== mounted.dev || expected.ino !== mounted.ino) continue;
          git = { device: mounted.dev, inode: mounted.ino };
        }
        const current = await Promise.all(chain.map(p => processBirth(p.pid)));
        if (!transport.hasExactLiveIdentity() || !chain.every((p, i) => sameBirth(p, current[i])) ||
            JSON.stringify(ns) !== JSON.stringify(await namespaceIds(next.pid)) ||
            await readlink(`/proc/${next.pid}/exe`) !== "/opt/node-bin/node") continue;
        return { transport: { pid: identity.pid, startTicks: identity.startTicks, processGroupId: identity.processGroupId },
          processChain: chain, namespaces: { mount: ns[0], network: ns[1], pid: ns[2], user: ns[3] },
          rootFilesystem: { readOnly: true, backingMountFlags: rootMount[0][5].split(',') },
          workspace: { device: workspace.dev, inode: workspace.ino, writable: projectRoot ? writable : null,
            empty: projectRoot === null, backingMountFlags: workspaceMount[0][5].split(",") }, git };
      } catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error("Muse owned agent namespace did not prove its process and mounts");
}

async function systemExecutable(name, home) {
  return resolveSystemExecutable(name, { home });
}

export async function resolveSystemMuseNode(home = os.homedir()) {
  return systemExecutable('node', home);
}

export async function resolveSystemMuseSdk(home = os.homedir(), node = null) {
  const roots = [];
  if (node) roots.push(path.resolve(path.dirname(node), '../lib/node_modules'));
  roots.push(path.join(home, '.local/lib/node_modules'), path.join(home, '.npm-global/lib/node_modules'));
  roots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules');
  for (const root of new Set(roots)) {
    try {
      const sdk = await realpath(path.join(root, '@muse-code/sdk'));
      const metadata = JSON.parse(await readFile(path.join(sdk, 'package.json'), 'utf8'));
      if (metadata?.name === '@muse-code/sdk') return sdk;
    } catch {}
  }
  throw Error('System Muse SDK was not found; install @muse-code/sdk');
}

export async function resolveSystemMuseSdkRuntime(home, sdkDir = null) {
  const node = await resolveSystemMuseNode(home);
  if (sdkDir) return { node, sdkDir: await realpath(sdkDir) };
  try {
    return { node, sdkDir: await resolveSystemMuseSdk(home, node) };
  } catch (error) {
    // Desktop can find distro Node first, even when the SDK is installed in
    // a mise Node prefix. Only consider prefixes that contain the SDK.
    const installs = path.join(home, '.local/share/mise/installs/node');
    const versions = await readdir(installs, { withFileTypes: true }).catch(() => []);
    if (versions.length > 512) throw error;
    const prefixes = versions.filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
      .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const version of prefixes) {
      try {
        const candidate = await realpath(path.join(installs, version, 'bin/node'));
        const metadata = await stat(candidate);
        if (!metadata.isFile() || !(metadata.mode & 0o111)) continue;
        const candidateSdk = await resolveSystemMuseSdk(home, candidate);
        return { node: candidate, sdkDir: candidateSdk };
      } catch { /* try the next Node prefix */ }
    }
    throw error;
  }
}

// Muse's launcher selects a native executable through this adjacent marker.
// Resolve that selection without running the self-updating launcher.
export async function resolveActiveMuseBinary(home = os.homedir()) {
  const launcher = await systemExecutable('muse', home);
  try {
    const version = (await readFile(path.join(path.dirname(launcher), '.muse-version'), 'utf8')).trim();
    if (/^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/.test(version)) {
      const active = await realpath(path.join(path.dirname(launcher), `muse-bin-${version}`));
      const info = await stat(active);
      if (info.isFile() && (info.mode & 0o111)) return active;
    }
  } catch {}
  return realpath(launcher);
}

function files(home, featureDir, { museBin, sdkDir, node, bwrap, socat }) {
  return {
    museBin,
    sdkDir,
    node,
    bwrap,
    socat,
    agent: path.join(featureDir, "acp/muse-acp-agent.mjs"),
    brokerModule: path.join(featureDir, "acp/muse-provider-broker.mjs"),
    credentialModule: path.join(featureDir, "acp/muse-credential.mjs"),
    digestModule: path.join(featureDir, "acp/pi-tree-digest.mjs"),
    transportModule: path.join(featureDir, "acp/stdio-transport.mjs"),
    coreModule: path.join(featureDir, "acp/core.mjs"),
  };
}

export function sandboxArgs(f, runRoot, projectRoot = null, { museSha256, effort, modelId = null,
  writable = false, directOptions = null, sessionHome = null }) {
  if (directOptions && (!writable || directOptions.projectRoot !== projectRoot))
    throw Error('MUSE_CURRENT_CHECKOUT_TARGET_INVALID');
  const home = path.join(runRoot, "home");
  return [
    "--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
    "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", "/opt/node-bin", "--dir", "/opt/socat", "--dir", "/opt/muse", "--dir", "/opt/muse-acp", "--tmpfs", "/etc",
    "--dir", "/sandbox-home", "--dir", TARGET, ...(directOptions ? currentCheckoutMountArgs(directOptions) : writable ?
      ["--bind", projectRoot, TARGET, "--ro-bind", path.join(projectRoot, ".git"), TARGET + "/.git"] :
      projectReadOnlyMount(projectRoot)),
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl", "--remount-ro", "/etc",
    "--bind", home, "/sandbox-home",
    ...(sessionHome ? ["--bind", path.join(sessionHome, "sessions"), "/sandbox-home/.local/share/muse/sessions"] : []),
    "--ro-bind", f.museBin, "/opt/muse/muse",
    "--ro-bind", f.node, "/opt/node-bin/node",
    "--ro-bind", f.socat, "/opt/socat/socat",
    "--ro-bind", f.agent, "/opt/muse-acp/muse-acp-agent.mjs",
    "--ro-bind", path.join(path.dirname(f.agent), "muse-model-policy.mjs"), "/opt/muse-acp/muse-model-policy.mjs",
    "--ro-bind", path.join(path.dirname(f.agent), "muse-approval-policy.mjs"), "/opt/muse-acp/muse-approval-policy.mjs",
    "--ro-bind", path.join(path.dirname(f.agent), "project-tools-policy.mjs"), "/opt/muse-acp/project-tools-policy.mjs",
    "--ro-bind", f.sdkDir, "/opt/muse-sdk",
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "XDG_CONFIG_HOME", "/sandbox-home/.config",
    "--setenv", "XDG_STATE_HOME", "/sandbox-home/.local/state",
    "--setenv", "XDG_DATA_HOME", "/sandbox-home/.local/share",
    "--setenv", "XDG_CACHE_HOME", "/sandbox-home/.cache",
    "--setenv", "PATH", "/opt/node-bin:/usr/bin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    ...(directOptions ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--setenv", "NO_COLOR", "1",
    "--setenv", "MUSE_NO_AUTO_UPDATE", "1",
    "--setenv", "MUSE_SYNC_UPDATE", "0",
    "--setenv", "MUSE_ACP_MUSE_BIN", "/opt/muse/muse",
    ...(museSha256 ? ["--setenv", "MUSE_ACP_MUSE_SHA256", museSha256] : []),
    "--setenv", "MUSE_ACP_SDK_ENTRY", "/opt/muse-sdk/dist/src/index.js",
    "--setenv", "MUSE_ACP_WORKSPACE", TARGET,
    ...(sessionHome ? ["--setenv", "MUSE_ACP_DURABLE_SESSION_HOME", "1"] : []),
    ...(modelId === null ? ["--setenv", "MUSE_ACP_DISCOVERY", "1"] : ["--setenv", "MUSE_ACP_MODEL", modelId]),
    "--setenv", "MUSE_ACP_EFFORT", effort,
    "--setenv", "MUSE_ACP_TARGET_MODE", directOptions ? "current-branch" : writable ? "isolated-worktree" : "read-only",
    "--remount-ro", "/",
    "--chdir", TARGET,
    "--", "/bin/sh", "-c",
    `set -eu; /opt/socat/socat TCP-LISTEN:${RELAY_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/sandbox-home/bridge/muse-broker.sock >/dev/null 2>&1 & exec /opt/node-bin/node /opt/muse-acp/muse-acp-agent.mjs`,
  ];
}

// The advertised context limit of every Muse model the owner's catalog names.
//
// The ACP model list carries the id, the label and the efforts of a model and
// nothing else, so the limit of a Muse model exists only in the CLI's own
// model catalog. That catalog is the same bounded, non-credential file the
// runtime already seeds into the sandbox, and it is read here with the same
// rules: no symlink, a bounded size, and a file that did not change while it
// was read.
//
// The map is keyed by the model's own id, so a limit is only ever published
// for a model the ACP session itself advertised.
export async function museModelContextLimits(ownerHome) {
  const limits = new Map();
  if (typeof ownerHome !== 'string' || !path.isAbsolute(ownerHome)) return limits;
  const cacheSource = path.join(ownerHome, '.local/share/muse/model-catalog');
  let names = [];
  try { names = (await readdir(cacheSource)).filter(name => /^[a-f0-9]+__p[a-f0-9]+\.json$/.test(name)).slice(0, 16); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return limits; }
  for (const name of names) {
    const file = path.join(cacheSource, name);
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (['ENOENT', 'ELOOP'].includes(error.code)) continue; throw error; }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      let data;
      try {
        const bytes = Buffer.alloc(1024 * 1024 + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const after = await handle.stat();
        if (bytesRead > 1024 * 1024 || after.size !== bytesRead || after.mtimeMs !== info.mtimeMs) continue;
        data = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      } catch { continue; }
      if (data?.provider_id !== 'meta' || !Array.isArray(data.rows) || data.rows.length > 512) continue;
      for (const row of data.rows) {
        const id = row?.model_id;
        const limit = row?.context_limit;
        if (typeof id !== 'string' || id.length === 0 || id.length > 256) continue;
        if (!Number.isSafeInteger(limit) || limit <= 0) continue;
        if (!limits.has(id)) limits.set(id, limit);
      }
    } finally { await handle.close(); }
  }
  return limits;
}

export async function projectMuseHome(runRoot, { synthetic, effort, modelId, ownerHome, sessionHome = null }) {
  const home = path.join(runRoot, "home");
  const config = path.join(home, ".config/muse");
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(path.join(home, "bridge"), { mode: 0o700 });
  for (const dir of [".local/state", ".local/share", ".cache"]) await mkdir(path.join(home, dir), { recursive: true, mode: 0o700 });
  if (sessionHome) await mkdir(path.join(home, '.local/share/muse/sessions'), { recursive: true, mode: 0o700 });
  // Seed only the CLI's bounded, non-credential model catalog. The CLI still
  // decides which models and efforts it advertises and may refresh the cache.
  const cacheSource = path.join(ownerHome, '.local/share/muse/model-catalog');
  const cacheTarget = path.join(home, '.local/share/muse/model-catalog');
  const allowedFields = new Set(['model_id', 'display_label', 'provider_id', 'profile_id', 'visibility',
    'release_date', 'display_order', 'is_current', 'is_default', 'roles', 'context_limit', 'output_limit',
    'description', 'cost', 'reasoning_effort_variants', 'supports_video', 'supports_image_generation', 'background_agent_model']);
  let names = [];
  try { names = (await readdir(cacheSource)).filter(name => /^[a-f0-9]+__p[a-f0-9]+\.json$/.test(name)).slice(0, 16); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    const file = path.join(cacheSource, name);
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (['ENOENT', 'ELOOP'].includes(error.code)) continue; throw error; }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      let data;
      try {
        const bytes = Buffer.alloc(1024 * 1024 + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const after = await handle.stat();
        if (bytesRead > 1024 * 1024 || after.size !== bytesRead || after.mtimeMs !== info.mtimeMs) continue;
        data = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      } catch { continue; }
      if (data?.provider_id !== 'meta' || !Array.isArray(data.rows) || data.rows.length > 512) continue;
      const rows = data.rows.filter(row => row && typeof row === 'object' && !Array.isArray(row)).map(row =>
        Object.fromEntries(Object.entries(row).filter(([key]) => allowedFields.has(key))));
      await mkdir(cacheTarget, { recursive: true, mode: 0o700 });
      await writeFile(path.join(cacheTarget, name), JSON.stringify({ schema_version: data.schema_version,
        provider_id: data.provider_id, profile_id: data.profile_id, source: data.source, rows }), { mode: 0o600, flag: 'wx' });
    } finally { await handle.close(); }
  }
  await writeFile(path.join(config, "auth.json"), JSON.stringify({ schema_version: 1,
    providers: { meta: { api_key: synthetic } } }), { mode: 0o600, flag: "wx" });
  await writeFile(path.join(config, "settings.json"), JSON.stringify({ schema_version: 1,
    provider: "meta", ...(modelId === null ? {} : { model: modelId }),
    ...(modelId === null || effort === 'default' ? {} : { reasoning_effort: effort }),
    endpoint_transport: { base_url: `http://127.0.0.1:${RELAY_PORT}/v1` },
    run: { reminder_roster: { agents: [] } } }), { mode: 0o600, flag: "wx" });
  return home;
}

export function createMuseCandidateRuntime({ featureDir, home = os.homedir(), museBin = null,
  sdkDir = null, authFile = null, rootDir = path.join(home, '.local/state/codex-desktop/acp-child-tasks') } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof home !== "string" || !path.isAbsolute(home) ||
      (museBin !== null && (typeof museBin !== "string" || !path.isAbsolute(museBin))) ||
      (sdkDir !== null && (typeof sdkDir !== "string" || !path.isAbsolute(sdkDir))) ||
      (authFile !== null && (typeof authFile !== "string" || !path.isAbsolute(authFile))) ||
      typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) {
    throw new TypeError("Muse candidate runtime requires exact absolute paths");
  }
  const roleId = MUSE_ROLE_ID;
  let checkedAt = 0;
  let checked = null;
  let closing = false;
  const ownedInstances = new Set();
  const retainedInstances = new Set();
  const inFlightStarts = new Set();

  async function drainRetainedInstances() {
    for (const instance of retainedInstances) {
      const result = await instance.cleanup();
      if (result.status !== "CONFIRMED_EMPTY" || result.runRootRemoved !== true ||
          result.credentialRemoved !== true ||
          result.providerEgress?.closed !== true || result.providerEgress?.socketRemoved !== true) {
        throw new Error(`Muse prior owned cleanup is unproven; retained run root: ${result.retainedRunRoot ?? "unknown"}`);
      }
    }
  }

  async function sourceRevision() {
    const hash = createHash("sha256");
    for (const relative of SOURCE_FILES) {
      const file = path.join(featureDir, relative);
      if (await realpath(file) !== file) throw new Error(`Muse staged source is not exact: ${relative}`);
      hash.update(relative + "\0" + await digest(file) + "\0");
    }
    return hash.digest("hex");
  }

  async function prerequisites() {
    const sdkRuntime = await resolveSystemMuseSdkRuntime(home, sdkDir);
    let socat;
    try { socat = await systemExecutable('socat', home); }
    catch { socat = await systemExecutable('socat1', home); }
    const f = files(home, featureDir, { museBin: museBin ?? await resolveActiveMuseBinary(home),
      ...sdkRuntime,
      bwrap: await realpath(await systemExecutable('bwrap', home)),
      socat: await realpath(socat) });
    const [{ piTreeDigest }, { StdioJsonRpcTransport }, brokerModule, credentialModule] = await Promise.all([
      import(pathToFileURL(f.digestModule).href),
      import(pathToFileURL(f.transportModule).href),
      import(pathToFileURL(f.brokerModule).href),
      import(pathToFileURL(f.credentialModule).href),
    ]);
    if (typeof piTreeDigest !== "function" || typeof StdioJsonRpcTransport !== "function" ||
        typeof brokerModule.createMuseProviderBroker !== "function" ||
        typeof credentialModule.loadMuseMetaApiKey !== "function" ||
        typeof credentialModule.MUSE_SYNTHETIC_KEY_PREFIX !== "string") {
      throw new Error("Muse staged ACP support files are incomplete");
    }
    await Promise.all([
      exactFile(f.node, null, true), exactFile(f.bwrap, null, true),
      exactFile(f.socat, null, true), exactFile(f.museBin, null, true),
      exactFile(f.agent, null), exactFile(f.coreModule, null),
    ]);
    const [museSha256, sdkTree, source, nodeSha256, bwrapSha256, socatSha256] = await Promise.all([
      digest(f.museBin), piTreeDigest(f.sdkDir),
      sourceRevision(), digest(f.node), digest(f.bwrap), digest(f.socat),
    ]);
    const observedCliVersion = /(?:^|-)muse-bin-(\d+\.\d+\.\d+)(?:-|$)/u.exec(path.basename(f.museBin))?.[1] ?? 'unknown';
    const sdkPackage = JSON.parse(await readFile(path.join(f.sdkDir, "package.json"), "utf8"));
    if (sdkPackage.name !== "@muse-code/sdk")
      throw new Error('The system Muse SDK package is invalid');
    return { f, StdioJsonRpcTransport, brokerModule, credentialModule, museSha256, sdkTree,
      observedCliVersion, sdkVersion: typeof sdkPackage.version === 'string' ? sdkPackage.version : 'unknown', nodeSha256, bwrapSha256, socatSha256, source };
  }

  function runtimeRevisionFor(preflight) {
    return createHash("sha256").update(JSON.stringify({
      role: roleId,
      cli: preflight.observedCliVersion, muse: preflight.museSha256,
      sdk: preflight.sdkVersion, sdkTree: preflight.sdkTree, node: preflight.nodeSha256, bwrap: preflight.bwrapSha256,
      socat: preflight.socatSha256, source: preflight.source, authority: MUSE_AUTHORITY,
    })).digest("hex");
  }

  async function providerFreeProof() {
    let instance = null;
    try {
      await drainRetainedInstances();
      const preflight = await prerequisites();
      instance = await startInstance(preflight);
      const confinement = await instance.attestContainment();
      const cleanup = await instance.cleanup();
      if (confinement.workspace !== "empty-readonly" || confinement.repositoryMounted !== false ||
          confinement.tools !== "denied" || confinement.directNetwork !== "unavailable" ||
          confinement.providerEgress.connectAuthority !== MUSE_AUTHORITY ||
          confinement.providerEgress.acceptedConnections !== 0 ||
          cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true ||
          cleanup.providerEgress?.acceptedConnections !== 0) {
        throw new Error("Muse provider-free confinement or cleanup changed");
      }
      instance = null;
      return { candidateReady: true, providerId: "meta", roleId,
        adapterVersion: preflight.sdkVersion, cliVersion: preflight.observedCliVersion, museSha256: preflight.museSha256,
        runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
        eligible: true, runtimeRevision: runtimeRevisionFor(preflight),
        provenance: { sourceRevision: preflight.source, museSha256: preflight.museSha256,
          sdkVersion: preflight.sdkVersion, sdkTreeSha256: preflight.sdkTree, nodeSha256: preflight.nodeSha256,
          bwrapSha256: preflight.bwrapSha256, socatSha256: preflight.socatSha256 } };
    } catch (error) {
      let cleanupError = null;
      if (instance) {
        try {
          const cleanup = await instance.cleanup();
          if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
              cleanup.credentialRemoved !== true ||
              cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
            cleanupError = `Muse owned cleanup is unproven; retained run root: ${cleanup.retainedRunRoot ?? "unknown"}`;
          }
        } catch (failure) { cleanupError = `Muse owned cleanup failed: ${failure.message}`; }
      }
      return { candidateReady: false, providerId: "meta", roleId,
        adapterVersion: null, cliVersion: null,
        runtimeIdentityVerified: false, confinementVerified: false, providerEgressVerified: false,
        eligible: false, reason: cleanupError ?? (error instanceof Error ? error.message : "Muse candidate prerequisite failed") };
    }
  }

  async function verifyRuntime({ fresh = false } = {}) {
    if (closing) return { eligible: false, reason: "Muse runtime is shutting down" };
    if (!fresh && checked && Date.now() - checkedAt < 30_000) return checked;
    const proof = await providerFreeProof();
    if (proof?.eligible === true) { checked = proof; checkedAt = Date.now(); }
    else { checked = null; checkedAt = 0; }
    return proof;
  }

  async function startInstance(preflight = null, projectRoot = null, effort = MUSE_DEFAULT_EFFORT, modelId = null,
    providerOptions = {}) {
    if (closing) throw new Error("Muse runtime is shutting down");
    const started = startOwnedInstance(preflight, projectRoot, effort, modelId, providerOptions);
    inFlightStarts.add(started);
    try { return await started; }
    finally { inFlightStarts.delete(started); }
  }

  async function startOwnedInstance(preflight = null, projectRoot = null, effort = MUSE_DEFAULT_EFFORT, modelId = null,
    { allowUpstream = false, catalogOnly = false, requiredRequestEffort = null, writable = false, directOptions = null, diagnostics = null, sessionHome = null, toolNetworkDisabled = false } = {}) {
    const checkedPrerequisites = preflight ?? await prerequisites();
    if (!(validMuseModelId(modelId) || modelId === null && (!allowUpstream || catalogOnly)) || !validMuseEffortId(effort))
      throw new Error("Muse instance tuple is invalid");
    const { f, StdioJsonRpcTransport, brokerModule, credentialModule, museSha256 } = checkedPrerequisites;
    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-muse-acp-"));
    let transport = null;
    let broker = null;
    let cleanupPending = null;
    let completedCleanup = null;
    const instance = {
      get transport() { return transport; },
      async cleanup() {
        if (completedCleanup) return completedCleanup;
        if (cleanupPending) return cleanupPending;
        cleanupPending = (async () => {
          retainedInstances.add(instance);
          broker?.revoke();
          transport?.close();
          let reaped = { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false };
          let reapError = null;
          try { if (transport) reaped = await transport.reap(); }
          catch (error) { reapError = error; reaped = { status: "UNPROVEN", remainingMembers: null, escalated: false }; }
          let credentialRemoved = false;
          let credentialError = null;
          if (reaped.status === "CONFIRMED_EMPTY" && reaped.remainingMembers === 0) {
            try {
              await rm(path.join(runRoot, "home/.config/muse/auth.json"), { force: true });
              credentialRemoved = true;
            } catch (error) { credentialError = error; }
          }
          let providerEgress = { connectAuthority: MUSE_AUTHORITY, closed: true, socketRemoved: true,
            acceptedConnections: 0, rejectedAuthorities: 0, requests: 0 };
          let brokerError = null;
          try { if (broker) { const closed = await broker.close();
            providerEgress = { connectAuthority: MUSE_AUTHORITY, closed: closed.closed, socketRemoved: closed.socketRemoved,
              acceptedConnections: closed.accepted, rejectedAuthorities: closed.refused,
              requests: closed.requests, efforts: closed.efforts, models: closed.models,
              evidence: closed.evidence, upstreamFailures: closed.upstreamFailures }; } }
          catch (error) { brokerError = error; providerEgress = { connectAuthority: MUSE_AUTHORITY, closed: false, socketRemoved: false }; }
          if (reaped.status !== "CONFIRMED_EMPTY" || reaped.remainingMembers !== 0 || !credentialRemoved ||
              providerEgress.closed !== true || providerEgress.socketRemoved !== true) {
            retainedInstances.add(instance);
            return { ...reaped, providerEgress, credentialRemoved, runRootRemoved: false, retainedRunRoot: runRoot,
              cleanupError: reapError?.message ?? credentialError?.message ?? brokerError?.message ?? null };
          }
          try { await rm(runRoot, { recursive: true, force: false }); }
          catch (error) {
            retainedInstances.add(instance);
            return { ...reaped, providerEgress, credentialRemoved, runRootRemoved: false, retainedRunRoot: runRoot,
              cleanupError: error.message };
          }
          completedCleanup = { ...reaped, providerEgress, credentialRemoved, runRootRemoved: true };
          ownedInstances.delete(instance);
          retainedInstances.delete(instance);
          return completedCleanup;
        })();
        try { return await cleanupPending; }
        finally { cleanupPending = null; }
      },
    };
    ownedInstances.add(instance);
    try {
      const synthetic = `${credentialModule.MUSE_SYNTHETIC_KEY_PREFIX}${createHash("sha256").update(runRoot + Date.now()).digest("hex").slice(0, 32)}`;
      const projectedHome = await projectMuseHome(runRoot, { synthetic, effort, modelId, ownerHome: home, sessionHome });
      const credential = await credentialModule.loadMuseMetaApiKey(authFile ?? credentialModule.defaultMuseAuthFile());
      broker = await brokerModule.createMuseProviderBroker({
        socketPath: path.join(projectedHome, "bridge", "muse-broker.sock"), credential,
        modelId, allowUpstream, catalogOnly, requiredRequestEffort,
        suspendUntilAuthorized: allowUpstream && !catalogOnly,
        maxRequests: null,
        lifetimeMs: null,
        allowedEfforts: [requiredRequestEffort ?? effort], allowDefaultEffort: true,
        maxConcurrent: 4, requestTimeoutMs: null });
      const snapshot = broker.snapshot;
      broker = Object.freeze({ close: broker.close, authorizeTurn: broker.authorizeTurn, revoke: broker.revoke, snapshot: () => {
        const s = snapshot();
        return { connectAuthority: MUSE_AUTHORITY, acceptedConnections: s.accepted, rejectedAuthorities: s.refused,
          requests: s.requests, active: s.active, efforts: s.efforts, models: s.models, closed: s.closed,
          evidence: s.evidence, upstreamFailures: s.upstreamFailures };
      } });
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(path.dirname(f.transportModule), 'project-tools-transport.mjs')).href);
      await verifyCurrentCheckoutForLaunch(directOptions);
      const args = sandboxArgs(f, runRoot, projectRoot, { effort, modelId, museSha256,
        writable, directOptions, sessionHome });
      const wire = await createProjectToolsTransport(StdioJsonRpcTransport, { command: f.bwrap,
        args, cwd: featureDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        expectedExecutables: [f.bwrap, f.node], maxFrameBytes: catalogOnly ? 2 * 1024 * 1024 : 1024 * 1024, captureSensitiveStderr: true },
      { enabled: projectRoot !== null, diagnostics, toolNetworkDisabled: toolNetworkDisabled && projectRoot !== null });
      transport = wire;
      await transport.ready({ timeoutMs: 5_000 });
      await attestProjectMount(transport.identity?.pid, projectRoot, { writable, ...(directOptions ? { currentCheckout: directOptions.checkoutWriterProof } : {}) });
      await verifyCurrentCheckoutForLaunch(directOptions);
      return Object.assign(instance, {
        providerSnapshot: () => broker.snapshot(),
        authorizePrompt: () => broker.authorizeTurn(), revokeProvider: () => broker.revoke(),
        async attestContainment() {
          const pid = transport.identity?.pid;
          if (!Number.isInteger(pid) || transport.closed) throw new Error("Muse ACP process is not live");
          await attestProjectMount(pid, projectRoot, { writable, ...(directOptions ? { currentCheckout: directOptions.checkoutWriterProof } : {}) });
          const processEvidence = await attestMuseAgentNamespace(transport, projectRoot, { writable });
          return { workspace: directOptions ? "current-checkout" : writable ? "isolated-writable" : projectRoot ? "project-readonly" : "empty-readonly", repositoryMounted: projectRoot != null,
            tools: writable ? "project-file-write-shell" : projectRoot ? "project-read" : "denied", directNetwork: "unavailable",
            processEvidence,
            rootFilesystemReadOnly: processEvidence.rootFilesystem.readOnly === true,
            ...(writable ? { gitMetadataReadOnly: true, ...(directOptions ? { checkoutPath: projectRoot } : { clonePath: projectRoot }) } : {}),
            providerEgress: broker.snapshot() };
        },
      });
    } catch (error) {
      const cleanup = await instance.cleanup();
      if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
        throw new AggregateError([error], `Muse candidate process cleanup is unproven; retained run root: ${cleanup.retainedRunRoot}`);
      }
      throw error;
    }
  }

  async function probeModelOptions() {
    const { AcpControlCore } = await import(pathToFileURL(files(home, featureDir, { museBin: "/", sdkDir }).coreModule).href);
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw new Error(proof.reason);
    const instance = await startInstance(null, null, MUSE_DEFAULT_EFFORT, null, { allowUpstream: true, catalogOnly: true });
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };
    const core = new AcpControlCore({ transport: instance.transport, clock,
      connectionId: "muse-candidate-probe", coreInstanceId: "muse-candidate-probe",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
      sessionReadExtensions: [MUSE_MODEL_CATALOG_READ],
      requestTimeoutMs: 60_000, promptRequestTimeoutMs: 30_000 });
    let job = null;
    let clean = false;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: TARGET });
      const modelOptions = await collectMuseModelCatalog(core, job);
      // The model's own advertised context limit, joined from the CLI's model
      // catalog. The ACP model list names no limit, so the panel would show
      // no window for a Muse model without this join.
      const contextLimits = await museModelContextLimits(home);
      const modelOptionsWithLimits = modelOptions.map(option => {
        const limit = contextLimits.get(option.id);
        return limit === undefined ? option : { ...option, contextLimit: limit };
      });
      const released = await core.release(job.jobId);
      job = null;
      core.shutdown();
      const cleanup = await instance.cleanup();
      clean = released.released === true && cleanup.status === "CONFIRMED_EMPTY" &&
        cleanup.runRootRemoved === true && cleanup.escalated === false;
      if (!clean) throw new Error("Muse model probe cleanup is unproven");
      if (cleanup.providerEgress.evidence.some(entry => entry.method !== 'GET' || entry.path !== '/v1/muse-code/models')) {
        throw new Error("Muse model catalog probe attempted inference");
      }
      return { providerId: "meta", modelOptions: modelOptionsWithLimits, acpCatalogSnapshotVerified: true, cleanupComplete: true,
        providerEgress: cleanup.providerEgress,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        runtimeRevision: proof.runtimeRevision };
    } finally {
      if (!clean) {
        try { if (job) await core.release(job.jobId); } catch {}
        try { core.shutdown(); } catch {}
        try { await instance.cleanup(); } catch {}
      }
    }
  }

  async function createConfinedInstance({ target, modelId, effortId = MUSE_DEFAULT_EFFORT, requestEffortId = effortId,
    projectRoot = null, targetMode = "read-only", childId = null, priorChildId = null, worktree = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    if (diagnostics !== null && (targetMode !== 'read-only' || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_READ_ONLY_PROJECT_REQUIRED');
    const direct = targetMode === "current-branch", writable = targetMode === "isolated-worktree" || direct;
    const directOptions = direct ? { targetMode, target, projectRoot, checkoutWriterProof, verifyCurrentCheckout, modelId, effortId } : null;
    if (direct && (worktree !== null || !childId)) throw Error('MUSE_CURRENT_CHECKOUT_TARGET_INVALID');
    await verifyCurrentCheckoutForLaunch(directOptions);
    if (targetMode !== "read-only" && !writable)
      throw new Error("Muse does not support the selected target");
    if ((!writable && target !== TARGET) || direct && target !== projectRoot || !validMuseModelId(modelId) || !validMuseEffortId(effortId) ||
        !validMuseEffortId(requestEffortId)) {
      throw new Error("Muse candidate requires the exact read-only target, model and an effort tier");
    }
    // Admission just verified fresh; reuse the short positive-proof window.
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    if (writable) {
      if (!direct && (worktree?.lifecycleState !== "active" || worktree.sourcePath !== projectRoot || target !== worktree.path ||
          !path.isAbsolute(projectRoot ?? ""))) throw Error("Muse writer has no exact host clone receipt");
      if (!direct) await verifyRecordedCheckout({ rootDir: path.join(projectRoot, "tmp"), childId,
        creatorChildId: worktree.creatorChildId ?? childId,
        sourcePath: worktree.sourcePath, sourceBranch: worktree.sourceBranch, baseHead: worktree.baseHead,
        branch: worktree.branch, worktreePath: worktree.path,
        expectedRootIdentity: worktree.rootIdentity ?? null, expectedGitIdentity: worktree.gitIdentity ?? null,
        expectedObjectsIdentity: worktree.objectsIdentity ?? null,
        ...scopedCustodyFields(worktree) });
    }
    await verifyCurrentCheckoutForLaunch(directOptions);
    let sessionHome = null;
    if (childId !== null) {
      const homeId = priorChildId ?? childId;
      if (typeof homeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(homeId))
        throw Error('MUSE_SESSION_HOME_INVALID');
      const homesRoot = path.join(rootDir, 'session-homes');
      sessionHome = await prepareSessionHome(homesRoot, path.join(homesRoot, homeId), [['sessions']], 'MUSE_SESSION_HOME_INVALID');
    }
    const instance = await startInstance(null, writable && !direct ? worktree.path : projectRoot, effortId, modelId,
      { allowUpstream: true, requiredRequestEffort: requestEffortId, writable, directOptions, diagnostics, sessionHome, toolNetworkDisabled });
    try {
      await instance.attestContainment();
      return Object.assign(instance, { selectionCatalog: Object.freeze({
        modelId, effortId, providerId: "meta", runtimeRevision: proof.runtimeRevision,
        observedAt: new Date().toISOString() }) });
    } catch (error) {
      const cleanup = await instance.cleanup();
      if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
        throw new AggregateError([error], `Muse candidate containment cleanup is unproven; retained run root: ${cleanup.retainedRunRoot}`);
      }
      throw error;
    }
  }

  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error('CURRENT_CHECKOUT_MUSE_RUNTIME_UNAVAILABLE');
    const preflight = await prerequisites(), f = preflight.f;
    return { runtimeRevision: proof.runtimeRevision, external: {
      cli: f.museBin, sdk: f.sdkDir, node: f.node, bwrap: f.bwrap, socat: f.socat } };
  }
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (!proof.eligible) return { ok: false, reason: proof.reason, descriptor: null };
    try {
      const preflight = await prerequisites(), f = preflight.f;
      const coreDir = path.join(featureDir, 'acp');
      const { resolveDesktopProjectToolsNode } = await import(pathToFileURL(path.join(coreDir, 'project-tools.mjs')).href);
      const projectToolsNode = resolveDesktopProjectToolsNode(coreDir).path;
      const projectToolsClient = await exactFile(path.join(featureDir, 'host-owner-mcp-client.mjs'));
      const assignmentClient = await exactFile(path.join(featureDir, 'host-assignment-mcp-client.mjs'));
      const searchPath = (process.env.PATH ?? '').split(':').filter(part =>
        path.isAbsolute(part) && path.normalize(part) === part && !part.includes('..'));
      const env = { HOME: home, PATH: [...new Set([path.dirname(f.node), ...searchPath,
        path.join(home, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'])].join(':'),
        LANG: 'C.UTF-8', MUSE_NO_AUTO_UPDATE: '1', MUSE_SYNC_UPDATE: '0',
        MUSE_ACP_TRUSTED_HOST: '1', MUSE_ACP_DURABLE_SESSION_HOME: '1',
        MUSE_ACP_TRUSTED_MCP_NODE: projectToolsNode, MUSE_ACP_TRUSTED_MCP_CLIENT: projectToolsClient,
        MUSE_ACP_ASSIGNMENT_CLIENT: assignmentClient,
        MUSE_ACP_MUSE_BIN: f.museBin, MUSE_ACP_MUSE_SHA256: preflight.museSha256,
        MUSE_ACP_SDK_ENTRY: path.join(f.sdkDir, 'dist/src/index.js') };
      for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
        if (path.isAbsolute(process.env[key] ?? '')) env[key] = process.env[key];
      }
      const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'muse', command: f.node,
        args: [f.agent], cwd: home, cwdMode: 'workspace', env,
        executableSha256: preflight.nodeSha256,
        dependencyClosureDigest: createHash('sha256').update(JSON.stringify({
          muse: preflight.museSha256, sdk: preflight.sdkTree, source: preflight.source,
        })).digest('hex') });
      return minted.ok ? { ok: true, descriptor: minted.descriptor, runtimeRevision: proof.runtimeRevision }
        : { ok: false, reason: minted.reason, descriptor: null };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'Muse host runtime unavailable', descriptor: null };
    }
  }
  async function shutdown() {
    closing = true;
    await Promise.allSettled([...inFlightStarts]);
    const attempted = [...ownedInstances];
    const results = await Promise.allSettled(attempted.map((instance) => instance.cleanup()));
    const confirmedEmpty = ownedInstances.size === 0 && inFlightStarts.size === 0 &&
      results.every((result) => result.status === "fulfilled" &&
        result.value.status === "CONFIRMED_EMPTY" && result.value.runRootRemoved === true &&
        result.value.credentialRemoved === true &&
        result.value.providerEgress?.closed === true && result.value.providerEgress?.socketRemoved === true);
    return { confirmedEmpty, remainingOwnedInstances: ownedInstances.size, remainingStarts: inFlightStarts.size };
  }

  return Object.freeze({ verifyRuntime, probeModelOptions, createConfinedInstance, nativeRuntimeIdentity, trustedHostRuntimeDescriptor, shutdown,
    resolveReadOnlyTarget: async () => TARGET,
    prerequisite: Object.freeze({ adapterVersion: SDK_VERSION, cliVersion: CLI_VERSION,
      providerId: "meta", roleId, maxSessionsPerInstance: MAX_SESSIONS_PER_INSTANCE }) });
}
