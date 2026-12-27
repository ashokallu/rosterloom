// Owner route pause policy.
//
// A deny overlay over the admitted ACP routes. It never grants admission, it
// never rewrites a signed record and it never reaches a provider. It only
// withholds the owner's own paused choices from dispatch, from follow-ups and
// from the picker that presents a route as callable.
//
// Absent policy file: nothing is paused, so an installation that never opts in
// keeps every route it admitted. Present and valid: listed kinds are withheld
// and restricted kinds keep only their listed exact model/effort tuples.
// Present and invalid: every route is withheld, because a pause
// control that cannot be evaluated must never be read as "nothing is paused".
//
// The policy is owner-specific configuration under the user's config home. It
// is not a shipped default and it is not part of the feature payload.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROUTE_PAUSE_POLICY_FILE = 'acp-route-pause.json';
export const ROUTE_PAUSE_POLICY_SCHEMA = 1;

const MAX_POLICY_BYTES = 64 * 1024;
const MAX_PAUSED_KINDS = 64;
const MAX_ALLOWED_TUPLES = 512;
const KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const EMPTY_ROUTE_PAUSE_POLICY = Object.freeze({
  schemaVersion: ROUTE_PAUSE_POLICY_SCHEMA,
  pausedKinds: Object.freeze([]),
  allowedTuples: Object.freeze({}),
});

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

export function routePausePolicyPath(env = process.env, home = os.homedir()) {
  const config = path.isAbsolute(env.XDG_CONFIG_HOME ?? '')
    ? env.XDG_CONFIG_HOME : path.join(home, '.config');
  return path.join(config, 'codex-desktop', ROUTE_PAUSE_POLICY_FILE);
}

// Strictly validates the owner's policy document. Unknown fields, ambiguous
// scopes and duplicate tuples are refused rather than repaired: a partially
// applied pause is worse than a refused one.
export function parseRoutePausePolicy(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, reason: 'route pause policy is empty' };
  }
  let value;
  try { value = JSON.parse(text); }
  catch { return { ok: false, reason: 'route pause policy is not valid JSON' }; }
  if (!plainObject(value)) return { ok: false, reason: 'route pause policy is not an object' };
  const allowed = new Set(['schemaVersion', 'pausedKinds', 'allowedTuples']);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return { ok: false, reason: 'route pause policy has unknown fields' };
  }
  if (value.schemaVersion !== ROUTE_PAUSE_POLICY_SCHEMA) {
    return { ok: false, reason: 'route pause policy schema version is not supported' };
  }

  const pausedKinds = [];
  if (Object.hasOwn(value, 'pausedKinds')) {
    const list = value.pausedKinds;
    if (!Array.isArray(list) || list.length > MAX_PAUSED_KINDS) {
      return { ok: false, reason: 'route pause policy pausedKinds is not a bounded list' };
    }
    for (const kind of list) {
      if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) {
        return { ok: false, reason: 'route pause policy pausedKinds contains an invalid agent kind' };
      }
      if (pausedKinds.includes(kind)) {
        return { ok: false, reason: 'route pause policy pausedKinds contains a duplicate agent kind' };
      }
      pausedKinds.push(kind);
    }
  }

  const allowedTuples = {};
  if (Object.hasOwn(value, 'allowedTuples')) {
    const map = value.allowedTuples;
    if (!plainObject(map)) {
      return { ok: false, reason: 'route pause policy allowedTuples is not an object' };
    }
    let total = 0;
    for (const [kind, list] of Object.entries(map)) {
      if (!KIND_PATTERN.test(kind)) {
        return { ok: false, reason: 'route pause policy allowedTuples has an invalid agent kind' };
      }
      if (!Array.isArray(list) || list.length > MAX_ALLOWED_TUPLES) {
        return { ok: false, reason: 'route pause policy allowedTuples entry is not a bounded list' };
      }
      const tuples = [];
      for (const tuple of list) {
        if (!plainObject(tuple) || !exactKeys(tuple, ['modelId', 'effortId'])) {
          return { ok: false, reason: 'route pause policy allowedTuples entry is malformed' };
        }
        if (!identifier(tuple.modelId) || !identifier(tuple.effortId)) {
          return { ok: false, reason: 'route pause policy allowedTuples entry has an invalid model or effort' };
        }
        if (tuples.some((row) => row.modelId === tuple.modelId && row.effortId === tuple.effortId)) {
          return { ok: false, reason: 'route pause policy allowedTuples contains a duplicate tuple' };
        }
        tuples.push({ modelId: tuple.modelId, effortId: tuple.effortId });
      }
      total += tuples.length;
      if (total > MAX_ALLOWED_TUPLES) {
        return { ok: false, reason: 'route pause policy allowedTuples exceeds its bound' };
      }
      allowedTuples[kind] = tuples;
    }
  }

  if (pausedKinds.some((kind) => Object.hasOwn(allowedTuples, kind))) {
    return { ok: false, reason: 'route pause policy pauses and allows the same agent kind' };
  }
  return { ok: true, policy: { schemaVersion: ROUTE_PAUSE_POLICY_SCHEMA, pausedKinds, allowedTuples } };
}

function readBoundedPolicyFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new Error('route pause policy is not a regular file');
    if (info.size > MAX_POLICY_BYTES) {
      const error = new Error('route pause policy is too large');
      error.code = 'ROUTE_PAUSE_POLICY_TOO_LARGE';
      throw error;
    }
    const bytes = Buffer.allocUnsafe(MAX_POLICY_BYTES + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > MAX_POLICY_BYTES) {
      const error = new Error('route pause policy is too large');
      error.code = 'ROUTE_PAUSE_POLICY_TOO_LARGE';
      throw error;
    }
    return bytes.subarray(0, used).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Stat-keyed read cache for the default disk reader: unchanged files need one
// lstat instead of open/fstat/read/close/parse on every list or policy check,
// while any edit, replacement, removal or symlink fails closed immediately.
const policyFileCache = new Map();
const POLICY_CACHE_MAX = 16;

function policyStatIdentity(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function rememberPolicyCache(file, identity, result) {
  if (policyFileCache.has(file)) policyFileCache.delete(file);
  policyFileCache.set(file, { identity, result });
  while (policyFileCache.size > POLICY_CACHE_MAX) {
    policyFileCache.delete(policyFileCache.keys().next().value);
  }
}

// A missing policy file is a valid empty policy: nothing is paused. An
// unreadable or malformed file is a failure, and the caller holds every route
// rather than assuming the owner's pauses are gone.
export function readRoutePausePolicy({ env = process.env, home = os.homedir(), readFile } = {}) {
  const file = routePausePolicyPath(env, home);
  let statId = null;
  if (!readFile) {
    try {
      const info = fs.lstatSync(file, { bigint: true });
      if (!info.isSymbolicLink() && info.isFile() && info.size <= BigInt(MAX_POLICY_BYTES)) {
        statId = policyStatIdentity(info);
        const cached = policyFileCache.get(file);
        if (cached && cached.identity === statId) return structuredClone(cached.result);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        policyFileCache.delete(file);
        return { ok: true, policy: EMPTY_ROUTE_PAUSE_POLICY, path: file, present: false };
      }
      // Fall through to readBoundedPolicyFile for consistent error handling.
    }
  }
  let text;
  try {
    text = readFile ? readFile(file) : readBoundedPolicyFile(file);
  } catch (error) {
    if (!readFile) policyFileCache.delete(file);
    if (error?.code === 'ENOENT') {
      return { ok: true, policy: EMPTY_ROUTE_PAUSE_POLICY, path: file, present: false };
    }
    if (error?.code === 'ROUTE_PAUSE_POLICY_TOO_LARGE') {
      return { ok: false, policy: null, path: file, present: true, reason: 'route pause policy is too large' };
    }
    return { ok: false, policy: null, path: file, present: true, reason: 'route pause policy could not be read' };
  }
  if (typeof text !== 'string') {
    return { ok: false, policy: null, path: file, present: true, reason: 'route pause policy could not be read' };
  }
  if (Buffer.byteLength(text) > MAX_POLICY_BYTES) {
    return { ok: false, policy: null, path: file, present: true, reason: 'route pause policy is too large' };
  }
  const parsed = parseRoutePausePolicy(text);
  const result = parsed.ok
    ? { ok: true, policy: parsed.policy, path: file, present: true }
    : { ok: false, policy: null, path: file, present: true, reason: parsed.reason };
  if (!readFile && statId !== null) rememberPolicyCache(file, statId, structuredClone(result));
  return result;
}

// The single decision the host asks: is this exact route withheld?
// A policy that is absent, malformed or unreadable withholds everything.
export function routePauseDecision(policy, { kind, modelId, effortId } = {}) {
  if (!plainObject(policy) || policy.schemaVersion !== ROUTE_PAUSE_POLICY_SCHEMA ||
      !Array.isArray(policy.pausedKinds) || !plainObject(policy.allowedTuples)) {
    return { paused: true, reason: 'the owner route pause policy is invalid; every ACP route is held' };
  }
  if (policy.pausedKinds.includes(kind)) {
    return { paused: true, reason: `the owner paused every '${kind}' ACP route` };
  }
  const allowed = policy.allowedTuples[kind];
  if (Object.hasOwn(policy.allowedTuples, kind) && !Array.isArray(allowed)) {
    return { paused: true, reason: 'the owner route pause policy is invalid; every ACP route is held' };
  }
  if (Array.isArray(allowed)) {
    if (allowed.some((row) => row.modelId === modelId && row.effortId === effortId)) {
      return { paused: false, reason: null };
    }
    return { paused: true,
      reason: `the owner limited '${kind}' to ${allowed.length} exact model and effort choice(s); ` +
        `'${modelId}' at '${effortId}' is not one of them` };
  }
  return { paused: false, reason: null };
}

// Projects the offered catalog through the policy so the picker never offers
// a paused model or effort as callable. A model keeps only its unpaused
// efforts and disappears entirely when every effort is withheld.
export function projectPausedModels(modelOptions, kind, policy) {
  const models = Array.isArray(modelOptions) ? modelOptions : [];
  const kept = [];
  const pausedModels = [];
  for (const model of models) {
    const efforts = Array.isArray(model?.effortOptions) ? model.effortOptions : [];
    if (efforts.length === 0) {
      const valid = plainObject(policy) && policy.schemaVersion === ROUTE_PAUSE_POLICY_SCHEMA &&
        Array.isArray(policy.pausedKinds) && plainObject(policy.allowedTuples);
      const restricted = valid && Object.hasOwn(policy.allowedTuples, kind);
      const allowed = restricted ? policy.allowedTuples[kind] : null;
      const keep = valid && !policy.pausedKinds.includes(kind) &&
        (!restricted || Array.isArray(allowed) && allowed.some((row) => row?.modelId === model?.id));
      if (keep) kept.push(model);
      else pausedModels.push({ modelId: model?.id ?? null, effortIds: [] });
      continue;
    }
    const keptEfforts = [];
    const pausedEfforts = [];
    for (const effort of efforts) {
      const decision = routePauseDecision(policy, { kind, modelId: model?.id, effortId: effort?.id });
      (decision.paused ? pausedEfforts : keptEfforts).push(effort);
    }
    if (pausedEfforts.length) {
      pausedModels.push({ modelId: model?.id ?? null, effortIds: pausedEfforts.map((effort) => effort?.id ?? null) });
    }
    if (keptEfforts.length) {
      kept.push(pausedEfforts.length ? { ...model, effortOptions: keptEfforts } : model);
    }
  }
  return { modelOptions: kept, pausedModels };
}
