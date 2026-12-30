import { prepareSessionHome, sessionHomeIdentity, removeDisposableProbeHome } from "./host-session-home.mjs";
import { createCredentialCleanupObligations } from "./host-credential-cleanup.mjs";
import { validateProjectRoot, attestProjectMount, assignedReadOnlyMountProvider } from "./host-project-context.mjs";
import { openCodeEffortControl, OPENCODE_DEFAULT_EFFORT_OPTION } from './host-opencode-adapter.mjs';
// Independently source-bound current OpenCode OAuth route. The existing three
// Legacy admission revisions do not hash this additive runtime or launcher.

import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
export function openCodeSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const OPENCODE_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function openCodeSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !OPENCODE_CHILD_ID.test(childId)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  const root = openCodeSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  return resolved;
}


// OpenCode sessions live under XDG_DATA_HOME (/data) and XDG_STATE_HOME
// (/state). The durable per-child home holds data/ + state/ across reap;
// config/cache/bridge stay ephemeral per launch.
export async function prepareOpenCodeSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(openCodeSessionHomesRoot(home), openCodeSessionHomePath(home, childId), [["data", "opencode"], ["state"]], "OPENCODE_SESSION_HOME_INVALID");
}

export async function prepareOpenCodeSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(openCodeSessionHomesRoot(home), sessionHome, [["data", "opencode"], ["state"]], "OPENCODE_SESSION_HOME_INVALID");
}



import { requireCurrentOpenCodeOauthModel } from "./host-opencode-oauth-candidate.mjs";
import { observedOpenCodeCliVersion, resolveSystemExecutable, systemFileDigest, TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { readActiveOpenCodeOauthAccess } from "./host-opencode-oauth-credential-store.mjs";

const SOURCE_FILES = Object.freeze([
  "host-catalog-lease.mjs",
  "host-owner-mcp-config.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-isolated-worktree.mjs", "acp/tool-layout.mjs",
  "host-opencode-oauth-candidate.mjs", "host-system-runtime.mjs",
  "host-opencode-oauth-credential-store.mjs",
  "host-opencode-oauth-launcher.mjs",
  "host-opencode-oauth-runtime.mjs", "host-credential-cleanup.mjs", "child-task-journal.mjs", "host-session-home.mjs", "host-project-context.mjs",
  "host-opencode-oauth-adapter.mjs", "host-opencode-adapter.mjs",
  "host-codex-connect-proxy.mjs",
  // The OAuth candidate reaches the shared OpenCode candidate through a
  // literal dynamic import and the OpenCode adapter reaches the core tool
  // layout module the same way; both belong in this runtime source revision.
  "host-opencode-candidate.mjs", "acp/opencode-direct-key-candidates.mjs",
  "acp/opencode-adapter.mjs", "acp/opencode-fileops.py", "acp/opencode-tool-contract.mjs", "acp/opencode-development-shell.sh", "acp/opencode-shell-client.py", "acp/opencode-shell-broker.mjs", "acp/meta-connect-proxy.mjs", "acp/connect-budget.mjs", "acp/opencode-credential-proxy.mjs",
  "acp/stdio-transport.mjs", "acp/core.mjs", "acp/evidence.mjs", "acp/muse-approval-policy.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs", "acp/bubblewrap-argv.mjs",
  'acp/pi-tree-digest.mjs', 'acp/project-tools.mjs', 'acp/browser-broker.mjs', 'acp/browser-cdp.mjs', 'acp/browser-confinement.mjs', 'acp/browser-proof.mjs', 'acp/browser-playwright.mjs', 'acp/browser-page.mjs', 'acp/browser-playwright-child.mjs', 'acp/project-tools-transport.mjs', 'acp/project-tools-client.c', 'acp/project-tools-provision.mjs', 'acp/project-tools-bundle.mjs', 'acp/project-search-worker.mjs', 'acp/project-tools-policy.mjs', 'acp/pi-project-tools.mjs', 'acp/opencode-shell-broker.mjs',
  "acp/protocol-v1.mjs", "acp/schema-v1-validator.mjs",
  "acp/verify-schema-pin.mjs", "acp/schema-pin.json",
  "acp/schema/v1/meta.json", "acp/schema/v1/schema.json",
  "acp/claude-usage-limit-policy.mjs", "browser-playwright.json", "host-assignment-lane.mjs",
  "host-assignment-launch.mjs", "host-assignment-mcp.mjs", "host-assignment-peer.mjs",
  "host-assignment-qwen-permission.mjs", "host-assignment-registration.mjs",
  "host-assignment-task-list-core.mjs", "host-assignment-trusted.mjs", "host-assignment-witness.mjs",
  "host-browser-access.mjs", "host-input-staging.mjs", "host-project-folder-launch.mjs",
  "host-project-folder.mjs", "host-qwen-assignment.mjs", "host-release-contracts.mjs",
  "host-trusted-host-access.mjs",
]);

// Config discovery is prompt-free. Every offered tuple is observed after
// selecting that model; another model's reasoning controls are not evidence.
export { OPENCODE_STEP_5_MODEL_ID, openCodeEffortControl as openCodeOAuthEffortControl } from './host-opencode-adapter.mjs';

export async function collectOAuthModelOptions(core, initialJob, modelIds) {
  let job = initialJob;
  const modelOptions = [];
  const ids = [...new Set(modelIds)];
  if (ids.length > 256) throw new Error("OpenCode OAuth model probe exceeds its bounded catalog");
  for (const id of ids) {
    const model = job.configSelections.find((entry) => entry.id === "model" && entry.type === "select");
    const selected = model?.options?.find((entry) => entry.value === id);
    if (!selected) continue;
    if (typeof selected.name !== "string" || !selected.name.trim() || selected.name.length > 256) {
      throw new Error("OpenCode OAuth model label is malformed");
    }
    // session/new already supplies configuration for its current model. Avoid
    // a redundant selection that supplies no additional model-specific evidence.
    if (model.currentValue !== id) job = await core.setConfigOption(job.jobId, model.id, id);
    if (!job.configSelections.some((entry) => entry.id === model.id && entry.currentValue === id) ||
        !job.configSelections.some((entry) => entry.id === "mode" && entry.currentValue === "readonly-contributor")) {
      throw new Error("OpenCode OAuth model probe changed model or restricted mode unexpectedly");
    }
    const effort = openCodeEffortControl(job, id);
    if (effort && (effort.type !== "select" || !Array.isArray(effort.options) ||
        effort.options.length === 0 || effort.options.length > 32 ||
        !effort.options.every((entry) => typeof entry.value === "string" && entry.value.length > 0 &&
          entry.value.length <= 256 && typeof entry.name === "string" && entry.name.trim() && entry.name.length <= 256))) {
      throw new Error("OpenCode OAuth reasoning options are malformed");
    }
    modelOptions.push({ id, label: selected.name,
      effortOptions: (effort ? effort.options.map((entry) => ({ id: entry.value, label: entry.name })) :
        [OPENCODE_DEFAULT_EFFORT_OPTION]) });
  }
  return { job, modelOptions };
}

const sha256 = systemFileDigest;

function completeCleanup(value) {
  return value?.status === "CONFIRMED_EMPTY" && value.remainingMembers === 0 &&
    value.escalated === false && value.runRootRemoved === true &&
    value.providerEgress?.closed === true &&
    value.providerEgress?.socketRemoved === true &&
    value.providerEgress?.remainingPeers === 0;
}

function completeContainment(value, authority, projectRoot = null) {
  return value?.workspace === (projectRoot ? "project-readonly" : "empty-readonly") &&
    value.repositoryMounted === (projectRoot != null) && value.directNetwork === "unavailable" &&
    value.tools === (projectRoot ? "project-read" : "denied") && value.permissions === (projectRoot ? "project-read" : "denied") &&
    value.bootstrapNetwork === "disabled" &&
    value.networkNamespace?.isolated === true &&
    value.providerEgress?.connectAuthority === authority &&
    value.providerEgress?.acceptedConnections === 0;
}

export function assertPromptFreeProbeEvidence(containment, cleanup, authority, providerId) {
  const accepted = ["xai", "opencode"].includes(providerId) ? cleanup?.providerEgress?.acceptedConnections
    : providerId === "openai" ? cleanup?.providerEgress?.accepted : null;
  if (!completeContainment(containment, authority) || !completeCleanup(cleanup) || accepted !== 0)
    throw new Error("OpenCode catalog probe did not prove its own confinement and zero provider connections");
}

export function createOpenCodeCurrentOauthRuntime({ featureDir, providerId,
  modelId, binaryPath = null, dbPath, loadCliListing, loadWriteTarget = null, home = os.homedir(), env = process.env } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      binaryPath !== null && (typeof binaryPath !== "string" || !path.isAbsolute(binaryPath)) ||
      typeof dbPath !== "string" || !path.isAbsolute(dbPath) ||
      typeof loadCliListing !== "function" ||
      !["xai", "openai", "opencode"].includes(providerId) ||
      typeof modelId !== "string") {
    throw new TypeError("OpenCode current OAuth runtime needs one exact provider, model, binary, store, and listing loader");
  }
  const launcherFile = path.join(featureDir, "host-opencode-oauth-launcher.mjs");
  const pendingCleanup = new Set();
  const probeHomes = new WeakMap();
  const credentialCleanup = createCredentialCleanupObligations({ homesRoot: openCodeSessionHomesRoot(home), profile: 'opencode',
    removeDatabaseCredential: async (sessionHome, id, identity) => {
      const launcher = await import(pathToFileURL(launcherFile).href);
      return launcher.removeOpenCodeOauthCredential(sessionHome, id, identity);
    } });
  let initialCleanupRecovery = null;
  let positiveProof = null;
  let positiveUntil = 0;

  async function sourceRevision() {
    const hash = createHash("sha256");
    for (const relative of SOURCE_FILES) {
      const file = path.join(featureDir, relative);
      if (await realpath(file) !== file) {
        throw new Error(`OpenCode OAuth source path is not canonical: ${relative}`);
      }
      hash.update(relative + "\0" + await sha256(file) + "\0");
    }
    return hash.digest("hex");
  }

  async function preflight(selectedModel = modelId) {
    const listing = await loadCliListing();
    const route = requireCurrentOpenCodeOauthModel(providerId, selectedModel, listing);
    const binary = await realpath(binaryPath ?? await resolveSystemExecutable('opencode', { home, env }));
    const info = await stat(binary);
    if (!info.isFile() || (info.mode & 0o111) === 0) {
      throw new Error("OpenCode current OAuth executable is not an executable regular file");
    }
    const [binarySha256, source, bwrap, socat, credential, launcher] =
      await Promise.all([systemFileDigest(binary), sourceRevision(), resolveSystemExecutable('bwrap', { home, env }),
        resolveSystemExecutable('socat', { home, env }).catch(() => resolveSystemExecutable('socat1', { home, env })),
        readActiveOpenCodeOauthAccess(providerId, dbPath),
        import(pathToFileURL(launcherFile).href)]);
    const [bwrapSha256, socatSha256] = await Promise.all([systemFileDigest(bwrap), systemFileDigest(socat)]);
    if (typeof launcher.startOpenCodeOauthIsolatedCandidate !== "function" ||
        typeof launcher.drainFailedOpenCodeOauthStartups !== "function") {
      throw new Error("OpenCode current OAuth sandbox or staged launcher identity is incomplete");
    }
    const cliVersion = await observedOpenCodeCliVersion(binary) ?? 'unknown';
    return { route, binary, binarySha256, cliVersion, source,
      credential, launcher, bwrap, socat, bwrapSha256, socatSha256 };
  }

  async function cleanupOwned(instance) {
    pendingCleanup.add(instance);
    const cleanup = await instance.cleanup();
    if (!completeCleanup(cleanup)) {
      throw new Error("OpenCode OAuth exact instance cleanup is incomplete");
    }
    const probe = probeHomes.get(instance);
    if (probe) {
      try { await removeDisposableProbeHome(probe.root, probe.home, probe.identity); } catch {}
      probeHomes.delete(instance);
    }
    pendingCleanup.delete(instance);
    return cleanup;
  }

  async function reconcilePending() {
    for (const instance of pendingCleanup) await cleanupOwned(instance);
  }

  async function start(preflightValue, selectedModel = modelId, projectRoot = null, modelIds, metadataOnly = false,
    diagnostics = null, ownerMcp = null, sessionHome = null, toolNetworkDisabled = false) {
    let probe = null;
    if (sessionHome === null) {
      sessionHome = await prepareOpenCodeSessionHome(home, `probe-${randomUUID()}`);
      const root = openCodeSessionHomesRoot(home);
      probe = { root, home: sessionHome, identity: await sessionHomeIdentity(root, sessionHome) };
    }
    if (initialCleanupRecovery === null) initialCleanupRecovery = credentialCleanup.recoverAll()
      .catch(error => { initialCleanupRecovery = null; throw error; });
    await initialCleanupRecovery;
    const instance = await preflightValue.launcher.startOpenCodeOauthIsolatedCandidate({
      binary: preflightValue.binary, projectRoot,
      projectMountProvider: projectRoot == null ? null : assignedReadOnlyMountProvider(projectRoot),
      binarySha256: preflightValue.binarySha256,
      bwrap: preflightValue.bwrap, socat: preflightValue.socat,
      bwrapSha256: preflightValue.bwrapSha256, socatSha256: preflightValue.socatSha256,
      cliVersion: preflightValue.cliVersion,
      providerId, modelId: selectedModel, modelIds, credential: preflightValue.credential,
      metadataOnly, diagnostics, ownerMcp, sessionHome, credentialCleanup, toolNetworkDisabled,
      catalogFile: path.join(path.isAbsolute(env.XDG_CACHE_HOME ?? '') ? env.XDG_CACHE_HOME : path.join(home, '.cache'),
        'opencode', 'models.json'),
    });
    if (probe) probeHomes.set(instance, probe);
    return instance;
  }

  function revisionFor(current) {
    return createHash("sha256").update(JSON.stringify({
      role: "opencode-current-oauth-readonly-contributor",
      providerId, modelId, authority: current.route.authority, binary: current.binarySha256,
      bwrap: current.bwrapSha256, socat: current.socatSha256, source: current.source,
      network: "isolated-netns-unix-connect-proxy",
    })).digest("hex");
  }

  async function freshProof() {
    let instance;
    try {
      await reconcilePending();
      const current = await preflight();
      instance = await start(current, modelId, null, undefined, true);
      const containment = await instance.attestContainment();
      const cleanup = await cleanupOwned(instance);
      instance = null;
      assertPromptFreeProbeEvidence(containment, cleanup, current.route.authority, providerId);
      if (containment.providerEgress.networkDisabled !== true) throw Error('OPENCODE_METADATA_NETWORK_ENABLED');
      return { eligible: true, providerId, modelId,
        adapterVersion: "current-oauth-v1", cliVersion: current.cliVersion,
        executableSha256: current.binarySha256,
        cliDriftWarning: current.cliVersion !== 'unknown' &&
          current.cliVersion !== TESTED_ACP_VERSIONS.opencode.cli,
        runtimeIdentityVerified: true, confinementVerified: true,
        providerEgressVerified: true, runtimeRevision: revisionFor(current) };
    } catch (error) {
      if (instance) {
        try { await cleanupOwned(instance); } catch {}
      }
      return { eligible: false, providerId, modelId,
        adapterVersion: "current-oauth-v1", cliVersion: null,
        executableSha256: null, cliDriftWarning: null,
        runtimeIdentityVerified: false, confinementVerified: false,
        providerEgressVerified: false,
        reason: error instanceof Error ? error.message :
          "OpenCode current OAuth prerequisite verification failed" };
    }
  }

  async function verifyRuntime({ fresh = false } = {}) {
    if (!fresh && positiveProof && Date.now() < positiveUntil) return positiveProof;
    const proof = await freshProof();
    if (proof.eligible) {
      positiveProof = proof;
      positiveUntil = Date.now() + 30_000;
    } else {
      positiveProof = null;
      positiveUntil = 0;
    }
    return proof;
  }

  async function createConfinedInstance({ childId, priorChildId = null, sessionHome: explicitSessionHome = null, target, modelId: selectedModel, effortId,
    projectRoot = null, targetMode = 'read-only', worktree = null, checkoutWriterProof = null,
    verifyCurrentCheckout = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (targetMode === 'current-branch' || targetMode === 'isolated-worktree') {
      if (!['xai', 'opencode'].includes(providerId) || typeof selectedModel !== 'string' || !selectedModel.startsWith(`${providerId}/`) ||
          target !== '/workspace' || !childId) throw Error('OPENCODE_SUBSCRIPTION_WRITE_TARGET_INVALID');
      let targetOptions;
      if (targetMode === 'current-branch') {
        if (projectRoot !== checkoutWriterProof?.checkoutPath || typeof verifyCurrentCheckout !== 'function')
          throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
        targetOptions = { childId, target: projectRoot, projectRoot, targetMode, checkoutWriterProof, verifyCurrentCheckout };
      } else {
        if (typeof loadWriteTarget !== 'function') throw Error('OPENCODE_SUBSCRIPTION_WRITE_TARGET_UNBOUND');
        const expected = await loadWriteTarget(childId);
        if (expected?.childId !== childId || expected.worktreePath !== worktree?.path)
          throw Error('OPENCODE_SUBSCRIPTION_WRITE_TARGET_UNBOUND');
        targetOptions = { ...expected, target: worktree.path, worktree };
      }
      await reconcilePending();
      const current = await preflight(selectedModel);
      const sessionHome = explicitSessionHome != null
        ? await prepareOpenCodeSessionHomeAt(home, explicitSessionHome)
        : await prepareOpenCodeSessionHome(home, priorChildId ?? childId);
      if (initialCleanupRecovery === null) initialCleanupRecovery = credentialCleanup.recoverAll()
        .catch(error => { initialCleanupRecovery = null; throw error; });
      await initialCleanupRecovery;
      const module = await import(pathToFileURL(path.join(featureDir, 'acp/opencode-adapter.mjs')).href);
      const configTarget = targetOptions.projectRoot ?? targetOptions.target;
      let ownerMcp = null;
      if (!toolNetworkDisabled && typeof configTarget === 'string' && path.isAbsolute(configTarget)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(path.join(featureDir,
          'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env, home, childId, route: 'opencode', targetMode,
          target: configTarget, bwrap: current.bwrap,
        });
      }
      try {
        return await module.startOpenCodeSubscriptionHostWriter({ binary: current.binary, credential: current.credential, providerId,
          catalogFile: path.join(path.isAbsolute(env.XDG_CACHE_HOME ?? '') ? env.XDG_CACHE_HOME : path.join(home, '.cache'),
            'opencode', 'models.json'),
          expectedBinarySha256: current.binarySha256,
          expectedVersion: current.cliVersion === 'unknown' ? null : current.cliVersion,
          ...targetOptions, modelId: selectedModel, effortId, diagnostics, ownerMcp, sessionHome, credentialCleanup, toolNetworkDisabled,
          bwrap: current.bwrap, socat: current.socat });
      } catch (error) {
        try { await ownerMcp?.close(); } catch {}
        throw error;
      }
    }
    if (targetMode !== 'read-only' || target !== '/workspace')
      throw Error('OPENCODE_SUBSCRIPTION_TARGET_MODE_INVALID');
    await reconcilePending();
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const current = await preflight(selectedModel);
    await validateProjectRoot(projectRoot);
    const sessionHome = explicitSessionHome != null
      ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
          ? (await prepareOpenCodeSessionHomeAt(home, explicitSessionHome))
          : (() => { throw Error("OPENCODE_SESSION_HOME_INVALID"); })())
      : priorChildId != null
        ? (await prepareOpenCodeSessionHome(home, priorChildId))
        : childId == null ? null : (await prepareOpenCodeSessionHome(home, childId));
    const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(path.join(featureDir,
      'host-owner-mcp-broker.mjs')).href);
    let ownerMcp = null;
    if (!toolNetworkDisabled && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
      ownerMcp = await prepareOwnerMcpFromConfig({
        env: process.env, home, childId, route: 'opencode', targetMode: 'read-only',
        target: projectRoot, bwrap: current.bwrap,
      });
    }
    let instance;
    try {
      instance = await start(current, selectedModel, projectRoot, undefined, false, diagnostics, ownerMcp, sessionHome, toolNetworkDisabled);
    } catch (error) {
      try { await ownerMcp?.close(); } catch {}
      throw error;
    }
    try {
      await attestProjectMount(instance.transport.identity?.pid, projectRoot);
      if (!completeContainment(await instance.attestContainment(), current.route.authority, projectRoot))
        throw new Error('OpenCode current OAuth confinement changed before session creation');
      return instance;
    } catch (error) {
      await cleanupOwned(instance);
      throw error;
    }
  }
  async function probeModelOptions() {
    await reconcilePending();
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const current = await preflight();
    if (revisionFor(current) !== proof.runtimeRevision) {
      positiveUntil = 0;
      throw new Error("OpenCode OAuth runtime changed before model discovery");
    }
    const listing = await loadCliListing();
    const freshModels = listing.models.filter((entry) => entry.id.startsWith(`${providerId}/`));
    const instance = await start(current, modelId, null, freshModels.map((entry) => entry.id), true);
    const { AcpControlCore } = await import(pathToFileURL(path.join(featureDir,
      "acp/core.mjs")).href);
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout };
    const core = new AcpControlCore({ transport: instance.transport, clock,
      connectionId: "opencode-oauth-model-probe",
      coreInstanceId: "opencode-oauth-model-probe",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel",
        "session.update", "session.close"], promptRequestTimeoutMs: 30_000 });
    let job;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: "/workspace" });
      const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(featureDir, 'acp/opencode-adapter.mjs')).href);
      job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: modelId });
      const mode = job.configSelections.find((entry) => entry.id === "mode" &&
        entry.type === "select");
      const model = job.configSelections.find((entry) => entry.id === "model" &&
        entry.type === "select");
      const selected = model?.options?.find((entry) => entry.value === modelId);
      if (!mode?.options?.some((entry) => entry.value === "readonly-contributor") ||
          !selected || typeof selected.name !== "string" ||
          !selected.name.trim() || selected.name.length > 256) {
        throw new Error("OpenCode OAuth ACP did not advertise the selected model and restricted mode");
      }
      if (mode.currentValue !== "readonly-contributor")
        job = await core.setConfigOption(job.jobId, mode.id, "readonly-contributor");
      const discovered = await collectOAuthModelOptions(core, job, freshModels.map((entry) => entry.id));
      job = discovered.job;
      const modelOptions = discovered.modelOptions;
      if (!modelOptions.some((entry) => entry.id === modelId)) {
        throw new Error("OpenCode OAuth baseline model disappeared from the fresh CLI listing");
      }
      const released = await core.release(job.jobId);
      job = null;
      const containment = await instance.attestContainment();
      core.shutdown();
      const cleanup = await cleanupOwned(instance);
      assertPromptFreeProbeEvidence(containment, cleanup, current.route.authority, providerId);
      if (containment.providerEgress.networkDisabled !== true) throw Error('OPENCODE_METADATA_NETWORK_ENABLED');
      // The actual catalog process proved containment above. Recheck the
      // inputs after cleanup without launching another disposable process.
      if (released.released !== true || !completeCleanup(cleanup)) {
        throw new Error("OpenCode OAuth provider-free ACP probe release is unproven");
      }
      if (proof.runtimeRevision !== revisionFor(await preflight())) {
        positiveUntil = 0;
        throw new Error("OpenCode OAuth runtime changed during model discovery");
      }
      return { modelOptions, modelDiscovery: {
        source: listing.source === 'registered-native-route' ? 'acp-session-config+registered-native-route' : 'acp-session-config+current-cli-list',
        observedAt: new Date().toISOString() },
        runtimeRevision: proof.runtimeRevision };
    } finally {
      if (job) try { await core.release(job.jobId); } catch {}
      try { core.shutdown(); } catch {}
      if (pendingCleanup.has(instance) || !instance.transport.closed) {
        try { await cleanupOwned(instance); } catch {}
      }
    }
  }

  async function drainRetainedInstances() {
    for (const instance of [...pendingCleanup]) {
      try { await cleanupOwned(instance); } catch {}
    }
    let starts, writerStarts;
    try {
      const launcher = await import(pathToFileURL(launcherFile).href);
      starts = await launcher.drainFailedOpenCodeOauthStartups();
    } catch (error) {
      starts = { confirmedEmpty: false, pendingStartups: null,
        error: error instanceof Error ? error.message : String(error) };
    }
    // Subscription writers start through the shared OpenCode adapter, whose
    // failed-start registry is separate from the OAuth reader launcher.
    try {
      const adapter = await import(pathToFileURL(path.join(featureDir, 'acp/opencode-adapter.mjs')).href);
      writerStarts = await adapter.drainFailedOpenCodeStartups();
    } catch {
      writerStarts = { confirmedEmpty: false, pendingStartups: null,
        error: 'OPENCODE_WRITER_STARTUP_DRAIN_FAILED' };
    }
    let persisted = 0;
    try { persisted = (await credentialCleanup.recoverAll({ excludeCurrentOwner: true })).pending; } catch { persisted = 1; }
    return { confirmedEmpty: pendingCleanup.size === 0 && persisted === 0 &&
      starts?.confirmedEmpty === true && writerStarts?.confirmedEmpty === true,
      pendingInstances: pendingCleanup.size,
      pendingStartups: starts?.pendingStartups ?? null,
      startupOutcomes: starts?.outcomes ?? null,
      startupDrainError: starts?.error ?? null,
      pendingWriterStartups: writerStarts?.pendingStartups ?? null,
      writerStartupDrainError: writerStarts?.error ?? null };
  }

  return Object.freeze({ providerId, modelId, verifyRuntime,
    createConfinedInstance, probeModelOptions, drainRetainedInstances,
    resolveReadOnlyTarget: async () => "/workspace",
    prerequisite: Object.freeze({ authority: {
      xai: "api.x.ai:443", openai: "chatgpt.com:443", opencode: "opencode.ai:443" }[providerId],
      providerId, modelId }) });
}
