import { AsyncLocalStorage } from 'node:async_hooks';

const DAY_MS = 24 * 60 * 60_000;

// A freshness hint only. Never manufacture a choice or infer that a model
// should be selectable. Check all offered rows, including refused selections.
const claudeBaseRows = ["default", "opus", "sonnet", "haiku"];
export function claudeLimitedUntil({ modelDiscovery, availableModelCatalog, modelOptions }) {
  if (modelDiscovery?.restricted === true) return null;
  const rows = availableModelCatalog?.length ? availableModelCatalog : modelOptions;
  // The lone Fable row can be the family alias or the explicit 5.1 entry.
  // A catalog containing both is already beyond the observed fallback.
  if (rows?.length !== claudeBaseRows.length + 1 ||
      !claudeBaseRows.every(id => rows.some(row => row?.id === id)) ||
      !rows.some(row => row?.id === "fable" || row?.id === "claude-fable-5-1")) return null;
  return Date.parse(modelDiscovery.observedAt) + 5 * 60_000;
}

const refusals = new WeakSet();
const beforeTransportRefusals = new WeakSet();
const beforePromptWriteRefusals = new WeakSet();
const drainedResumeRefusals = new WeakSet();
const confinedAttemptDrained = new WeakSet();
const codexResumeScopes = new WeakMap();
const tuple = (modelId, effortId) => JSON.stringify([modelId, effortId]);
// Everything a catalog says about one model except its display names.
const modelFacts = ({ label, effortOptions, ...facts }) => JSON.stringify([facts,
  effortOptions.map(({ label: name, ...effort }) => effort)]);

// A sibling route can change the aggregate catalog during clone creation.
// Retain only catalogs actually offered here; never guess an old selection.
export function createCatalogLease({ now = Date.now } = {}) {
  const snapshots = new Map();
  function prune() {
    for (const [key, value] of snapshots) if (value.expiresAt <= now()) snapshots.delete(key);
    while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
  }
  function remember(proof) {
    const observedAt = Date.parse(proof?.modelDiscovery?.observedAt);
    if (!Number.isFinite(observedAt) || observedAt > now() + 5000 || observedAt + DAY_MS <= now() ||
        !/^[a-f0-9]{64}$/.test(proof?.runtimeRevision ?? '') ||
        !/^[a-f0-9]{64}$/.test(proof?.catalogRevision ?? '') ||
        !Array.isArray(proof.modelOptions) || !proof.modelOptions.length || proof.modelOptions.length > 512) return;
    const offered = new Set(), models = new Map();
    for (const model of proof.modelOptions) {
      if (typeof model?.id !== 'string' || model.id.length > 256 || !Array.isArray(model.effortOptions) ||
          !model.effortOptions.length || model.effortOptions.length > 32) return;
      for (const effort of model.effortOptions) {
        if (typeof effort?.id !== 'string' || effort.id.length > 64) return;
        offered.add(tuple(model.id, effort.id));
      }
      // An ambiguous name is no evidence for either row.
      models.set(model.id, models.has(model.id) ? null : modelFacts(model));
    }
    snapshots.set(proof.catalogRevision, { runtimeRevision: proof.runtimeRevision,
      expiresAt: observedAt + DAY_MS, offered, models });
    prune();
  }
  // Whether only other models changed since the selection was made. Both
  // catalogs must have been observed here on the same runtime; without that
  // evidence the answer is no.
  function unchanged(selection, proof) {
    prune();
    const prior = snapshots.get(selection?.catalogRevision), current = snapshots.get(proof?.catalogRevision);
    const facts = prior?.models.get(selection.modelId);
    return typeof facts === 'string' && facts === current?.models.get(selection.modelId) &&
      [prior, current, proof].every(entry => entry.runtimeRevision === selection.runtimeRevision) &&
      [prior, current].every(entry => entry.offered.has(tuple(selection.modelId, selection.effortId)));
  }
  return Object.freeze({ remember, unchanged, permits(selection, proof) {
    prune();
    const prior = snapshots.get(selection?.catalogRevision);
    return prior?.runtimeRevision === selection?.runtimeRevision &&
      selection?.runtimeRevision === proof?.runtimeRevision &&
      prior?.offered.has(tuple(selection?.modelId, selection?.effortId)) === true &&
      proof?.modelOptions?.some(model => model.id === selection.modelId &&
        model.effortOptions?.some(effort => effort.id === selection.effortId)) === true;
  } });
}

// Only an adapter's local check before its instance factory may mint this.
// A provider error or serialized lookalike cannot assert non-delivery.
export function catalogSelectionRefused(message) {
  const error = Object.assign(new Error(message), { code: 'SESSION_PREFLIGHT_REJECTED' });
  refusals.add(error);
  return error;
}
export const isCatalogSelectionRefused = error => refusals.has(error);

// An adapter may brand only a failure observed before starting any transport.
// A serialized error or a provider response cannot manufacture this proof.
export function beforeTransportRefusal(error) {
  if (!(error instanceof Error)) throw new TypeError('a local error is required');
  beforeTransportRefusals.add(error);
  return error;
}
export const isBeforeTransportRefusal = error => beforeTransportRefusals.has(error);

// Counts the transports one resume asked for, so a resume that failed before
// asking for any can say so. Every adapter launch goes through witnessLaunch.
const resumeWitness = new AsyncLocalStorage();
export function witnessLaunch(start) {
  return async (...args) => {
    const witness = resumeWitness.getStore();
    if (witness) witness.launches += 1;
    const launched = await start(...args);
    // The launcher itself proved that this request started nothing.
    if (witness && launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
      witness.launches -= 1;
    return launched;
  };
}
export function witnessResume(open) {
  return async (...args) => {
    // A router's inner adapter reports to the resume that called it.
    if (resumeWitness.getStore()?.open) return open(...args);
    const witness = { launches: 0, open: true };
    try { return await resumeWitness.run(witness, () => open(...args)); }
    catch (error) {
      if (witness.launches === 0 && error instanceof Error) beforeTransportRefusal(error);
      throw error;
    } finally { witness.open = false; }
  };
}

// An adapter may brand only a failure observed strictly before writing a
// session/prompt frame. A serialized error, provider response, or post-write
// error cannot manufacture this proof.
export function beforePromptWriteRefusal(error) {
  if (!(error instanceof Error)) throw new TypeError('a local error is required');
  beforePromptWriteRefusals.add(error);
  return error;
}
export const isBeforePromptWriteRefusal = error => beforePromptWriteRefusals.has(error);

// The adapter calls this after closing the failed resume transport and
// confirming its runtime cleanup. A timeout or a later setup failure is
// not a definitive negative response to the resume RPC.
export function markDrainedResumeRefusal(error) {
  if (error?.code === 'REMOTE_ERROR' && error.failure?.code === 'REMOTE_ERROR' &&
      ['session/resume', 'session/load'].includes(error.failure.method) &&
      Number.isSafeInteger(error.failure.remoteCode)) drainedResumeRefusals.add(error);
}
export const isDrainedResumeRefusal = error => drainedResumeRefusals.has(error);

export function markConfinedAttemptDrained(error) {
  if (error instanceof Error) confinedAttemptDrained.add(error);
}
export const isConfinedAttemptDrained = error => confinedAttemptDrained.has(error);

const CODEX_SESSION_IN_USE = 'This Codex session is in use by another Codex client (the Codex app, the CLI or an IDE extension). Close the session there';
export function isCodexSessionInUse(error) {
  return error?.code === 'REMOTE_ERROR' && error.failure?.code === 'REMOTE_ERROR' &&
    error.failure.method === 'session/resume' && error.failure.remoteCode === -32600 &&
    [CODEX_SESSION_IN_USE, CODEX_SESSION_IN_USE + '.'].some(message =>
      error.message === 'session/resume failed (-32600): ' + message);
}

export function markCodexResumeScope(error, proof) {
  if (isCodexSessionInUse(error)) codexResumeScopes.set(error, proof);
}
export const codexResumeScope = error => codexResumeScopes.get(error);
