// Host-owned lifecycle observation for one held ACP writer launch.
//
// This records what the host actually launched before the gate opens. Project
// shell/search jobs use separate instances of the same static helper and get
// their release byte only after durable identity. That does not prove complete
// release scope: proxy descendants, a complete effect inventory and checkout
// stability remain separate dimensions.
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants as fsConstants, fstatSync } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { createChildTaskStore, validateWriterJobEvidence } from "./child-task-store-v2.mjs";
import { createScopeGateActor } from "./host-scope-gate-actor.mjs";
import { createProcReader } from "./host-writer-release-producer.mjs";
import { bwrapDestination, bwrapGrammarOrNull } from "./host-bwrap-argv.mjs";

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const PARENT_ID = /^[A-Za-z0-9:._-]{1,256}$/u;
const JOB_ID = /^[A-Za-z0-9:._-]{1,256}$/u;
const JOB_KINDS = new Set(["shell", "web-search"]);
const MAX_MEMBERS = 512;
const MAX_JOBS = 128;
const MAX_REPLAY_PAGES = 8192;
const WRITER_JOB_GATE_FD = 3;
// Writable bind flags: a mount of the checkout through any of these needs tracking.
const WRITABLE_TARGET_MOUNTS = new Set(["--bind", "--bind-try", "--dev-bind", "--dev-bind-try", "--bind-fd", "--bind-data"]);
// The sandbox destination the tracked checkout is mounted at. Every launcher
// that can write the checkout mounts it there.
const WORKSPACE_DESTINATION = "/workspace";

// Whether writable mounts can reach the tracked checkout. A descriptor or data
// source cannot be shown to be anything but the checkout, so it can reach it.
// A host-owned output descriptor is added after this check. A path
// source can reach it when, once symlinks are resolved, it is the checkout, an
// ancestor of it, or inside it. Bubblewrap skips a missing try source, so that
// source reaches nothing.
async function checkoutReachingMounts(mounts, checkout) {
  const reaching = [];
  for (const option of mounts) {
    const source = option.values[0];
    if (option.flag === "--bind-fd" || option.flag === "--bind-data" ||
        typeof source !== "string" || !path.isAbsolute(source) ||
        source.startsWith("/proc/") || source.startsWith("/dev/fd/")) {
      reaching.push(option);
      continue;
    }
    let resolved;
    try {
      resolved = await realpath(source);
    } catch (error) {
      if (error?.code !== "ENOENT" || !option.flag.endsWith("-try")) reaching.push(option);
      continue;
    }
    if (resolved.startsWith("/proc/") || overlapsPath(resolved, checkout)) reaching.push(option);
  }
  return reaching;
}

function overlapsPath(first, second) {
  return first === second || isInsidePath(first, second) || isInsidePath(second, first);
}

function isInsidePath(child, parent) {
  return parent === path.parse(parent).root ? child !== parent : child.startsWith(parent + path.sep);
}
const WRITER_JOB_GATE_MOUNT = "/opt/codex-acp/writer-job-gate";
const WRITER_JOB_GATE_READY = Buffer.from("ACP-SCOPE-GATE/1 READY\n");
const SHARED_WRITER_CONTEXT = Symbol.for("codex-desktop.acp.shared-writer-scope.v1");
if (process[SHARED_WRITER_CONTEXT] === undefined)
  Object.defineProperty(process, SHARED_WRITER_CONTEXT, { value: new AsyncLocalStorage(), writable: false, configurable: false });
const sharedWriterContext = process[SHARED_WRITER_CONTEXT];
if (!(sharedWriterContext instanceof AsyncLocalStorage)) throw Error("ACP_SHARED_WRITER_CONTEXT_INVALID");


const GENERATION_KEYS = Object.freeze([
  "schema", "scopeId", "scopeDigest", "childId", "creatorChildId", "parentTaskId",
  "ownerEpoch", "targetMode",
  "targetPath", "targetRootIdentity", "targetGitIdentity", "targetObjectsIdentity",
  "gateId", "grantGenerationId", "controllerGeneration", "helperSha256",
  "helperPid", "helperStartTicks", "helperNamespacePid", "namespaceDevice",
  "namespaceInode", "namespaceInitPid", "namespaceInitStartTicks", "leaderPid",
  "leaderStartTicks", "leaderSessionId", "leaderProcessGroupId", "bootId", "observedAt",
]);

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function digest(value) {
  return createHash("sha256").update(stable(value)).digest("hex");
}

function exactKeys(value, expected) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 1;
}

function targetIdentity(value) {
  return typeof value === "string" && /^[0-9]+:[0-9]+$/u.test(value) ? value : null;
}

export function writerScopeSandboxArgs(args, helperPath) {
  if (!Array.isArray(args) || typeof helperPath !== "string" || !path.isAbsolute(helperPath) ||
      path.normalize(helperPath) !== helperPath)
    throw new TypeError("ACP_WRITER_SCOPE_ARGS_INVALID");
  const separator = bwrapGrammarOrNull(args)?.separator ?? -1;
  if (separator < 0 || separator === args.length - 1)
    throw Error("ACP_WRITER_SCOPE_COMMAND_CHANGED");
  return [...args.slice(0, separator), "--ro-bind", helperPath,
    "/opt/acp-writer-scope-gate", "--", "/opt/acp-writer-scope-gate",
    ...args.slice(separator + 1)];
}

// The host owns this send-scoped capability. Both project-tools transports
// consume it, so adapters using either transport get the same writer and job
// tracking without each adapter manufacturing release evidence.
export async function withSharedWriterScope({ featureDir, rootDir, childId, parentTaskId,
  target, worktree, authority }, operation) {
  if (typeof operation !== "function" || typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof rootDir !== "string" || !path.isAbsolute(rootDir) || !ID.test(childId ?? "") ||
      !PARENT_ID.test(parentTaskId ?? "") || !worktree || worktree.path !== target ||
      authority?.schema !== 1 || !ID.test(authority.generationId ?? "") ||
      typeof authority.isCurrent !== "function") throw Error("ACP_SHARED_WRITER_SCOPE_INVALID");
  let active = true, claimed = false, claiming = false, controller = null, resources = null, resourcesPromise = null, retired = false;
  let cleanupConfirmed = false;
  async function jobTracking(workspace) {
    if (!active || workspace !== target || !authority.isCurrent())
      throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    if (resourcesPromise === null) resourcesPromise = (async () => {
      const helperPath = path.join(featureDir, "host-scope-gate");
      const helperSha256 = createHash("sha256").update(await readScopeGateBytes(helperPath)).digest("hex");
      const registry = createWriterJobRegistry({ rootDir, childId, parentTaskId });
      let gate;
      try { gate = await createWriterJobGateFacility({ helperPath, expectedSha256: helperSha256 }); }
      catch (error) { registry.close(); throw error; }
      resources = { helperPath, helperSha256, registry, gate };
      return resources;
    })();
    return resourcesPromise;
  }
  const closeGate = async () => {
    if (retired || resources === null) return;
    resources.registry.close();
    await resources.gate.close();
    retired = true;
  };
  const capability = Object.freeze({
    async prepareJobTracking(workspace) {
      const { registry, gate } = await jobTracking(workspace);
      return Object.freeze({ writerJobRegistry: registry, writerJobGate: gate });
    },
    async prepare(options, existingRegistry, existingGate) {
    if (!active || !options || !Array.isArray(options.args)) return null;
    // Tracking covers every writable mount of this checkout, at any destination.
    // The option grammar decides which tokens are options, never the command.
    const grammar = bwrapGrammarOrNull(options.args);
    if (grammar === null) throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    const end = grammar.separator;
    const optionFlags = new Set(grammar.options.map(option => option.flag));
    // Every writable mount of the checkout counts, and so does every writable
    // mount at the workspace. A second writable mount at the workspace from
    // another source shadows the authorized checkout, and a writable source
    // that is not the checkout itself (a file descriptor, an alias path or an
    // ancestor directory) cannot be shown to be the checkout at all. Either
    // way the scope would be claimed over a sandbox whose workspace is not the
    // tracked checkout.
    const writableMounts = grammar.options.filter(option => WRITABLE_TARGET_MOUNTS.has(option.flag));
    // Bubblewrap resolves a destination from the sandbox root, so "//workspace",
    // "/workspace/" and "/workspace/." are the same mount point as
    // "/workspace". A second writable mount at the workspace from another
    // source shadows the authorized checkout, so the destination is compared
    // the way bubblewrap compares it and a destination that cannot be resolved
    // is refused.
    const destinationOf = option => {
      try { return bwrapDestination(option.values[1]); } catch { return null; }
    };
    if (writableMounts.some(option => destinationOf(option) === null))
      throw Error('ACP_SHARED_WRITER_SCOPE_UNAVAILABLE');
    const targetMounts = writableMounts.filter(option => option.values[0] === target);
    const workspaceMounts = writableMounts.filter(option => destinationOf(option) === WORKSPACE_DESTINATION);
    // A writable mount that may reach the checkout is refused even without a
    // workspace mount: returning null here would leave that write untracked.
    if (writableMounts.length > 0) {
      const checkout = await realpath(target).catch(() => null);
      const others = writableMounts.filter(option => !workspaceMounts.includes(option));
      if (checkout === null || (await checkoutReachingMounts(others, checkout)).length > 0)
        throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    }
    if (targetMounts.length === 0 && workspaceMounts.length === 0) return null;
    if (targetMounts.length !== 1 || workspaceMounts.length !== 1 ||
        workspaceMounts[0].values[0] !== target)
      throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    // The selected system Bubblewrap can live outside /usr/bin. Never let a
    // writable target silently bypass tracking because of its install path.
    // The runtime must supply the exact canonical executable it verified.
    const command = options.command;
    const executable = typeof command === 'string' && path.isAbsolute(command) &&
      Array.isArray(options.expectedExecutables) && options.expectedExecutables.includes(command)
      ? await lstat(command).catch(() => null) : null;
    if (!executable?.isFile() || executable.isSymbolicLink() || !(executable.mode & 0o111) ||
        await realpath(command).catch(() => null) !== command)
      throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    if (claimed || claiming || end < 0 || !optionFlags.has("--unshare-pid") ||
        !optionFlags.has("--die-with-parent") || existingRegistry || existingGate || !authority.isCurrent())
      throw Error("ACP_SHARED_WRITER_SCOPE_UNAVAILABLE");
    // Do not claim the transport until preparation has actually succeeded.
    // Otherwise a rejected argument leaves the pre-created gate open even
    // though no transport was handed to the caller.
    claiming = true;
    let tracking, args;
    try {
      tracking = await jobTracking(target);
      args = writerScopeSandboxArgs(options.args, tracking.helperPath);
    } finally { claiming = false; }
    claimed = true;
    const { helperPath, helperSha256, registry, gate } = tracking;
    const helperMount = args.indexOf("--ro-bind", end);
    const seal = bwrapGrammarOrNull(args)?.options.find(option => option.flag === "--remount-ro")?.index ?? -1;
    if (seal >= 0 && helperMount > seal) args.splice(seal, 0, ...args.splice(helperMount, 3));
    let readyPromise = null;
    return Object.freeze({
      options: { ...options, args, captureBubblewrapInfo: true, observeScopeGate: true },
      registry, gate,
      abort: closeGate,
      wrap(transport) {
        const ready = transport.ready.bind(transport), reap = transport.reap.bind(transport);
        let wrapped;
        const overrides = {
          async ready(...args) {
            if (readyPromise === null) readyPromise = (async () => {
              await ready(...args);
              const acquired = await beginHeldWriterScope({ transport, rootDir, childId, parentTaskId,
                creatorChildId: worktree.creatorChildId ?? childId, ownerEpoch: worktree.ownerEpoch ?? 1,
                targetMode: "isolated-worktree", targetPath: target, worktree,
                grantGenerationId: authority.generationId, controllerGeneration: authority.generationId,
                isCurrent: authority.isCurrent, helperPath, helperSha256, jobRegistry: registry });
              controller = acquired;
              const released = await acquired.release();
              if (released?.ok !== true || released?.writeCompleted !== true ||
                  released?.intentRecorded !== true || released?.authoritative !== false)
                throw Error("ACP_SHARED_WRITER_SCOPE_RELEASE_UNCONFIRMED");
            })();
            await readyPromise;
            return wrapped;
          },
          async reap(...args) {
            try { await controller?.retire(); } catch { /* The scope observer retains the hold. */ }
            const result = await reap(...args);
            if (result?.status === "CONFIRMED_EMPTY" && controller !== null) {
              const lifecycle = await controller.observe();
              const jobs = registry.snapshot();
              const drained = lifecycle.closed === true && lifecycle.membershipComplete === true && jobs.quiescent === true;
              cleanupConfirmed = drained && jobs.jobs.every(job =>
                job.state === "settled" ? job.sandbox?.namespaceClosed === true :
                  job.state === "failed" && job.identity === null);
              if (drained) await closeGate();
            }
            return result;
          },
        };
        wrapped = new Proxy(transport, {
          get(targetObject, property) {
            if (Object.hasOwn(overrides, property)) return overrides[property];
            const value = Reflect.get(targetObject, property, targetObject);
            return typeof value === "function" ? value.bind(targetObject) : value;
          },
          set(targetObject, property, value) {
            if (Object.hasOwn(overrides, property)) { overrides[property] = value; return true; }
            return Reflect.set(targetObject, property, value, targetObject);
          },
        });
        return wrapped;
      },
    });
  } });
  try {
    const value = await sharedWriterContext.run(capability, operation);
    if (claimed && controller === null) throw Error("ACP_SHARED_WRITER_SCOPE_NOT_READY");
    return { value, controller };
  } catch (error) {
    if ((claimed || resources !== null) && !cleanupConfirmed) {
      const held = new Error("ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED", { cause: error });
      held.code = "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED";
      throw held;
    }
    throw error;
  } finally {
    active = false;
    if (!claimed) await closeGate();
  }
}

export function writerScopeGenerationDigest(generation) {
  if (generation === null || typeof generation !== "object" || Array.isArray(generation))
    throw new TypeError("invalid writer scope generation");
  const { scopeId: _scopeId, scopeDigest: _scopeDigest, ...bound } = generation;
  return digest(bound);
}





function durableReceipt(value) {
  return value?.durable === true && Number.isSafeInteger(value.seq) && value.seq > 0 &&
    typeof value.hash === "string" && HASH.test(value.hash);
}

function writerJobRecord({ generation, registration, phase, identity = null, sandbox = null,
  sandboxNamespaceClosed = null,
  exitCode = null, terminationSignal = null, reason = null, now }) {
  return {
    schema: 1,
    scopeId: generation.scopeId,
    scopeDigest: generation.scopeDigest,
    writerJobId: registration.writerJobId,
    phase,
    jobKind: registration.jobKind,
    jobId: registration.jobId,
    callerSessionId: registration.callerSessionId,
    callerCallId: registration.callerCallId,
    commandDigest: registration.commandDigest,
    timeoutMs: registration.timeoutMs,
    pid: identity?.pid ?? null,
    startTicks: identity?.startTicks ?? null,
    processGroupId: identity?.processGroupId ?? null,
    processSessionId: identity?.processSessionId ?? null,
    bootId: identity?.bootId ?? null,
    sandboxKind: sandbox?.kind ?? null,
    sandboxInitPid: sandbox?.initPid ?? null,
    sandboxInitStartTicks: sandbox?.initStartTicks ?? null,
    sandboxPidNamespace: sandbox?.pidNamespace ?? null,
    sandboxMountNamespace: sandbox?.mountNamespace ?? null,
    sandboxNetworkNamespace: sandbox?.networkNamespace ?? null,
    sandboxNamespaceClosed,
    exitCode,
    terminationSignal,
    reason,
    observedAt: now(),
  };
}

const SANDBOX_DRAIN_MS = 2_000;

export function createWriterJobRegistry({ rootDir, childId, parentTaskId,
  proc = createProcReader(), now = () => new Date().toISOString() } = {}) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir) || path.normalize(rootDir) !== rootDir ||
      typeof childId !== "string" || !ID.test(childId) ||
      typeof parentTaskId !== "string" || !PARENT_ID.test(parentTaskId))
    throw new TypeError("ACP_WRITER_JOB_REGISTRY_INVALID");
  const store = createChildTaskStore({ rootDir });
  const jobs = new Map();
  let generation = null, closed = false, lastFailure = null;
  let replayState = "pending", replayHead = null, restartObserved = false;
  let replayPendingJobs = new Set();
  function requireGeneration() {
    if (closed) throw Error("ACP_WRITER_JOB_REGISTRY_CLOSED");
    if (generation === null) throw Error("ACP_WRITER_JOB_GENERATION_UNAVAILABLE");
    return generation;
  }
  async function append(record) {
    try {
      const receipt = await store.appendEvidence({ childId, kind: "writer-job", ...record });
      if (!durableReceipt(receipt)) throw Error("ACP_WRITER_JOB_DURABILITY_UNCONFIRMED");
      return receipt;
    } catch (error) {
      lastFailure = { operation: record.phase, reason: String(error?.message ?? "unknown").slice(0, 256) };
      throw error;
    }
  }
  async function replay() {
    const bound = requireGeneration();
    if (replayState === "complete") return this.snapshot();
    if (replayState === "running") throw Error("ACP_WRITER_JOB_REPLAY_IN_PROGRESS");
    replayState = "running";
    try {
      let beforeSeq, head = null, pages = 0;
      const events = [];
      while (pages < MAX_REPLAY_PAGES) {
        const page = await store.readHistory({ childId, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
        pages += 1;
        head ??= page.head;
        const pageEvents = [];
        for (const frame of page.entries) {
          if (frame?.body?.kind !== "writer-job") continue;
          const { kind: _kind, evidenceId: _evidenceId, projectionDigest: _projectionDigest,
            retainedSessionCleanup: _retainedSessionCleanup, ...body } = frame.body;
          if (body.scopeId !== bound.scopeId || body.scopeDigest !== bound.scopeDigest) continue;
          validateWriterJobEvidence(body);
          pageEvents.push(body);
        }
        events.unshift(...pageEvents);
        if (events.length > MAX_JOBS * 4) throw Error("ACP_WRITER_JOB_REPLAY_BOUND");
        if (page.nextBeforeSeq === null) break;
        beforeSeq = page.nextBeforeSeq;
      }
      if (!head || beforeSeq !== undefined && beforeSeq !== null && pages >= MAX_REPLAY_PAGES)
        throw Error("ACP_WRITER_JOB_REPLAY_BOUND");
      const currentHead = (await store.read({ childId }))?.child?.historyHead;
      if (!currentHead || currentHead.seq !== head.seq || currentHead.hash !== head.hash)
        throw Error("ACP_WRITER_JOB_REPLAY_CHANGED");
      const replayed = new Map();
      for (const event of events) {
        const prior = replayed.get(event.writerJobId);
        if (event.phase === "intent") {
          if (prior) throw Error("ACP_WRITER_JOB_REPLAY_ORDER");
          replayed.set(event.writerJobId, {
            writerJobId: event.writerJobId, jobKind: event.jobKind, jobId: event.jobId,
            callerSessionId: event.callerSessionId, callerCallId: event.callerCallId,
            commandDigest: event.commandDigest, timeoutMs: event.timeoutMs,
            state: "starting", identity: null, exitCode: null,
            terminationSignal: null, reason: null, sandbox: null,
          });
          continue;
        }
        if (!prior) throw Error(`ACP_WRITER_JOB_REPLAY_ORDER:${event.phase}:${event.writerJobId}`);
        if (event.phase === "started") {
          if (prior.state !== "starting") throw Error("ACP_WRITER_JOB_REPLAY_ORDER");
          prior.identity = { pid: event.pid, startTicks: event.startTicks,
            processGroupId: event.processGroupId, processSessionId: event.processSessionId,
            bootId: event.bootId };
          prior.sandbox = event.sandboxKind === null ? null : {
            kind: event.sandboxKind,
            initPid: event.sandboxInitPid,
            initStartTicks: event.sandboxInitStartTicks,
            pidNamespace: event.sandboxPidNamespace,
            mountNamespace: event.sandboxMountNamespace,
            networkNamespace: event.sandboxNetworkNamespace,
            namespaceClosed: event.sandboxNamespaceClosed,
          };
          prior.state = "running";
        } else if (event.phase === "settled") {
          if (prior.state !== "running")
            throw Error("ACP_WRITER_JOB_REPLAY_ORDER");
          prior.state = "settled"; prior.exitCode = event.exitCode;
          prior.terminationSignal = event.terminationSignal;
          if (prior.sandbox !== null) prior.sandbox.namespaceClosed = event.sandboxNamespaceClosed;
        } else if (event.phase === "failed") {
          if (["settled", "failed"].includes(prior.state))
            throw Error("ACP_WRITER_JOB_REPLAY_ORDER");
          prior.state = "failed"; prior.reason = event.reason;
        }
      }
      const bootId = await proc.bootId();
      const rows = await proc.list();
      const byPid = new Map(rows.map(row => [row.pid, row]));
      for (const job of replayed.values()) {
        if (job.state === "starting") {
          job.state = "unknown"; job.reason = "restart-without-start-observation";
          continue;
        }
        if (job.state !== "running") continue;
        const row = byPid.get(job.identity.pid);
        if (!row || row.startTicks !== job.identity.startTicks ||
            row.pgrp !== job.identity.processGroupId ||
            row.session !== job.identity.processSessionId ||
            bootId !== job.identity.bootId) {
          job.state = "unknown"; job.reason = "restart-identity-lost";
        } else {
          job.reason = "restart-process-still-observed";
        }
      }
      jobs.clear();
      for (const [id, job] of replayed) jobs.set(id, job);
      replayPendingJobs = new Set([...replayed.values()]
        .filter(job => !["settled", "failed"].includes(job.state)).map(job => job.writerJobId));
      replayHead = Object.freeze({ seq: head.seq, hash: head.hash });
      restartObserved = events.length > 0;
      replayState = "complete";
      lastFailure = null;
      return this.snapshot();
    } catch (error) {
      replayState = "failed";
      lastFailure = { operation: "replay", reason: String(error?.message ?? "unknown").slice(0, 256) };
      throw error;
    }
  }
  return Object.freeze({
    bind(value) {
      if (closed || generation !== null) throw Error("ACP_WRITER_JOB_REGISTRY_BOUND");
      if (writerScopeGenerationProblem(value) ||
          value.childId !== childId || value.parentTaskId !== parentTaskId)
        throw Error("ACP_WRITER_JOB_GENERATION_INVALID");
      generation = value;
      replayState = "pending";
      replayHead = null;
      restartObserved = false;
      replayPendingJobs = new Set();
      return true;
    },
    async intent({ jobKind, jobId, callerSessionId, callerCallId, commandDigest, timeoutMs }) {
      try {
      const bound = requireGeneration();
      if (replayState !== "complete") throw Error("ACP_WRITER_JOB_REPLAY_REQUIRED");
      if (!JOB_KINDS.has(jobKind)) throw Error("ACP_WRITER_JOB_INTENT_INVALID:kind");
      if (typeof jobId !== "string" || !JOB_ID.test(jobId))
        throw Error("ACP_WRITER_JOB_INTENT_INVALID:job-id");
      if (typeof callerSessionId !== "string" || !JOB_ID.test(callerSessionId))
        throw Error("ACP_WRITER_JOB_INTENT_INVALID:session-id");
      if (typeof callerCallId !== "string" || !JOB_ID.test(callerCallId))
        throw Error("ACP_WRITER_JOB_INTENT_INVALID:call-id");
      if (!HASH.test(commandDigest ?? ""))
        throw Error("ACP_WRITER_JOB_INTENT_INVALID:command-digest");
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000)
        throw Error("ACP_WRITER_JOB_INTENT_INVALID:timeout");
      if ([...replayPendingJobs].some(id => {
        const job = jobs.get(id);
        return job && !["settled", "failed"].includes(job.state);
      })) throw Error("ACP_WRITER_JOB_RESTART_UNRECONCILED");
      if (jobs.size >= MAX_JOBS) throw Error("ACP_WRITER_JOB_INTENT_INVALID:capacity");
      const writerJobId = `wj_${digest({
        scopeDigest: bound.scopeDigest, jobKind, jobId, callerSessionId, callerCallId,
      }).slice(0, 32)}`;
      const existing = jobs.get(writerJobId);
      if (existing) {
        if (existing.state === "starting" && existing.commandDigest === commandDigest &&
            existing.timeoutMs === timeoutMs) return Object.freeze({ ...existing });
        throw Error("ACP_WRITER_JOB_IDENTITY_COLLISION");
      }
      const registration = Object.freeze({ writerJobId, jobKind, jobId,
        callerSessionId, callerCallId, commandDigest, timeoutMs });
      await append(writerJobRecord({ generation: bound, registration, phase: "intent", now }));
      jobs.set(writerJobId, { ...registration, state: "starting", identity: null,
        exitCode: null, terminationSignal: null, reason: null, sandbox: null });
      return registration;
      } catch (error) {
        lastFailure = { operation: "intent", reason: String(error?.message ?? "unknown").slice(0, 256) };
        throw error;
      }
    },
    async started(registration, child, sandbox = null) {
      const bound = requireGeneration();
      const current = jobs.get(registration?.writerJobId);
      if (!current || current.state !== "starting")
        throw Error("ACP_WRITER_JOB_START_STATE_INVALID");
      if (!Number.isSafeInteger(child?.pid) || child.pid < 2) {
        current.state = "unknown";
        lastFailure = { operation: "started", reason: "ACP_WRITER_JOB_IDENTITY_UNAVAILABLE" };
        throw Error("ACP_WRITER_JOB_IDENTITY_UNAVAILABLE");
      }
      if (sandbox !== null &&
          (sandbox?.childPid === undefined || sandbox?.mountNamespace === undefined ||
            sandbox?.networkNamespace === undefined || sandbox?.pidNamespace === undefined))
        throw Error("ACP_WRITER_JOB_SANDBOX_INVALID");
      let bootId, rows;
      try {
        [bootId, rows] = await Promise.all([proc.bootId(), proc.list()]);
      } catch (error) {
        current.state = "unknown";
        lastFailure = { operation: "started", reason: "ACP_WRITER_JOB_IDENTITY_UNAVAILABLE" };
        throw Error("ACP_WRITER_JOB_IDENTITY_UNAVAILABLE", { cause: error });
      }
      const row = rows.find(candidate => candidate.pid === child.pid);
      if (!row || !positiveInteger(row.startTicks) || !positiveInteger(row.pgrp) ||
          !positiveInteger(row.session)) {
        current.state = "unknown";
        lastFailure = { operation: "started", reason: "ACP_WRITER_JOB_IDENTITY_UNAVAILABLE" };
        throw Error("ACP_WRITER_JOB_IDENTITY_UNAVAILABLE");
      }
      const identity = Object.freeze({ pid: row.pid, startTicks: row.startTicks,
        processGroupId: row.pgrp, processSessionId: row.session, bootId });
      let sandboxIdentity = null;
      if (sandbox !== null) {
        const init = rows.find(candidate => candidate.pid === sandbox.childPid);
        if (!init || !positiveInteger(init.startTicks)) {
          current.state = "unknown";
          lastFailure = { operation: "started", reason: "ACP_WRITER_JOB_SANDBOX_IDENTITY_UNAVAILABLE" };
          throw Error("ACP_WRITER_JOB_SANDBOX_IDENTITY_UNAVAILABLE");
        }
        sandboxIdentity = Object.freeze({
          kind: "bubblewrap-pid-namespace",
          initPid: init.pid,
          initStartTicks: init.startTicks,
          pidNamespace: sandbox.pidNamespace,
          mountNamespace: sandbox.mountNamespace,
          networkNamespace: sandbox.networkNamespace,
          namespaceClosed: false,
        });
      }
      await append(writerJobRecord({ generation: bound, registration: current,
        phase: "started", identity, sandbox: sandboxIdentity,
        sandboxNamespaceClosed: sandboxIdentity === null ? null : false, now }));
      jobs.set(registration.writerJobId, { ...current, state: "running", identity, sandbox: sandboxIdentity });
      return identity;
    },
    async settled(registration, { exitCode = null, terminationSignal = null } = {}) {
      const bound = requireGeneration();
      const current = jobs.get(registration?.writerJobId);
      if (!current || current.state !== "running" || current.identity === null)
        throw Error("ACP_WRITER_JOB_SETTLE_STATE_INVALID");
      if ((exitCode !== null && (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255)) ||
          (terminationSignal !== null && (typeof terminationSignal !== "string" ||
            !/^SIG[A-Z0-9]{1,12}$/u.test(terminationSignal))) ||
          (exitCode === null && terminationSignal === null))
        throw Error("ACP_WRITER_JOB_SETTLE_INVALID");
      let sandbox = current.sandbox;
      if (sandbox !== null) {
        // bubblewrap reports its command's exit before the kernel has torn down the
        // namespace init, so allow that init a bounded time to disappear.
        const drainDeadline = performance.now() + SANDBOX_DRAIN_MS;
        // Another transition can take this job while the wait below sleeps. Its
        // record, and the registry's last failure, then belong to that one.
        const assertStillRunning = () => {
          if (jobs.get(registration.writerJobId) !== current || current.state !== "running")
            throw Error("ACP_WRITER_JOB_SETTLE_STATE_INVALID");
        };
        let init;
        for (;;) {
          let rows;
          try { rows = await proc.list(); }
          catch (error) {
            assertStillRunning();
            current.state = "unknown";
            lastFailure = { operation: "settled", reason: "ACP_WRITER_JOB_SANDBOX_UNVERIFIED" };
            throw Error("ACP_WRITER_JOB_SANDBOX_UNVERIFIED", { cause: error });
          }
          assertStillRunning();
          init = rows.find(row => row.pid === sandbox.initPid);
          if (init?.startTicks !== sandbox.initStartTicks || performance.now() >= drainDeadline) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        if (init?.startTicks === sandbox.initStartTicks) {
          current.state = "unknown";
          lastFailure = { operation: "settled", reason: "ACP_WRITER_JOB_SANDBOX_UNDRAINED" };
          throw Error("ACP_WRITER_JOB_SANDBOX_UNDRAINED");
        }
        sandbox = Object.freeze({ ...sandbox, namespaceClosed: true });
      }
      try {
        await append(writerJobRecord({ generation: bound, registration: current,
          phase: "settled", identity: current.identity, sandbox,
          sandboxNamespaceClosed: sandbox === null ? null : true,
          exitCode, terminationSignal, now }));
      } catch (error) {
        jobs.set(registration.writerJobId, { ...current, state: "unknown", reason: "settlement-unconfirmed" });
        throw error;
      }
      jobs.set(registration.writerJobId, { ...current, state: "settled",
        exitCode, terminationSignal, settledAt: now(), sandbox });
      return true;
    },
    async failed(registration, reason = "job-start-failed") {
      const bound = requireGeneration();
      const current = jobs.get(registration?.writerJobId);
      if (!current || ["settled", "failed"].includes(current.state))
        throw Error("ACP_WRITER_JOB_FAILURE_STATE_INVALID");
      if (typeof reason !== "string" || !/^[a-z][a-z0-9-]{1,63}$/u.test(reason))
        throw Error("ACP_WRITER_JOB_FAILURE_INVALID");
      await append(writerJobRecord({ generation: bound, registration: current,
        phase: "failed", identity: current.identity, reason, now }));
      jobs.set(registration.writerJobId, { ...current, state: "failed", reason });
      return true;
    },
    snapshot() {
      const rows = [...jobs.values()].map(job => structuredClone(job))
        .sort((left, right) => left.writerJobId.localeCompare(right.writerJobId));
      return Object.freeze({ schema: 1, generationBound: generation !== null, closed,
        jobs: rows, quiescent: rows.every(job => ["settled", "failed"].includes(job.state)),
        completeScope: false, authoritative: false, replayState, replayHead,
        restartObserved, lastFailure });
    },
    replay,
    releaseObservation() {
      const snapshot = this.snapshot();
      if (!snapshot.generationBound) return { ok: false, reason: "job-generation-unavailable", snapshot };
      if (snapshot.replayState !== "complete")
        return { ok: false, reason: "job-replay-incomplete", snapshot };
      if (snapshot.jobs.some(job => ["starting", "running"].includes(job.state)))
        return { ok: false, reason: "job-undrained", snapshot };
      if (snapshot.jobs.some(job => job.state === "unknown"))
        return { ok: false, reason: "job-observation-incomplete", snapshot };
      return { ok: false, reason: "job-effect-inventory-incomplete", snapshot };
    },
    close() { closed = true; },
  });
}

// These failures are recorded before a spawn is attempted. Other failures,
// including a spawn or identity error, do not prove that no process ran.
export function writerJobWasNeverSpawned(job) {
  return job?.state === "failed" && job.identity === null && job.sandbox === null &&
    ["pre-spawn-refused", "broker-closed-before-spawn", "lease-retired-before-spawn"].includes(job.reason);
}

export async function restoreWriterJobRegistry({ rootDir, childId, parentTaskId, generation,
  proc = createProcReader(), now = () => new Date().toISOString() } = {}) {
  const registry = createWriterJobRegistry({ rootDir, childId, parentTaskId, proc, now });
  registry.bind(generation);
  await registry.replay();
  return registry;
}

export async function readScopeGateBytes(file) {
  if (!path.isAbsolute(file ?? "") || path.normalize(file) !== file)
    throw Error("ACP_SCOPE_GATE_INPUT_UNSAFE");
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const parent = path.dirname(file), parentBefore = await lstat(parent, { bigint: true });
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : null;
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > 4n * 1024n * 1024n ||
        (before.mode & 0o7777n) !== 0o555n || (uid !== null && before.uid !== 0n && before.uid !== uid) ||
        !parentBefore.isDirectory() || await realpath(file) !== file)
      throw Error("ACP_SCOPE_GATE_INPUT_UNSAFE");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true }), named = await lstat(file, { bigint: true });
    const parentAfter = await lstat(parent, { bigint: true });
    const fields = ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"];
    if (BigInt(offset) !== before.size || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field]) ||
        !parentAfter.isDirectory() ||
        ["dev", "ino", "mode", "uid", "gid"].some(field => parentBefore[field] !== parentAfter[field]) ||
        await realpath(file) !== file)
      throw Error("ACP_SCOPE_GATE_INPUT_CHANGED");
    return bytes.subarray(0, offset);
  } finally {
    await handle?.close();
  }
}

export async function createWriterJobGateFacility({ helperPath, expectedSha256,
  readyTimeoutMs = 5_000 } = {}) {
  if (typeof helperPath !== "string" || !path.isAbsolute(helperPath) ||
      path.normalize(helperPath) !== helperPath || !HASH.test(expectedSha256 ?? ""))
    throw new TypeError("ACP_WRITER_JOB_GATE_INVALID");
  if (!Number.isSafeInteger(readyTimeoutMs) || readyTimeoutMs < 1 || readyTimeoutMs > 30_000)
    throw new TypeError("ACP_WRITER_JOB_GATE_TIMEOUT_INVALID");
  let handle;
  try {
    if (await realpath(helperPath) !== helperPath) throw Error("ACP_WRITER_JOB_GATE_INVALID");
    handle = await open(helperPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const parent = path.dirname(helperPath), parentBefore = await lstat(parent, { bigint: true });
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : null;
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n ||
        before.size > 4n * 1024n * 1024n || (before.mode & 0o7777n) !== 0o555n ||
        (uid !== null && before.uid !== 0n && before.uid !== uid) ||
        !parentBefore.isDirectory())
      throw Error("ACP_WRITER_JOB_GATE_INVALID");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true }), named = await lstat(helperPath, { bigint: true });
    const parentAfter = await lstat(parent, { bigint: true });
    const fields = ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"];
    if (BigInt(offset) !== before.size || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field]) ||
        !parentAfter.isDirectory() ||
        ["dev", "ino", "mode", "uid", "gid"].some(field => parentBefore[field] !== parentAfter[field]) ||
        await realpath(helperPath) !== helperPath)
      throw Error("ACP_WRITER_JOB_GATE_CHANGED");
    const sha256 = createHash("sha256").update(bytes.subarray(0, offset)).digest("hex");
    if (sha256 !== expectedSha256) throw Error("ACP_WRITER_JOB_GATE_CHANGED");
    const fd = handle.fd, identity = Object.freeze({ dev: before.dev, ino: before.ino,
      mode: before.mode, size: before.size, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs });
    let closed = false;
    const assertOpen = () => {
      if (closed) throw Error("ACP_WRITER_JOB_GATE_CLOSED");
      const current = fstatSync(fd, { bigint: true });
      const fields = ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"];
      if (!current.isFile() || fields.some(field => current[field] !== identity[field]))
        throw Error("ACP_WRITER_JOB_GATE_CHANGED");
    };
    return Object.freeze({
      fd,
      sandboxArgs(args) {
        assertOpen();
        if (!Array.isArray(args)) throw TypeError("ACP_WRITER_JOB_GATE_ARGS_INVALID");
        const separator = bwrapGrammarOrNull(args)?.separator ?? -1;
        if (separator < 0) throw Error("ACP_WRITER_JOB_GATE_ARGS_INVALID");
        return [...args.slice(0, separator),
          "--ro-bind-fd", String(WRITER_JOB_GATE_FD), WRITER_JOB_GATE_MOUNT,
          ...args.slice(separator, separator + 1),
          WRITER_JOB_GATE_MOUNT, ...args.slice(separator + 1)];
      },
      stdio(base) {
        assertOpen();
        if (!Array.isArray(base) || base.length !== 3 || base[0] !== "pipe")
          throw TypeError("ACP_WRITER_JOB_GATE_STDIO_INVALID");
        return [...base, fd];
      },
      attach(child, { timeoutMs = readyTimeoutMs } = {}) {
        assertOpen();
        if (!child?.stdout?.on || !child?.stdin?.write ||
            !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
          throw TypeError("ACP_WRITER_JOB_GATE_CHILD_INVALID");
        let state = "waiting", frame = Buffer.alloc(0), outputSink = () => {};
        let timer, resolveReady, rejectReady;
        const ready = new Promise((resolve, reject) => {
          resolveReady = resolve; rejectReady = reject;
        });
        const fail = error => {
          if (!["waiting", "ready"].includes(state)) return;
          state = "failed";
          clearTimeout(timer);
          rejectReady(error);
        };
        child.stdout.on("data", chunk => {
          if (state === "waiting") {
            const remaining = WRITER_JOB_GATE_READY.length - frame.length;
            if (chunk.length > remaining) return fail(Error("ACP_WRITER_JOB_GATE_UNEXPECTED_OUTPUT"));
            const candidate = Buffer.concat([frame, chunk]);
            if (!WRITER_JOB_GATE_READY.subarray(0, candidate.length).equals(candidate))
              return fail(Error("ACP_WRITER_JOB_GATE_INVALID_FRAME"));
            frame = candidate;
            if (frame.length === WRITER_JOB_GATE_READY.length) {
              state = "ready";
              clearTimeout(timer);
              resolveReady(Object.freeze({ readyFrameObserved: true }));
            }
            return;
          }
          if (state === "ready")
            return fail(Error("ACP_WRITER_JOB_GATE_UNEXPECTED_OUTPUT"));
          if (state === "writing" || state === "released") outputSink(chunk);
        });
        child.once("error", error => fail(error));
        child.once("close", () => fail(Error("ACP_WRITER_JOB_GATE_CLOSED")));
        timer = setTimeout(() => fail(Error("ACP_WRITER_JOB_GATE_TIMEOUT")), timeoutMs);
        return Object.freeze({
          ready,
          setOutputSink(sink) {
            if (typeof sink !== "function") throw new TypeError("ACP_WRITER_JOB_GATE_SINK_INVALID");
            outputSink = sink;
          },
          release() {
            assertOpen();
            if (state !== "ready") return Promise.reject(Error("ACP_WRITER_JOB_GATE_NOT_READY"));
            state = "writing";
            return new Promise((resolve, reject) => {
              if (child.stdin.destroyed || !child.stdin.writable)
                return reject(Error("ACP_WRITER_JOB_GATE_WRITE_UNAVAILABLE"));
              try {
                child.stdin.write(Buffer.from([0x01]), error => {
                  if (error) {
                    state = "failed";
                    reject(error);
                  } else {
                    state = "released";
                    resolve(Object.freeze({ writeCompleted: true, noExecutionProven: false }));
                  }
                });
              } catch (error) {
                state = "failed";
                reject(error);
              }
            });
          },
        });
      },
      async close() {
        if (closed) return;
        closed = true;
        await handle.close();
      },
    });
  } catch (error) {
    await handle?.close().catch(() => {});
    throw error;
  }
}

export function writerScopeGenerationProblem(generation) {
  if (!exactKeys(generation, GENERATION_KEYS) || generation.schema !== 1) return "malformed";
  if (![generation.childId, generation.creatorChildId, generation.gateId,
    generation.grantGenerationId, generation.controllerGeneration].every(value =>
    typeof value === "string" && ID.test(value)) ||
      typeof generation.parentTaskId !== "string" || !PARENT_ID.test(generation.parentTaskId)) return "identity";
  if (!Number.isSafeInteger(generation.ownerEpoch) || generation.ownerEpoch < 1) return "owner-epoch";
  if (!/^scope_[a-f0-9]{32}$/u.test(generation.scopeId ?? "") ||
      !HASH.test(generation.scopeDigest ?? "") || !HASH.test(generation.helperSha256 ?? "")) return "digest";
  const observedDigest = writerScopeGenerationDigest(generation);
  if (generation.scopeId !== `scope_${observedDigest.slice(0, 32)}` ||
      generation.scopeDigest !== observedDigest) return "digest";
  if (!["isolated-worktree", "current-branch"].includes(generation.targetMode) ||
      typeof generation.targetPath !== "string" || !path.isAbsolute(generation.targetPath) ||
      path.normalize(generation.targetPath) !== generation.targetPath ||
      [generation.targetRootIdentity, generation.targetGitIdentity, generation.targetObjectsIdentity]
        .some(value => value !== null && targetIdentity(value) === null)) return "target";
  if (!positiveInteger(generation.helperPid) || !positiveInteger(generation.helperStartTicks) ||
      !positiveInteger(generation.helperNamespacePid) ||
      !positiveInteger(generation.namespaceInitPid) ||
      !positiveInteger(generation.namespaceInitStartTicks) ||
      !positiveInteger(generation.leaderPid) || !positiveInteger(generation.leaderStartTicks) ||
      !positiveInteger(generation.leaderSessionId) ||
      !positiveInteger(generation.leaderProcessGroupId)) return "process";
  if (![generation.namespaceDevice, generation.namespaceInode]
    .every(value => typeof value === "string" && /^[0-9]+$/u.test(value))) return "namespace";
  if (!/^[a-f0-9-]{8,64}$/u.test(generation.bootId ?? "") ||
      typeof generation.observedAt !== "string" ||
      !Number.isFinite(Date.parse(generation.observedAt))) return "observed-at";
  return null;
}

async function observeNamespaceLifecycle({ generation, proc, knownMembers, readNamespace, now }) {
  const bootId = await proc.bootId();
  if (bootId !== generation.bootId)
    return { schema: 1, scopeId: generation.scopeId, scopeDigest: generation.scopeDigest,
      observedAt: now(), bootId, reason: "boot-changed", members: [], memberIdentities: [],
      namespaceInitPresent: null, namespaceInitPid: generation.namespaceInitPid,
      namespaceInitStartTicks: generation.namespaceInitStartTicks,
      namespaceDevice: generation.namespaceDevice, namespaceInode: generation.namespaceInode,
      confinement: "pid-namespace", scopeContinuityProven: false,
      closed: false, completeScope: false, authoritative: false };
  const rows = await proc.list();
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const init = byPid.get(generation.namespaceInitPid);
  if (!init || init.startTicks !== generation.namespaceInitStartTicks) {
    const remaining = [];
    for (const member of knownMembers.values()) {
      const current = byPid.get(member.pid);
      if (current?.startTicks === member.startTicks) remaining.push({ ...member });
    }
    return { schema: 1, scopeId: generation.scopeId, scopeDigest: generation.scopeDigest,
      observedAt: now(), bootId, members: remaining,
      memberIdentities: remaining.map(member => `${member.pid}:${member.startTicks}`),
      namespaceInitPresent: false, namespaceInitPid: generation.namespaceInitPid,
      namespaceInitStartTicks: generation.namespaceInitStartTicks,
      namespaceDevice: generation.namespaceDevice, namespaceInode: generation.namespaceInode,
      confinement: "pid-namespace", membershipComplete: remaining.length === 0,
      scopeContinuityProven: remaining.length === 0,
      closed: remaining.length === 0,
      completeScope: false, authoritative: false };
  }
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const queue = [init], selected = [], seen = new Set();
  const namespaceName = `pid:[${generation.namespaceInode}]`;
  let membershipComplete = true;
  while (queue.length) {
    const row = queue.shift();
    if (seen.has(row.pid) || selected.length >= MAX_MEMBERS) {
      membershipComplete = false;
      break;
    }
    seen.add(row.pid);
    try {
      if (await readNamespace(row.pid) !== namespaceName) membershipComplete = false;
    } catch {
      membershipComplete = false;
    }
    selected.push(row);
    queue.push(...(children.get(row.pid) ?? []));
  }
  const members = selected.map(row => ({ pid: row.pid, startTicks: row.startTicks,
    sessionId: row.session, processGroupId: row.pgrp }))
    .sort((left, right) => left.pid - right.pid);
  for (const member of members) knownMembers.set(member.pid, member);
  const helperPresent = members.some(member =>
    member.pid === generation.helperPid && member.startTicks === generation.helperStartTicks);
  return { schema: 1, scopeId: generation.scopeId, scopeDigest: generation.scopeDigest,
    observedAt: now(), bootId, members, memberIdentities: members.map(member => `${member.pid}:${member.startTicks}`),
    namespaceInitPresent: true, namespaceInitPid: generation.namespaceInitPid,
    namespaceInitStartTicks: generation.namespaceInitStartTicks,
    namespaceDevice: generation.namespaceDevice, namespaceInode: generation.namespaceInode,
    confinement: "pid-namespace", helperPresent, membershipComplete,
    scopeContinuityProven: membershipComplete,
    closed: false, completeScope: false, authoritative: false };
}

export async function beginHeldWriterScope({
  transport, rootDir, childId, parentTaskId, targetMode, targetPath, worktree = null,
  creatorChildId = null, ownerEpoch = null, grantGenerationId,
  controllerGeneration = grantGenerationId, isCurrent, jobRegistry = null,
  helperPath = null, helperSha256 = null, proc = createProcReader(),
  readNamespace = pid => readlink(`/proc/${pid}/ns/pid`), now = () => new Date().toISOString(),
  timeoutMs = 5_000,
} = {}) {
  if (!transport || typeof transport.ready !== "function" ||
      typeof transport.observeHeldScopeGate !== "function" ||
      typeof transport.attachScopeGateActor !== "function" ||
      typeof transport.prepareScopeGate !== "function" ||
      typeof transport.releaseScopeGate !== "function" ||
      typeof transport.retireScopeGate !== "function" ||
      typeof isCurrent !== "function" ||
      (jobRegistry !== null && (typeof jobRegistry?.bind !== "function" ||
        typeof jobRegistry?.replay !== "function" ||
        typeof jobRegistry?.snapshot !== "function" ||
        typeof jobRegistry?.releaseObservation !== "function")))
    throw new TypeError("ACP_WRITER_SCOPE_TRANSPORT_UNAVAILABLE");
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir) || path.normalize(rootDir) !== rootDir ||
      typeof childId !== "string" || !ID.test(childId) ||
      (creatorChildId !== null && (typeof creatorChildId !== "string" || !ID.test(creatorChildId))) ||
      (ownerEpoch !== null && (!Number.isSafeInteger(ownerEpoch) || ownerEpoch < 1)) ||
      typeof parentTaskId !== "string" || !PARENT_ID.test(parentTaskId) ||
      !["isolated-worktree", "current-branch"].includes(targetMode) ||
      typeof targetPath !== "string" || !path.isAbsolute(targetPath) ||
      path.normalize(targetPath) !== targetPath ||
      typeof grantGenerationId !== "string" || !ID.test(grantGenerationId) ||
      typeof controllerGeneration !== "string" || !ID.test(controllerGeneration) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new TypeError("ACP_WRITER_SCOPE_BINDING_INVALID");
  if (helperPath === null) throw Error("ACP_WRITER_SCOPE_GATE_REQUIRED");
  const gateBytes = await readScopeGateBytes(helperPath);
  const observedHelperSha256 = createHash("sha256").update(gateBytes).digest("hex");
  if (helperSha256 !== null && helperSha256 !== observedHelperSha256)
    throw Error("ACP_WRITER_SCOPE_GATE_CHANGED");
  await transport.ready({ timeoutMs });
  const [observation, rows, bootId] = await Promise.all([
    transport.observeHeldScopeGate({ helperPath, helperSha256: observedHelperSha256, timeoutMs }),
    proc.list(), proc.bootId(),
  ]);
  if (observation?.bootId !== bootId || observation?.authoritative !== false ||
      observation?.completeScope !== false ||
      observation?.helper?.sha256 !== observedHelperSha256) throw Error("ACP_WRITER_SCOPE_OBSERVATION_INVALID");
  const identity = transport.identity;
  const leader = rows.find(row => row.pid === identity?.pid);
  const leaderStartTicks = Number(identity?.startTicks);
  const leaderProcessGroupId = identity?.processGroupId;
  if (!leader || !positiveInteger(leader.pid) || leader.startTicks !== leaderStartTicks ||
      leader.pgrp !== leaderProcessGroupId || !positiveInteger(leader.session) ||
      observation.namespaceInit.pid <= 1 || observation.namespaceInit.namespacePid !== 1 ||
      observation.helper.pid <= 1 || observation.helper.namespacePid <= 1)
    throw Error("ACP_WRITER_SCOPE_IDENTITY_INVALID");
  const base = {
    schema: 1,
    childId,
    creatorChildId: creatorChildId ?? childId,
    parentTaskId,
    ownerEpoch: ownerEpoch ?? 1,
    targetMode,
    targetPath,
    targetRootIdentity: targetIdentity(worktree?.rootIdentity),
    targetGitIdentity: targetIdentity(worktree?.gitIdentity),
    targetObjectsIdentity: targetIdentity(worktree?.objectsIdentity),
    gateId: `wg_${randomUUID().replaceAll("-", "")}`,
    grantGenerationId,
    controllerGeneration,
    helperSha256: observedHelperSha256,
    helperPid: observation.helper.pid,
    helperStartTicks: observation.helper.startTicks,
    helperNamespacePid: observation.helper.namespacePid,
    namespaceDevice: observation.namespace.device,
    namespaceInode: observation.namespace.inode,
    namespaceInitPid: observation.namespaceInit.pid,
    namespaceInitStartTicks: observation.namespaceInit.startTicks,
    leaderPid: leader.pid,
    leaderStartTicks: leader.startTicks,
    leaderSessionId: leader.session,
    leaderProcessGroupId: leader.pgrp,
    bootId,
    observedAt: now(),
  };
  const scopeDigest = writerScopeGenerationDigest(base);
  const generation = Object.freeze({ ...base, scopeId: `scope_${scopeDigest.slice(0, 32)}`, scopeDigest });
  const problem = writerScopeGenerationProblem(generation);
  if (problem) throw Error(`ACP_WRITER_SCOPE_GENERATION_INVALID:${problem}`);
  if (jobRegistry !== null) {
    jobRegistry.bind(generation);
    await jobRegistry.replay();
  }
  let releaseResult = null, retireResult = null;
  const knownMembers = new Map([
    [generation.namespaceInitPid, { pid: generation.namespaceInitPid,
      startTicks: generation.namespaceInitStartTicks, sessionId: leader.session,
      processGroupId: leader.pgrp }],
    [generation.helperPid, { pid: generation.helperPid,
      startTicks: generation.helperStartTicks, sessionId: leader.session,
      processGroupId: leader.pgrp }],
  ]);
  try {
    transport.attachScopeGateActor(controls => createScopeGateActor({
      rootDir, childId, gateId: generation.gateId,
      grantGenerationId: generation.grantGenerationId, scopeDigest: generation.scopeDigest,
      isCurrent, writeRelease: controls.writeRelease, closeGate: controls.closeGate,
    }));
    await transport.prepareScopeGate();
  } catch (error) {
    try { await transport.retireScopeGate(); } catch {}
    throw Error("ACP_WRITER_SCOPE_PREPARE_FAILED", { cause: error });
  }
  const observe = async () => {
    const lifecycle = await observeNamespaceLifecycle({
      generation, proc, knownMembers, readNamespace, now,
    });
    return { ...lifecycle, jobs: jobRegistry?.snapshot() ?? null,
      jobRegistryPresent: jobRegistry !== null };
  };
  return Object.freeze({
    snapshot: () => generation,
    release: async () => {
      if (releaseResult !== null) return releaseResult;
      releaseResult = await transport.releaseScopeGate();
      return releaseResult;
    },
    retire: async () => {
      if (retireResult !== null) return retireResult;
      retireResult = await transport.retireScopeGate();
      return retireResult;
    },
    observe,
    releaseObservation: async () => {
      const lifecycle = await observe();
      const jobDecision = jobRegistry?.releaseObservation() ?? {
        ok: false, reason: "job-registry-missing", snapshot: null,
      };
      const blockers = [
        ...(!lifecycle.closed ? ["writer-scope-not-closed"] : []),
        ...(lifecycle.membershipComplete === false ? ["writer-membership-incomplete"] : []),
        jobDecision.reason,
        "effect-inventory-incomplete",
        "release-authority-unqualified",
      ];
      return { ok: false, blockers, lifecycle, jobDecision };
    },
  });
}
