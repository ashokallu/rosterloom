// Offline M3 durable rollout and recovery store for Phase 8 (S01-S06).
// Runs real evaluateRollout and evaluateRecovery inside a serialized, locked,
// symlink-safe, write-ahead-logged transaction against an explicit private root.
//
// Physical lock-off: enforcementEnabled is always false on every persisted
// record, returned summary, transaction result, and CLI response. No request,
// file, environment variable, or CLI flag can enable enforcement. A separate
// explicit future release decision is required even after live qualification.
//
// This module never imports test fixtures or host-council-rollout.mjs.

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STAGES,
  evaluateRollout,
  incidentLedgerDigest,
  recordDigest,
} from './rollout.mjs';
import {
  evaluateRecovery,
  incidentDigestOf,
  incidentLedgerDigestOf,
} from './recovery.mjs';

export const ROLLOUT_SCHEMA = 'CouncilRollout.v1';
export const ROLLOUT_STATUSES = Object.freeze(['held', 'prepared', 'contained', 'rolled_back']);
export const ROLLOUT_REL_DIR = path.join('council-production', 'rollout');
export const STATE_FILENAME = 'state.json';
export const LOCK_FILENAME = 'store.lock';
export const JOURNAL_DIRNAME = 'journal';
export const PENDING_DIRNAME = 'pending';
export const QUARANTINE_DIRNAME = 'quarantine';
export const INTENT_FILENAME = 'intent.json';

const SUMMARY_KEYS = Object.freeze([
  'schema',
  'generation',
  'stage',
  'status',
  'candidateDigest',
  'minimumEvaluatorVersion',
  'enforcementEnabled',
]);
const ALLOWED_STATE_TOP_KEYS = new Set([...SUMMARY_KEYS, 'details']);
const ZERO_DIGEST = '0'.repeat(64);
export const MAX_STATE_BYTES = 1024 * 1024; // Shared 1 MiB cap for state.json (host/store contract).
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const MAX_STATE_JSON_DEPTH = 16;
const MAX_RECOVERY_DECISIONS = 32;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MIN_MS = 5;
const LOCK_POLL_MAX_MS = 40;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const WRITE_EXCL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
const DIR_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const INCIDENT_TRIGGERS = new Set(['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07']);
const BOUNDARIES = new Set(Array.from({ length: 13 }, (_, i) => `B${String(i + 1).padStart(2, '0')}`));
const INCIDENT_KEYS = Object.freeze([
  'schema',
  'incidentId',
  'trigger',
  'boundaries',
  'instructionVersion',
  'scopeDigest',
  'candidateDigest',
  'suspendedEnvelopeDigest',
  'suspendedManifestDigest',
  'suspendedAuthorizationDigest',
  'confirmedAt',
]);
const FORBIDDEN_ENFORCEMENT_KEYS = new Set([
  'enforce',
  'enableEnforcement',
  'activate',
  'autoActivate',
  'forceEnforcement',
  'skipQualification',
  'bypassLock',
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isPosInt = (v) => Number.isSafeInteger(v) && v >= 1;
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isStage = (v) => typeof v === 'string' && STAGES.includes(v);
const isStatus = (v) => typeof v === 'string' && ROLLOUT_STATUSES.includes(v);
const isToken = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const isIsoTime = (v) => typeof v === 'string'
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(v)
  && Number.isFinite(Date.parse(v));

const hasGeteuid = typeof process.geteuid === 'function';
const currentUid = () => (hasGeteuid ? process.geteuid() : null);

export class RolloutStoreError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RolloutStoreError';
    this.code = code;
    this.details = details;
  }
}

function storePaths(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.length === 0 || rootDir.includes('\0')) {
    throw new RolloutStoreError('INVALID_ROOT', 'rootDir must be a non-empty path without NUL bytes');
  }
  if (!path.isAbsolute(rootDir)) {
    throw new RolloutStoreError('INVALID_ROOT', 'rootDir must be an explicit absolute directory path');
  }
  const normalizedRoot = path.resolve(rootDir);
  const prodDir = path.join(normalizedRoot, 'council-production');
  const rolloutDir = path.join(prodDir, 'rollout');
  return {
    rootDir: normalizedRoot,
    prodDir,
    rolloutDir,
    statePath: path.join(rolloutDir, STATE_FILENAME),
    lockPath: path.join(rolloutDir, LOCK_FILENAME),
    journalDir: path.join(rolloutDir, JOURNAL_DIRNAME),
    pendingDir: path.join(rolloutDir, PENDING_DIRNAME),
    quarantineDir: path.join(rolloutDir, QUARANTINE_DIRNAME),
    intentPath: path.join(rolloutDir, PENDING_DIRNAME, INTENT_FILENAME),
  };
}

function assertOwnerAndMode(stat, label, { expectDir, requirePrivate = true }) {
  if (stat.isSymbolicLink()) {
    throw new RolloutStoreError('SYMLINK_REJECTED', `${label} must not be a symlink`);
  }
  if (expectDir && !stat.isDirectory()) {
    throw new RolloutStoreError('INVALID_PATH_TYPE', `${label} must be a directory`);
  }
  if (!expectDir && !stat.isFile()) {
    throw new RolloutStoreError('INVALID_PATH_TYPE', `${label} must be a regular file`);
  }
  if (!expectDir && stat.nlink !== 1) {
    throw new RolloutStoreError('UNSAFE_HARDLINK', `${label} must not have multiple hard links`);
  }
  const uid = currentUid();
  if (uid !== null && stat.uid !== uid) {
    throw new RolloutStoreError('UNSAFE_OWNER', `${label} is not owned by the current user`);
  }
  const forbiddenMask = requirePrivate ? 0o077 : 0o022;
  if ((stat.mode & forbiddenMask) !== 0) {
    throw new RolloutStoreError(
      'UNSAFE_PERMISSIONS',
      requirePrivate
        ? `${label} must be strictly owner-private (${expectDir ? '0700' : '0600'})`
        : `${label} must not be group- or world-writable`,
    );
  }
}

function checkExistingDir(dirPath, label, { required = false, requirePrivate = true } = {}) {
  let stat;
  try {
    stat = lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT' && !required) return false;
    if (err && err.code === 'ENOENT') {
      throw new RolloutStoreError('MISSING_ROOT', `${label} does not exist`);
    }
    throw new RolloutStoreError('IO_ERROR', `Failed to inspect ${label}`, { causeCode: err?.code ?? 'unknown' });
  }
  assertOwnerAndMode(stat, label, { expectDir: true, requirePrivate });
  return true;
}

function ensurePrivateDir(dirPath, label) {
  let exists = checkExistingDir(dirPath, label, { required: false });
  if (!exists) {
    try {
      mkdirSync(dirPath, { mode: DIR_MODE });
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new RolloutStoreError('IO_ERROR', `Failed to create ${label}`, { causeCode: err?.code ?? 'unknown' });
      }
    }
    exists = checkExistingDir(dirPath, label, { required: true });
    const parent = path.dirname(dirPath);
    if (checkExistingDir(parent, `${label} parent`, { required: false })) {
      fsyncDirectory(parent);
    }
  }
  return exists;
}

function fsyncDirectory(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, DIR_OPEN_FLAGS);
    const stat = fstatSync(fd);
    assertOwnerAndMode(stat, 'directory', { expectDir: true });
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function rejectDuplicateAndForbiddenJsonKeys(text, maxDepth = MAX_STATE_JSON_DEPTH) {
  let index = 0;
  const len = text.length;
  const skipWs = () => {
    while (index < len && (text[index] === ' ' || text[index] === '\t' || text[index] === '\n' || text[index] === '\r')) {
      index += 1;
    }
  };
  const readString = () => {
    const start = index;
    if (text[index] !== '"') throw new SyntaxError('expected string');
    index += 1;
    while (index < len) {
      const ch = text[index];
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === '"') {
        index += 1;
        return JSON.parse(text.slice(start, index));
      }
      index += 1;
    }
    throw new SyntaxError('unterminated string');
  };
  const scanValue = (depth) => {
    if (depth > maxDepth) throw new SyntaxError('json depth exceeded');
    skipWs();
    if (index >= len) throw new SyntaxError('unexpected end');
    const ch = text[index];
    if (ch === '{') {
      index += 1;
      skipWs();
      const seen = new Set();
      if (text[index] === '}') {
        index += 1;
        return;
      }
      while (index < len) {
        skipWs();
        const key = readString();
        if (FORBIDDEN_PROTO_KEYS.has(key)) throw new SyntaxError('forbidden json key');
        if (seen.has(key)) throw new SyntaxError('duplicate json key');
        seen.add(key);
        skipWs();
        if (text[index] !== ':') throw new SyntaxError('expected colon');
        index += 1;
        scanValue(depth + 1);
        skipWs();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === '}') {
          index += 1;
          return;
        }
        throw new SyntaxError('expected comma or close brace');
      }
      throw new SyntaxError('unterminated object');
    }
    if (ch === '[') {
      index += 1;
      skipWs();
      if (text[index] === ']') {
        index += 1;
        return;
      }
      while (index < len) {
        scanValue(depth + 1);
        skipWs();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === ']') {
          index += 1;
          return;
        }
        throw new SyntaxError('expected comma or close bracket');
      }
      throw new SyntaxError('unterminated array');
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (index < len && !',}] \t\n\r'.includes(text[index])) index += 1;
  };
  scanValue(0);
  skipWs();
  if (index !== len) throw new SyntaxError('trailing content');
}

function readBoundedFd(fd, maxBytes, label) {
  const chunks = [];
  const chunkSize = Math.min(64 * 1024, Math.max(1024, maxBytes));
  let total = 0;
  while (true) {
    const remaining = (maxBytes + 1) - total;
    const toRead = Math.min(chunkSize, remaining);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new RolloutStoreError('STATE_TOO_LARGE', `${label} exceeds maximum supported size (${maxBytes} bytes)`);
    }
    chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

function readSecureJsonFile(filePath, label, {
  allowMissing = false,
  maxBytes = MAX_STATE_BYTES,
  requirePrivate = true,
  strictKeys = false,
} = {}) {
  let named;
  try {
    named = lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT' && allowMissing) return { missing: true, value: null };
    throw new RolloutStoreError('IO_ERROR', `Failed to inspect ${label}`, { causeCode: err?.code ?? 'unknown' });
  }
  assertOwnerAndMode(named, label, { expectDir: false, requirePrivate });
  if (named.size > maxBytes) {
    throw new RolloutStoreError('STATE_TOO_LARGE', `${label} exceeds maximum supported size (${maxBytes} bytes)`);
  }

  let fd;
  try {
    fd = openSync(filePath, READ_FLAGS);
  } catch (err) {
    if (err && err.code === 'ENOENT' && allowMissing) return { missing: true, value: null };
    if (err && err.code === 'ELOOP') {
      throw new RolloutStoreError('SYMLINK_REJECTED', `${label} must not be a symlink`);
    }
    throw new RolloutStoreError('IO_ERROR', `Failed to open ${label}`, { causeCode: err?.code ?? 'unknown' });
  }
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new RolloutStoreError('SYMLINK_REJECTED', `${label} changed during open`);
    }
    assertOwnerAndMode(opened, label, { expectDir: false, requirePrivate });
    if (opened.size > maxBytes) {
      throw new RolloutStoreError('STATE_TOO_LARGE', `${label} exceeds maximum supported size (${maxBytes} bytes)`);
    }
    const bytes = readBoundedFd(fd, maxBytes, label);
    const raw = bytes.toString('utf8');
    try {
      if (strictKeys) rejectDuplicateAndForbiddenJsonKeys(raw, MAX_STATE_JSON_DEPTH);
      return { missing: false, value: JSON.parse(raw), rawBytes: bytes.length };
    } catch {
      throw new RolloutStoreError('CORRUPT_STATE', `${label} contains invalid or unsafe JSON`);
    }
  } finally {
    closeSync(fd);
  }
}

function writeFileExclusiveSynced(filePath, content, label, { maxBytes = MAX_JOURNAL_BYTES } = {}) {
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > maxBytes) {
    throw new RolloutStoreError('STATE_TOO_LARGE', `${label} exceeds maximum supported size (${maxBytes} bytes)`);
  }
  let fd;
  try {
    fd = openSync(filePath, WRITE_EXCL_FLAGS, FILE_MODE);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new RolloutStoreError('SYMLINK_REJECTED', `${label} must not be a symlink`);
    }
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    assertOwnerAndMode(stat, label, { expectDir: false, requirePrivate: true });
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function atomicWriteJson(targetPath, data, label, { compact = false, maxBytes = MAX_JOURNAL_BYTES } = {}) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const payload = compact ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > maxBytes) {
    throw new RolloutStoreError('STATE_TOO_LARGE', `${label} exceeds maximum supported size (${maxBytes} bytes)`);
  }
  const token = randomBytes(8).toString('hex');
  const tmpPath = path.join(dir, `${base}.tmp.${process.pid}.${token}`);
  let createdTmp = false;
  try {
    writeFileExclusiveSynced(tmpPath, payload, `${label} temp`, { maxBytes });
    createdTmp = true;
    // Refuse to replace a symlink or non-private file at targetPath.
    try {
      const existing = lstatSync(targetPath);
      assertOwnerAndMode(existing, label, { expectDir: false, requirePrivate: true });
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    renameSync(tmpPath, targetPath);
    createdTmp = false;
    fsyncDirectory(dir);
  } finally {
    if (createdTmp) {
      try { unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    }
  }
}

function rejectEnforcementToggle(obj, context) {
  if (!isObject(obj)) return;
  if (Object.hasOwn(obj, 'enforcementEnabled') && obj.enforcementEnabled !== false) {
    throw new RolloutStoreError(
      'ENFORCEMENT_LOCKED_OFF',
      `${context}: enforcementEnabled is physically locked to false pending live qualification and a separate future release decision`,
    );
  }
  for (const key of FORBIDDEN_ENFORCEMENT_KEYS) {
    if (Object.hasOwn(obj, key)) {
      throw new RolloutStoreError(
        'ENFORCEMENT_LOCKED_OFF',
        `${context}: forbidden activation field "${key}" is rejected`,
      );
    }
  }
}

function assertValidSummary(record, label = 'state.json') {
  if (!isObject(record)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} must be a JSON object`);
  }
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!ALLOWED_STATE_TOP_KEYS.has(key)) {
      throw new RolloutStoreError('CORRUPT_STATE', `${label} has unexpected top-level key "${key}"`);
    }
  }
  for (const key of SUMMARY_KEYS) {
    if (!Object.hasOwn(record, key)) {
      throw new RolloutStoreError('CORRUPT_STATE', `${label} is missing required field "${key}"`);
    }
  }
  if (record.schema !== ROLLOUT_SCHEMA) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} schema must be ${ROLLOUT_SCHEMA}`);
  }
  if (!isPosInt(record.generation)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} generation must be a positive safe integer`);
  }
  if (!isStage(record.stage)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} stage must be one of S01-S06`);
  }
  if (!isStatus(record.status)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} status must be held, prepared, contained, or rolled_back`);
  }
  if (!isHex64(record.candidateDigest)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} candidateDigest must be lowercase 64-hex`);
  }
  if (!isNonNegInt(record.minimumEvaluatorVersion)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} minimumEvaluatorVersion must be a non-negative safe integer`);
  }
  if (record.enforcementEnabled !== false) {
    throw new RolloutStoreError('ENFORCEMENT_LOCKED_OFF', `${label} enforcementEnabled must be strictly false`);
  }
  if (Object.hasOwn(record, 'details') && !isObject(record.details)) {
    throw new RolloutStoreError('CORRUPT_STATE', `${label} details must be a plain object when present`);
  }
  return Object.freeze({
    schema: record.schema,
    generation: record.generation,
    stage: record.stage,
    status: record.status,
    candidateDigest: record.candidateDigest,
    minimumEvaluatorVersion: record.minimumEvaluatorVersion,
    enforcementEnabled: false,
  });
}

function detailsDigest(details) {
  const { stateIntegrityDigest: _ignored, ...rest } = details;
  return recordDigest(rest);
}

function stateDigest(state) {
  return recordDigest(state);
}

function assertValidStateRecord(record, label = 'state.json') {
  const summary = assertValidSummary(record, label);
  const details = Object.hasOwn(record, 'details') ? record.details : null;
  if (details && Object.hasOwn(details, 'stateIntegrityDigest')) {
    if (!isHex64(details.stateIntegrityDigest)) {
      throw new RolloutStoreError('CORRUPT_STATE', `${label} details.stateIntegrityDigest is invalid`);
    }
    if (detailsDigest(details) !== details.stateIntegrityDigest) {
      throw new RolloutStoreError('CORRUPT_STATE', `${label} details integrity digest mismatch`);
    }
  }
  return { summary, details, raw: record };
}

function buildStateRecord({
  generation,
  stage,
  status,
  candidateDigest,
  minimumEvaluatorVersion,
  detailsBody,
}) {
  const detailsWithoutDigest = JSON.parse(JSON.stringify(detailsBody));
  const integrityDigest = recordDigest(detailsWithoutDigest);
  const record = {
    schema: ROLLOUT_SCHEMA,
    generation,
    stage,
    status,
    candidateDigest,
    minimumEvaluatorVersion,
    enforcementEnabled: false,
    details: {
      ...detailsWithoutDigest,
      stateIntegrityDigest: integrityDigest,
    },
  };
  assertValidStateRecord(record, 'pending state');
  return record;
}

function isPlainSummaryOnly(summary) {
  return Object.freeze({
    schema: summary.schema,
    generation: summary.generation,
    stage: summary.stage,
    status: summary.status,
    candidateDigest: summary.candidateDigest,
    minimumEvaluatorVersion: summary.minimumEvaluatorVersion,
    enforcementEnabled: false,
  });
}

function validateIncidentRecord(incident) {
  if (!isObject(incident)) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident must be an object');
  }
  const keys = Object.keys(incident);
  if (keys.length !== INCIDENT_KEYS.length || !INCIDENT_KEYS.every((k) => Object.hasOwn(incident, k))) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident must match closed IncidentSuspensionRecord.v1 shape');
  }
  if (incident.schema !== 'IncidentSuspensionRecord.v1') {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident schema must be IncidentSuspensionRecord.v1');
  }
  if (!isToken(incident.incidentId)) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident.incidentId must be a valid token');
  }
  if (!INCIDENT_TRIGGERS.has(incident.trigger)) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident.trigger must be T01-T07');
  }
  if (!Array.isArray(incident.boundaries) || incident.boundaries.length !== 1 || !BOUNDARIES.has(incident.boundaries[0])) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident.boundaries must contain exactly one boundary B01-B13');
  }
  if (incident.instructionVersion !== null && !isToken(incident.instructionVersion)) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident.instructionVersion must be null or a valid token');
  }
  for (const field of ['scopeDigest', 'candidateDigest', 'suspendedEnvelopeDigest', 'suspendedManifestDigest', 'suspendedAuthorizationDigest']) {
    if (!isHex64(incident[field])) {
      throw new RolloutStoreError('INVALID_INCIDENT', `incident.${field} must be lowercase 64-hex`);
    }
  }
  if (!isIsoTime(incident.confirmedAt)) {
    throw new RolloutStoreError('INVALID_INCIDENT', 'incident.confirmedAt must be valid UTC ISO-8601');
  }
  return JSON.parse(JSON.stringify(incident));
}

function parseMinSafeVersionToken(token) {
  if (typeof token === 'number') {
    return isNonNegInt(token) ? token : null;
  }
  if (typeof token !== 'string') return null;
  if (/^(0|[1-9][0-9]*)$/.test(token)) {
    const num = Number(token);
    return isNonNegInt(num) ? num : null;
  }
  return null;
}

function computeRequiredMinEvaluatorVersion({
  currentState,
  rolloutInput,
  explicitMinimumEvaluatorVersion,
}) {
  const holds = [];
  let minVersion = currentState ? currentState.summary.minimumEvaluatorVersion : 0;

  if (explicitMinimumEvaluatorVersion !== undefined && explicitMinimumEvaluatorVersion !== null) {
    if (!isNonNegInt(explicitMinimumEvaluatorVersion)) {
      holds.push('store:invalid_minimum_evaluator_version');
    } else if (explicitMinimumEvaluatorVersion > minVersion) {
      minVersion = explicitMinimumEvaluatorVersion;
    }
  }

  const pkgMin = rolloutInput?.packageProof?.record?.minSafeEvaluatorVersion;
  if (pkgMin !== undefined && pkgMin !== null) {
    const parsed = parseMinSafeVersionToken(pkgMin);
    if (parsed === null) {
      holds.push('store:invalid_min_safe_evaluator_version');
    } else if (parsed > minVersion) {
      minVersion = parsed;
    }
  }

  if (Array.isArray(rolloutInput?.recovery)) {
    for (const entry of rolloutInput.recovery) {
      const recMin = entry?.input?.takeover?.minSafeEvaluatorVersion;
      if (recMin !== undefined && recMin !== null) {
        const parsed = parseMinSafeVersionToken(recMin);
        if (parsed === null) {
          holds.push('store:invalid_recovery_min_safe_evaluator_version');
        } else if (parsed > minVersion) {
          minVersion = parsed;
        }
      }
    }
  }

  return { minVersion, holds };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockPathExists(paths) {
  try {
    const stat = lstatSync(paths.lockPath);
    assertOwnerAndMode(stat, LOCK_FILENAME, { expectDir: false });
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function isPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err && err.code === 'ESRCH';
  }
}

function readProcStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== 'linux') return null;
  let fd;
  try {
    fd = openSync(`/proc/${pid}/stat`, constants.O_RDONLY);
    const bytes = readBoundedFd(fd, 4096, 'proc stat');
    const text = bytes.toString('utf8');
    const closeParen = text.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = text.slice(closeParen + 2).trim().split(/\s+/);
    // Field 22 of /proc/<pid>/stat is starttime (index 19 after comm + space).
    const startTime = fields[19];
    return typeof startTime === 'string' && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function tryReclaimStaleLock(paths) {
  if (!lockPathExists(paths)) return false;
  let lockData;
  try {
    lockData = readSecureJsonFile(paths.lockPath, LOCK_FILENAME, { allowMissing: true });
  } catch {
    return false;
  }
  if (lockData.missing || !isObject(lockData.value)) return false;
  const { pid, host, token, procStartTime } = lockData.value;
  if (host !== hostname() || typeof token !== 'string') {
    return false;
  }
  const dead = isPidDead(pid);
  const reused = !dead
    && typeof procStartTime === 'string'
    && (() => {
      const liveStart = readProcStartTime(pid);
      return liveStart !== null && liveStart !== procStartTime;
    })();
  if (!dead && !reused) {
    return false;
  }
  // Re-verify exact token immediately before removing.
  const recheck = readSecureJsonFile(paths.lockPath, LOCK_FILENAME, { allowMissing: true });
  if (recheck.missing || !isObject(recheck.value) || recheck.value.token !== token) {
    return false;
  }
  unlinkSync(paths.lockPath);
  fsyncDirectory(paths.rolloutDir);
  return true;
}

async function withStoreLock(paths, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS, reclaimStaleLock = false } = {}, fn) {
  checkExistingDir(paths.rootDir, 'rootDir', { required: true, requirePrivate: false });
  ensurePrivateDir(paths.prodDir, 'council-production');
  ensurePrivateDir(paths.rolloutDir, 'council-production/rollout');
  ensurePrivateDir(paths.journalDir, 'journal');
  ensurePrivateDir(paths.pendingDir, 'pending');

  const deadline = Date.now() + Math.max(0, timeoutMs);
  const token = randomBytes(16).toString('hex');
  const lockBody = JSON.stringify({
    pid: process.pid,
    procStartTime: readProcStartTime(process.pid),
    host: hostname(),
    token,
    acquiredAt: new Date().toISOString(),
  }, null, 2) + '\n';

  let acquired = false;
  let attempt = 0;
  while (!acquired) {
    try {
      writeFileExclusiveSynced(paths.lockPath, lockBody, LOCK_FILENAME);
      fsyncDirectory(paths.rolloutDir);
      acquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (reclaimStaleLock && tryReclaimStaleLock(paths)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new RolloutStoreError('LOCK_BUSY', 'Rollout store lock is held by another transaction');
      }
      attempt += 1;
      const wait = Math.min(LOCK_POLL_MAX_MS, LOCK_POLL_MIN_MS + attempt * 3);
      await sleepMs(wait);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = readSecureJsonFile(paths.lockPath, LOCK_FILENAME, { allowMissing: true });
      if (!current.missing && isObject(current.value) && current.value.token === token) {
        unlinkSync(paths.lockPath);
        fsyncDirectory(paths.rolloutDir);
      }
    } catch {
      // Do not throw from unlock over a primary error or delete another holder's lock.
    }
  }
}

function journalEntryFilename(seq) {
  return `${String(seq).padStart(12, '0')}.json`;
}

function listOrphanTemps(paths) {
  const orphans = [];
  for (const dir of [paths.rolloutDir, paths.pendingDir, paths.journalDir]) {
    if (!checkExistingDir(dir, path.basename(dir), { required: false })) continue;
    for (const name of readdirSync(dir)) {
      if (name.includes('.tmp.')) orphans.push(path.join(dir, name));
    }
  }
  return orphans.sort();
}

function readAndVerifyJournal(paths) {
  if (!checkExistingDir(paths.journalDir, 'journal', { required: false })) {
    return { valid: true, entries: [], headDigest: null, headSequence: 0, errors: [] };
  }
  const names = readdirSync(paths.journalDir)
    .filter((name) => name.endsWith('.json') && !name.includes('.tmp.'))
    .sort();
  const entries = [];
  const errors = [];
  let expectedPrev = null;
  let expectedSeq = 1;

  for (const name of names) {
    if (!/^\d{12}\.json$/.test(name)) {
      errors.push(`unexpected_journal_file:${name}`);
      continue;
    }
    const fullPath = path.join(paths.journalDir, name);
    let parsed;
    try {
      parsed = readSecureJsonFile(fullPath, `journal/${name}`, { maxBytes: MAX_JOURNAL_BYTES });
    } catch (err) {
      errors.push(`journal_unreadable:${name}:${err.code ?? 'error'}`);
      break;
    }
    const entry = parsed.value;
    if (!isObject(entry) || entry.schema !== 'CouncilRolloutJournalEntry.v1') {
      errors.push(`journal_invalid_schema:${name}`);
      break;
    }
    if (entry.sequence !== expectedSeq || name !== journalEntryFilename(expectedSeq)) {
      errors.push(`journal_sequence_gap:${name}`);
      break;
    }
    if (entry.previousDigest !== expectedPrev) {
      errors.push(`journal_chain_break:${name}`);
      break;
    }
    const { entryDigest, ...body } = entry;
    if (!isHex64(entryDigest) || recordDigest(body) !== entryDigest) {
      errors.push(`journal_digest_mismatch:${name}`);
      break;
    }
    try {
      assertValidStateRecord(entry.postState, `journal/${name}:postState`);
      if (stateDigest(entry.postState) !== entry.postStateDigest) {
        errors.push(`journal_post_state_digest_mismatch:${name}`);
        break;
      }
    } catch {
      errors.push(`journal_invalid_post_state:${name}`);
      break;
    }
    entries.push({ name, entry });
    expectedPrev = entryDigest;
    expectedSeq += 1;
  }

  const tail = entries.length > 0 ? entries[entries.length - 1].entry : null;
  return {
    valid: errors.length === 0,
    entries,
    headDigest: tail ? tail.entryDigest : null,
    headSequence: tail ? tail.sequence : 0,
    errors,
  };
}

function readPendingIntent(paths) {
  if (!checkExistingDir(paths.pendingDir, 'pending', { required: false })) return null;
  const result = readSecureJsonFile(paths.intentPath, INTENT_FILENAME, { allowMissing: true });
  return result.missing ? null : result.value;
}

function readCurrentStateUnlocked(paths) {
  if (!checkExistingDir(paths.prodDir, 'council-production', { required: false })) return null;
  if (!checkExistingDir(paths.rolloutDir, 'council-production/rollout', { required: false })) return null;
  const loaded = readSecureJsonFile(paths.statePath, STATE_FILENAME, {
    allowMissing: true,
    maxBytes: MAX_STATE_BYTES,
    strictKeys: true,
  });
  if (loaded.missing) return null;
  return assertValidStateRecord(loaded.value, STATE_FILENAME);
}

function commitWithWal(paths, { operation, currentState, postState, metadata = {} }) {
  // Refuse oversized state.json BEFORE writing journal, intent, or temp files.
  const compactStateJson = `${JSON.stringify(postState)}\n`;
  if (Buffer.byteLength(compactStateJson, 'utf8') > MAX_STATE_BYTES) {
    throw new RolloutStoreError(
      'STATE_TOO_LARGE',
      `${STATE_FILENAME} exceeds maximum supported size (${MAX_STATE_BYTES} bytes)`,
    );
  }
  const journal = readAndVerifyJournal(paths);
  if (!journal.valid) {
    throw new RolloutStoreError('CORRUPT_JOURNAL', 'Journal chain failed verification', { errors: journal.errors });
  }
  const existingIntent = readPendingIntent(paths);
  if (existingIntent !== null) {
    throw new RolloutStoreError('RECOVERY_REQUIRED', 'Unresolved pending transaction intent exists; run recoverRolloutStore first');
  }
  if (currentState?.details?.journalSequence !== undefined
    && currentState.details.journalSequence !== journal.headSequence) {
    throw new RolloutStoreError('JOURNAL_STATE_MISMATCH', 'State journalSequence does not match journal head');
  }
  if (currentState?.details?.journalHeadDigest !== undefined
    && currentState.details.journalHeadDigest !== journal.headDigest) {
    throw new RolloutStoreError('JOURNAL_STATE_MISMATCH', 'State journalHeadDigest does not match journal head');
  }

  const nextSeq = journal.headSequence + 1;
  const computedPostStateDigest = stateDigest(postState);
  const entryBody = {
    schema: 'CouncilRolloutJournalEntry.v1',
    sequence: nextSeq,
    previousDigest: journal.headDigest,
    operation,
    generation: postState.generation,
    stage: postState.stage,
    status: postState.status,
    enforcementEnabled: false,
    postStateDigest: computedPostStateDigest,
    metadata: JSON.parse(JSON.stringify(metadata)),
    postState,
  };
  const entryDigest = recordDigest(entryBody);
  const entry = { ...entryBody, entryDigest };
  const journalFile = journalEntryFilename(nextSeq);
  const journalFilePath = path.join(paths.journalDir, journalFile);

  // Step 1: persist immutable journal entry first.
  writeFileExclusiveSynced(journalFilePath, `${JSON.stringify(entry, null, 2)}\n`, `journal/${journalFile}`);
  fsyncDirectory(paths.journalDir);

  // Step 2: write-ahead intent pointing to verified journal entry and target state digest.
  const intent = {
    schema: 'CouncilRolloutIntent.v1',
    sequence: nextSeq,
    generation: postState.generation,
    journalFile,
    journalDigest: entryDigest,
    targetStateDigest: computedPostStateDigest,
    startedAt: new Date().toISOString(),
  };
  atomicWriteJson(paths.intentPath, intent, INTENT_FILENAME);

  // Step 3: atomically swap compact state.json (bounded to MAX_STATE_BYTES).
  atomicWriteJson(paths.statePath, postState, STATE_FILENAME, { compact: true, maxBytes: MAX_STATE_BYTES });

  // Step 4: clear pending intent once state.json is fsync'd in place.
  unlinkSync(paths.intentPath);
  fsyncDirectory(paths.pendingDir);

  return { entryDigest, sequence: nextSeq, journalFile };
}

function assertExpectedGeneration(expectedGeneration, currentState) {
  const actual = currentState ? currentState.summary.generation : 0;
  if (expectedGeneration === undefined || expectedGeneration === null) {
    if (actual !== 0) {
      throw new RolloutStoreError(
        'EXPECTED_GENERATION_REQUIRED',
        `expectedGeneration (${actual}) is required when updating an existing rollout store`,
        { actualGeneration: actual },
      );
    }
    return 0;
  }
  if (!isNonNegInt(expectedGeneration)) {
    throw new RolloutStoreError('INVALID_EXPECTED_GENERATION', 'expectedGeneration must be a non-negative safe integer');
  }
  if (expectedGeneration !== actual) {
    throw new RolloutStoreError(
      'STALE_GENERATION',
      `Stale expectedGeneration ${expectedGeneration}; current generation is ${actual}`,
      { expectedGeneration, actualGeneration: actual },
    );
  }
  return actual;
}

function extractStoredIncidents(currentState) {
  const list = currentState?.details?.incidents;
  return Array.isArray(list) ? list : [];
}

function extractPreparedStages(currentState) {
  const map = currentState?.details?.preparedStages;
  return isObject(map) ? JSON.parse(JSON.stringify(map)) : {};
}

function verifyIncidentLedgerPrefix(storedIncidents, suppliedIncidents) {
  if (!Array.isArray(suppliedIncidents)) {
    throw new RolloutStoreError('INVALID_INCIDENT_LEDGER', 'rolloutInput.incidents must be an array');
  }
  if (suppliedIncidents.length < storedIncidents.length) {
    throw new RolloutStoreError(
      'INCIDENT_LEDGER_MUTATION',
      'Supplied incident ledger drops previously recorded incident(s)',
    );
  }
  for (let i = 0; i < storedIncidents.length; i += 1) {
    if (recordDigest(storedIncidents[i]) !== recordDigest(suppliedIncidents[i])) {
      throw new RolloutStoreError(
        'INCIDENT_LEDGER_MUTATION',
        `Supplied incident ledger alters or reorders stored incident at index ${i}`,
      );
    }
  }
  const seenIds = new Set();
  const validated = [];
  for (const incident of suppliedIncidents) {
    const clean = validateIncidentRecord(incident);
    if (seenIds.has(clean.incidentId)) {
      throw new RolloutStoreError('INVALID_INCIDENT_LEDGER', `Duplicate incidentId "${clean.incidentId}"`);
    }
    seenIds.add(clean.incidentId);
    validated.push(clean);
  }
  return validated;
}

function appendRecoveryDecisions(currentState, addedSummaries) {
  const existing = Array.isArray(currentState?.details?.recoveryDecisions)
    ? currentState.details.recoveryDecisions
    : [];
  const merged = [];
  const seen = new Set();
  for (const item of [...existing, ...addedSummaries]) {
    if (!isObject(item)) continue;
    const key = typeof item.decisionDigest === 'string' ? item.decisionDigest : JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.length > MAX_RECOVERY_DECISIONS
    ? merged.slice(merged.length - MAX_RECOVERY_DECISIONS)
    : merged;
}

function summarizeRecoveryDecision(decision, boundary) {
  return {
    admission: decision.admission,
    incidentKind: decision.incidentKind,
    incidentId: decision.incidentId,
    incidentDigest: decision.incidentDigest,
    incidentLedgerDigest: decision.incidentLedgerDigest,
    scopeDigest: decision.scopeDigest,
    candidateDigest: decision.candidateDigest,
    envelopeDigest: decision.envelopeDigest,
    stage: decision.stage,
    boundary: boundary ?? null,
    evaluatedAt: decision.evaluatedAt,
    containmentStatus: decision.containment?.status ?? null,
    failureClass: decision.failureClass ?? null,
    reasons: Array.isArray(decision.reasons) ? [...decision.reasons] : [],
    decisionDigest: decision.decisionDigest,
  };
}

function stageOrderHolds(currentState, targetStage) {
  const holds = [];
  const targetIdx = STAGES.indexOf(targetStage);
  if (targetIdx < 0) {
    return ['store:invalid_stage'];
  }
  if (!currentState) {
    if (targetIdx !== 0) {
      holds.push('store:stage_skipped');
    }
    return holds;
  }
  const currentIdx = STAGES.indexOf(currentState.summary.stage);
  const currentStatus = currentState.summary.status;

  if (currentStatus === 'prepared') {
    if (targetIdx > currentIdx + 1) {
      holds.push('store:stage_skipped');
    }
  } else if (currentStatus === 'held') {
    if (targetIdx > currentIdx) {
      holds.push('store:cannot_advance_past_held_stage');
    }
  } else if (currentStatus === 'contained' || currentStatus === 'rolled_back') {
    if (targetIdx > currentIdx) {
      holds.push('store:cannot_advance_while_suspended');
    }
  }
  return holds;
}

function predecessorConsistencyHolds({ currentState, rolloutInput, targetStage, incidents }) {
  const holds = [];
  const targetIdx = STAGES.indexOf(targetStage);
  if (targetIdx <= 0) return holds;
  const preparedStages = extractPreparedStages(currentState);
  const priorList = Array.isArray(rolloutInput?.priorStages) ? rolloutInput.priorStages : [];

  for (let i = 0; i < targetIdx; i += 1) {
    const reqStage = STAGES[i];
    const stored = preparedStages[reqStage];
    if (!stored) {
      holds.push(`store:predecessor_not_prepared:${reqStage}`);
      continue;
    }
    const matching = priorList.find((entry) => entry?.authorization?.record?.stage === reqStage);
    if (!matching) {
      holds.push(`store:predecessor_missing_in_input:${reqStage}`);
      continue;
    }
    // Check if any incident suspended the stored predecessor authorization; if not,
    // prior stage must match the stored authorizationDigest to stop silent swaps.
    const suspended = incidents.some((inc) => inc.suspendedAuthorizationDigest === stored.authorizationDigest);
    if (!suspended && matching.authorization?.recordDigest !== stored.authorizationDigest) {
      holds.push(`store:predecessor_digest_mismatch:${reqStage}`);
    }
  }
  return holds;
}

/**
 * Read-only summary loader matching the shared A/B contract.
 * Returns null if the store or state.json does not exist; throws on symlink,
 * unsafe ownership/permissions, corrupt JSON, invalid schema, or lock-off breach.
 */
export function loadRolloutRecord({ rootDir } = {}) {
  const paths = storePaths(rootDir);
  checkExistingDir(paths.rootDir, 'rootDir', { required: true, requirePrivate: false });
  if (!checkExistingDir(paths.prodDir, 'council-production', { required: false })) return null;
  if (!checkExistingDir(paths.rolloutDir, 'council-production/rollout', { required: false })) return null;
  const loaded = readSecureJsonFile(paths.statePath, STATE_FILENAME, {
    allowMissing: true,
    maxBytes: MAX_STATE_BYTES,
    strictKeys: true,
  });
  if (loaded.missing) return null;
  const { summary } = assertValidStateRecord(loaded.value, STATE_FILENAME);
  return isPlainSummaryOnly(summary);
}

/**
 * Read-only diagnostic inspection of the full store state, journal chain,
 * pending intent, orphan temp files, and lock state.
 */
export function inspectRolloutStore({ rootDir } = {}) {
  const paths = storePaths(rootDir);
  const errors = [];
  if (!checkExistingDir(paths.rootDir, 'rootDir', { required: false, requirePrivate: false })) {
    return {
      exists: false,
      summary: null,
      details: null,
      journalCount: 0,
      journalValid: true,
      journalHeadDigest: null,
      pendingIntent: null,
      orphanTempFiles: [],
      lockPresent: false,
      enforcementEnabled: false,
      errors: ['root_missing'],
    };
  }
  if (!checkExistingDir(paths.prodDir, 'council-production', { required: false })
    || !checkExistingDir(paths.rolloutDir, 'council-production/rollout', { required: false })) {
    return {
      exists: false,
      summary: null,
      details: null,
      journalCount: 0,
      journalValid: true,
      journalHeadDigest: null,
      pendingIntent: null,
      orphanTempFiles: [],
      lockPresent: false,
      enforcementEnabled: false,
      errors: [],
    };
  }
  let state = null;
  try {
    state = readCurrentStateUnlocked(paths);
  } catch (err) {
    errors.push(`${err.code ?? 'STATE_ERROR'}:${err.message}`);
  }
  let journal = { valid: true, entries: [], headDigest: null, headSequence: 0, errors: [] };
  try {
    journal = readAndVerifyJournal(paths);
    errors.push(...journal.errors);
  } catch (err) {
    errors.push(`${err.code ?? 'JOURNAL_ERROR'}:${err.message}`);
  }
  let pendingIntent = null;
  try {
    pendingIntent = readPendingIntent(paths);
  } catch (err) {
    errors.push(`${err.code ?? 'INTENT_ERROR'}:${err.message}`);
  }
  const orphanTempFiles = listOrphanTemps(paths).map((p) => path.relative(paths.rolloutDir, p));
  let lockPresent = false;
  try {
    lockPresent = lockPathExists(paths);
  } catch (err) {
    errors.push(`${err.code ?? 'LOCK_ERROR'}:${err.message}`);
  }
  return {
    exists: state !== null || journal.entries.length > 0 || pendingIntent !== null,
    summary: state ? state.summary : null,
    details: state ? state.details : null,
    journalCount: journal.entries.length,
    journalValid: journal.valid,
    journalHeadDigest: journal.headDigest,
    pendingIntent,
    orphanTempFiles,
    lockPresent,
    enforcementEnabled: false,
    errors,
  };
}

/**
 * Serialized, durable stage preparation transaction. Runs real evaluateRollout
 * (which re-verifies Phase 7 evidence and runs evaluateRecovery on every recovery
 * input) inside the exclusive store lock. Never activates enforcement.
 */
export async function prepareRolloutStage(options = {}) {
  if (!isObject(options)) {
    throw new RolloutStoreError('INVALID_INPUT', 'prepareRolloutStage requires an options object');
  }
  rejectEnforcementToggle(options, 'prepareRolloutStage');
  const {
    rootDir,
    expectedGeneration,
    evaluatorVersion = 1,
    minimumEvaluatorVersion,
    expectedCandidateDigest,
    rolloutInput,
    now,
    lockTimeoutMs,
  } = options;

  if (!isNonNegInt(evaluatorVersion)) {
    throw new RolloutStoreError('INVALID_EVALUATOR_VERSION', 'evaluatorVersion must be a non-negative safe integer');
  }
  if (expectedCandidateDigest !== undefined && expectedCandidateDigest !== null && !isHex64(expectedCandidateDigest)) {
    throw new RolloutStoreError('INVALID_CANDIDATE_DIGEST', 'expectedCandidateDigest must be lowercase 64-hex');
  }
  if (!isObject(rolloutInput)) {
    throw new RolloutStoreError('INVALID_INPUT', 'rolloutInput must be an object');
  }
  rejectEnforcementToggle(rolloutInput, 'rolloutInput');
  if (now !== undefined && now !== null && (!isIsoTime(now) || rolloutInput.now !== now)) {
    throw new RolloutStoreError('CLOCK_MISMATCH', 'now must be valid UTC ISO-8601 and match rolloutInput.now');
  }

  const paths = storePaths(rootDir);
  return withStoreLock(paths, { timeoutMs: lockTimeoutMs }, async () => {
    const currentState = readCurrentStateUnlocked(paths);
    if (readPendingIntent(paths) !== null) {
      throw new RolloutStoreError('RECOVERY_REQUIRED', 'Pending transaction intent requires recovery before preparing');
    }
    const baseGeneration = assertExpectedGeneration(expectedGeneration, currentState);

    const storedIncidents = extractStoredIncidents(currentState);
    const verifiedIncidents = verifyIncidentLedgerPrefix(storedIncidents, rolloutInput.incidents);

    // Prevent backward clock jumps across persisted evaluations.
    const lastEvaluatedAt = currentState?.details?.lastEvaluatedAt ?? null;
    const evalTime = rolloutInput.now;
    const storeHolds = [];
    if (lastEvaluatedAt && isIsoTime(evalTime) && Date.parse(evalTime) < Date.parse(lastEvaluatedAt)) {
      storeHolds.push('store:clock_regressed');
    }

    const targetStage = rolloutInput.stage;
    storeHolds.push(...stageOrderHolds(currentState, targetStage));
    if (isStage(targetStage)) {
      storeHolds.push(...predecessorConsistencyHolds({
        currentState,
        rolloutInput,
        targetStage,
        incidents: verifiedIncidents,
      }));
    }

    // Recompute required minimum evaluator version from store floor, explicit pin,
    // package proof, and recovery takeover requirements.
    const { minVersion, holds: versionHolds } = computeRequiredMinEvaluatorVersion({
      currentState,
      rolloutInput,
      explicitMinimumEvaluatorVersion: minimumEvaluatorVersion,
    });
    storeHolds.push(...versionHolds);
    if (evaluatorVersion < minVersion) {
      storeHolds.push('store:evaluator_version_incompatible');
    }

    // Real Phase 8 evaluation inside the serialized lock (re-runs Phase 7 + evaluateRecovery).
    const decision = await evaluateRollout(rolloutInput);
    if (decision.activates !== false) {
      throw new RolloutStoreError('ENFORCEMENT_LOCKED_OFF', 'evaluateRollout returned unexpected activation flag');
    }

    if (expectedCandidateDigest && decision.candidateDigest !== expectedCandidateDigest) {
      storeHolds.push('store:candidate_digest_mismatch');
    }

    // Ensure every recovery input passed into rolloutInput is also summarized cleanly.
    const recoverySummaries = Array.isArray(rolloutInput.recovery)
      ? rolloutInput.recovery.map((entry) => {
        const recDecision = evaluateRecovery(entry?.input);
        return summarizeRecoveryDecision(recDecision, entry?.input?.scope?.boundary);
      })
      : [];

    const dedupedStoreHolds = [...new Set(storeHolds)].sort();
    const eligible = decision.admission === 'eligible' && dedupedStoreHolds.length === 0;
    const nextGeneration = baseGeneration + 1;

    // Never leave contained/rolled_back merely because a re-promotion attempt failed.
    let nextStatus;
    if (eligible) {
      nextStatus = 'prepared';
    } else if (currentState && (currentState.summary.status === 'contained' || currentState.summary.status === 'rolled_back')) {
      nextStatus = currentState.summary.status;
    } else {
      nextStatus = 'held';
    }

    const validStage = isStage(targetStage)
      ? targetStage
      : (currentState?.summary.stage ?? 'S01');
    const summaryStage = (!eligible && currentState && (currentState.summary.status === 'contained' || currentState.summary.status === 'rolled_back'))
      ? currentState.summary.stage
      : validStage;
    const candidateDigest = isHex64(decision.candidateDigest)
      ? decision.candidateDigest
      : (currentState?.summary.candidateDigest ?? ZERO_DIGEST);

    const preparedStages = extractPreparedStages(currentState);
    if (eligible) {
      preparedStages[validStage] = {
        generation: nextGeneration,
        authorizationDigest: rolloutInput.authorization?.recordDigest ?? null,
        candidateDigest,
        envelopeDigest: decision.envelopeDigest,
        activationConfigDigest: decision.activationConfigDigest,
        scopeDigest: decision.scopeDigest,
        decisionDigest: decision.decisionDigest,
        boundaries: Array.isArray(rolloutInput.activation?.boundaries)
          ? [...rolloutInput.activation.boundaries]
          : [],
        instructionVersion: rolloutInput.controls?.instruction?.instructionVersion ?? null,
        preparedAt: evalTime,
        reentry: decision.reentry,
      };
    }

    const journalState = readAndVerifyJournal(paths);
    if (!journalState.valid) {
      throw new RolloutStoreError('CORRUPT_JOURNAL', 'Journal chain failed verification', { errors: journalState.errors });
    }
    const nextSeq = journalState.headSequence + 1;
    // Placeholder digest replaced on journal commit metadata; record journalSequence cleanly.
    const detailsBody = {
      kind: eligible ? 'prepare_stage' : 'prepare_stage_held',
      requiresFutureReleaseDecision: true,
      evaluatorVersion,
      lastEvaluatedAt: isIsoTime(evalTime) ? evalTime : lastEvaluatedAt,
      candidateDigestSource: isHex64(decision.candidateDigest)
        ? 'rollout_decision'
        : (currentState ? 'previous_state' : 'unavailable_zero_fallback'),
      acceptedPolicyDigest: eligible
        ? (rolloutInput.priorAcceptedPolicyDigest ?? null)
        : (currentState?.details?.acceptedPolicyDigest ?? null),
      incidents: verifiedIncidents,
      incidentLedgerDigest: incidentLedgerDigest(verifiedIncidents),
      preparedStages,
      recoveryDecisions: recoverySummaries.length > 0
        ? appendRecoveryDecisions(currentState, recoverySummaries)
        : (currentState?.details?.recoveryDecisions ?? []),
      lastAttempt: {
        targetStage: validStage,
        admission: decision.admission,
        decisionDigest: decision.decisionDigest,
        decisionHolds: decision.holds,
        storeHolds: dedupedStoreHolds,
        reentry: decision.reentry,
      },
      lastRollback: currentState?.details?.lastRollback ?? null,
      preservedCustody: currentState?.details?.preservedCustody ?? null,
      journalSequence: nextSeq,
      enforcementEnabled: false,
    };

    const postState = buildStateRecord({
      generation: nextGeneration,
      stage: summaryStage,
      status: nextStatus,
      candidateDigest,
      minimumEvaluatorVersion: minVersion,
      detailsBody,
    });

    const wal = commitWithWal(paths, {
      operation: eligible ? 'prepare_stage' : 'prepare_stage_held',
      currentState,
      postState,
      metadata: {
        targetStage: validStage,
        admission: decision.admission,
        decisionDigest: decision.decisionDigest,
        storeHolds: dedupedStoreHolds,
      },
    });

    return {
      committed: true,
      admission: eligible ? 'eligible' : 'hold',
      summary: isPlainSummaryOnly(postState),
      decision,
      storeHolds: dedupedStoreHolds,
      journalSequence: wal.sequence,
      journalEntryDigest: wal.entryDigest,
      enforcementEnabled: false,
    };
  });
}

/**
 * Serialized incident containment transaction. Appends an IncidentSuspensionRecord.v1
 * to the immutable ledger, optionally evaluates recoveryInput via real evaluateRecovery,
 * marks status as contained, and preserves all prior history and custody metadata.
 */
export async function recordIncident(options = {}) {
  if (!isObject(options)) {
    throw new RolloutStoreError('INVALID_INPUT', 'recordIncident requires an options object');
  }
  rejectEnforcementToggle(options, 'recordIncident');
  const {
    rootDir,
    expectedGeneration,
    incident,
    containment = null,
    recoveryInput = null,
    evaluatorVersion = 1,
    preservedCustody = null,
    lockTimeoutMs,
  } = options;

  if (!isNonNegInt(evaluatorVersion)) {
    throw new RolloutStoreError('INVALID_EVALUATOR_VERSION', 'evaluatorVersion must be a non-negative safe integer');
  }
  const cleanIncident = validateIncidentRecord(incident);
  const paths = storePaths(rootDir);

  return withStoreLock(paths, { timeoutMs: lockTimeoutMs }, async () => {
    const currentState = readCurrentStateUnlocked(paths);
    if (readPendingIntent(paths) !== null) {
      throw new RolloutStoreError('RECOVERY_REQUIRED', 'Pending transaction intent requires recovery before recording incident');
    }
    const baseGeneration = assertExpectedGeneration(expectedGeneration, currentState);

    const storedIncidents = extractStoredIncidents(currentState);
    if (storedIncidents.some((existing) => existing.incidentId === cleanIncident.incidentId)) {
      throw new RolloutStoreError('DUPLICATE_INCIDENT', `Incident "${cleanIncident.incidentId}" already exists in ledger`);
    }
    const nextIncidents = [...storedIncidents, cleanIncident];
    const nextLedgerDigest = incidentLedgerDigestOf(nextIncidents);

    let recoverySummary = null;
    if (recoveryInput !== null) {
      rejectEnforcementToggle(recoveryInput, 'recoveryInput');
      const recDecision = evaluateRecovery(recoveryInput);
      recoverySummary = summarizeRecoveryDecision(recDecision, recoveryInput?.scope?.boundary);
      if (recDecision.incidentDigest !== incidentDigestOf(cleanIncident)) {
        throw new RolloutStoreError('RECOVERY_INCIDENT_MISMATCH', 'recoveryInput does not answer the recorded incident');
      }
      if (recDecision.incidentLedgerDigest !== nextLedgerDigest) {
        throw new RolloutStoreError('RECOVERY_LEDGER_MISMATCH', 'recoveryInput incidentLedgerDigest does not match updated ledger');
      }
    }

    const preparedStages = extractPreparedStages(currentState);
    for (const [stg, info] of Object.entries(preparedStages)) {
      const boundaryOverlap = Array.isArray(info.boundaries)
        && info.boundaries.includes(cleanIncident.boundaries[0]);
      const instructionMatch = cleanIncident.instructionVersion !== null
        && info.instructionVersion === cleanIncident.instructionVersion;
      if (info.authorizationDigest === cleanIncident.suspendedAuthorizationDigest
        || boundaryOverlap
        || instructionMatch) {
        preparedStages[stg] = {
          ...info,
          suspendedByIncidentIds: [...new Set([...(info.suspendedByIncidentIds ?? []), cleanIncident.incidentId])],
        };
      }
    }

    const journalState = readAndVerifyJournal(paths);
    if (!journalState.valid) {
      throw new RolloutStoreError('CORRUPT_JOURNAL', 'Journal chain failed verification', { errors: journalState.errors });
    }
    const nextGeneration = baseGeneration + 1;
    const stage = currentState?.summary.stage ?? 'S01';
    const candidateDigest = currentState?.summary.candidateDigest ?? cleanIncident.candidateDigest;
    const minVersion = currentState?.summary.minimumEvaluatorVersion ?? 0;

    const detailsBody = {
      kind: 'record_incident',
      requiresFutureReleaseDecision: true,
      evaluatorVersion,
      lastEvaluatedAt: currentState?.details?.lastEvaluatedAt ?? cleanIncident.confirmedAt,
      acceptedPolicyDigest: currentState?.details?.acceptedPolicyDigest ?? null,
      incidents: nextIncidents,
      incidentLedgerDigest: nextLedgerDigest,
      preparedStages,
      recoveryDecisions: recoverySummary
        ? appendRecoveryDecisions(currentState, [recoverySummary])
        : (currentState?.details?.recoveryDecisions ?? []),
      lastIncident: {
        incidentId: cleanIncident.incidentId,
        incidentDigest: incidentDigestOf(cleanIncident),
        trigger: cleanIncident.trigger,
        boundary: cleanIncident.boundaries[0],
        confirmedAt: cleanIncident.confirmedAt,
        containment,
      },
      lastRollback: currentState?.details?.lastRollback ?? null,
      preservedCustody: preservedCustody ?? currentState?.details?.preservedCustody ?? null,
      journalSequence: journalState.headSequence + 1,
      enforcementEnabled: false,
    };

    const postState = buildStateRecord({
      generation: nextGeneration,
      stage,
      status: 'contained',
      candidateDigest,
      minimumEvaluatorVersion: minVersion,
      detailsBody,
    });

    const wal = commitWithWal(paths, {
      operation: 'record_incident',
      currentState,
      postState,
      metadata: {
        incidentId: cleanIncident.incidentId,
        incidentDigest: incidentDigestOf(cleanIncident),
        boundary: cleanIncident.boundaries[0],
      },
    });

    return {
      committed: true,
      summary: isPlainSummaryOnly(postState),
      incidentDigest: incidentDigestOf(cleanIncident),
      incidentLedgerDigest: nextLedgerDigest,
      recoveryDecision: recoverySummary,
      journalSequence: wal.sequence,
      journalEntryDigest: wal.entryDigest,
      enforcementEnabled: false,
    };
  });
}

/**
 * Serialized rollback and drill verification transaction. Requires a stored
 * incident and runs real evaluateRecovery inside the store lock. Never erases
 * incidents, unresolved findings, critique budgets, or custody history.
 */
export async function recordRollback(options = {}) {
  if (!isObject(options)) {
    throw new RolloutStoreError('INVALID_INPUT', 'recordRollback requires an options object');
  }
  rejectEnforcementToggle(options, 'recordRollback');
  const {
    rootDir,
    expectedGeneration,
    incidentId,
    reason,
    recoveryInput,
    drill = null,
    evaluatorVersion = 1,
    now,
    lockTimeoutMs,
  } = options;

  if (!isNonNegInt(evaluatorVersion)) {
    throw new RolloutStoreError('INVALID_EVALUATOR_VERSION', 'evaluatorVersion must be a non-negative safe integer');
  }
  if (!isToken(incidentId)) {
    throw new RolloutStoreError('INVALID_INCIDENT_ID', 'incidentId must be a valid token');
  }
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new RolloutStoreError('INVALID_REASON', 'reason must be a non-empty string');
  }
  if (!isObject(recoveryInput)) {
    throw new RolloutStoreError('RECOVERY_INPUT_REQUIRED', 'recoveryInput is required for recordRollback');
  }
  rejectEnforcementToggle(recoveryInput, 'recoveryInput');
  if (now !== undefined && now !== null && (!isIsoTime(now) || recoveryInput.evaluatedAt !== now)) {
    throw new RolloutStoreError('CLOCK_MISMATCH', 'now must match recoveryInput.evaluatedAt');
  }

  const paths = storePaths(rootDir);
  return withStoreLock(paths, { timeoutMs: lockTimeoutMs }, async () => {
    const currentState = readCurrentStateUnlocked(paths);
    if (!currentState) {
      throw new RolloutStoreError('EMPTY_STORE', 'Cannot record rollback against an empty rollout store');
    }
    if (readPendingIntent(paths) !== null) {
      throw new RolloutStoreError('RECOVERY_REQUIRED', 'Pending transaction intent requires recovery before rollback');
    }
    const baseGeneration = assertExpectedGeneration(expectedGeneration, currentState);

    const storedIncidents = extractStoredIncidents(currentState);
    const targetIncident = storedIncidents.find((inc) => inc.incidentId === incidentId);
    if (!targetIncident) {
      throw new RolloutStoreError('UNKNOWN_INCIDENT', `Incident "${incidentId}" is not in the stored ledger`);
    }
    const ledgerDigest = incidentLedgerDigestOf(storedIncidents);

    // Run real evaluateRecovery inside the lock (no caller-supplied verdict accepted).
    const recDecision = evaluateRecovery(recoveryInput);
    const recSummary = summarizeRecoveryDecision(recDecision, recoveryInput?.scope?.boundary);

    if (recDecision.incidentDigest !== incidentDigestOf(targetIncident)) {
      throw new RolloutStoreError('RECOVERY_INCIDENT_MISMATCH', 'recoveryInput does not evaluate the specified incident');
    }
    if (recDecision.incidentLedgerDigest !== ledgerDigest) {
      throw new RolloutStoreError('RECOVERY_LEDGER_MISMATCH', 'recoveryInput incidentLedgerDigest does not match stored ledger');
    }
    if (recoveryInput?.scope?.boundary !== targetIncident.boundaries[0]) {
      throw new RolloutStoreError('RECOVERY_BOUNDARY_MISMATCH', 'recoveryInput scope.boundary does not match incident boundary');
    }

    const containmentConfirmed = recDecision.containment?.status === 'confirmed';
    // Only a drill evaluated by evaluateRecovery inside recoveryInput.verification.drill counts.
    const hasDrill = isObject(recoveryInput?.verification?.drill);
    const drillPassed = hasDrill
      && !recDecision.reasons.some((r) => r.startsWith('R08:'));

    const rawTakeoverMin = recoveryInput?.takeover?.minSafeEvaluatorVersion;
    const hasTakeoverMin = rawTakeoverMin !== undefined && rawTakeoverMin !== null;
    const parsedTakeoverMin = hasTakeoverMin ? parseMinSafeVersionToken(rawTakeoverMin) : null;
    const minVersionInvalid = hasTakeoverMin && parsedTakeoverMin === null;

    const canMarkRolledBack = containmentConfirmed && drillPassed && !minVersionInvalid;
    const nextStatus = canMarkRolledBack ? 'rolled_back' : 'contained';

    const minVersion = minVersionInvalid
      ? currentState.summary.minimumEvaluatorVersion
      : Math.max(currentState.summary.minimumEvaluatorVersion, parsedTakeoverMin ?? 0);

    const journalState = readAndVerifyJournal(paths);
    if (!journalState.valid) {
      throw new RolloutStoreError('CORRUPT_JOURNAL', 'Journal chain failed verification', { errors: journalState.errors });
    }
    const nextGeneration = baseGeneration + 1;
    const rollbackRecord = {
      incidentId,
      incidentDigest: incidentDigestOf(targetIncident),
      reason: reason.trim().slice(0, 512),
      containmentConfirmed,
      drillRecorded: hasDrill,
      drillPassed,
      reentryEligible: recDecision.admission === 'eligible',
      recoveryDecisionDigest: recDecision.decisionDigest,
      recoveryReasons: minVersionInvalid
        ? [...recDecision.reasons, 'store:invalid_recovery_min_safe_evaluator_version'].sort()
        : recDecision.reasons,
      remainingAtCommitment: recDecision.remainingAtCommitment ?? [],
      recordedAt: recoveryInput.evaluatedAt,
      drillSummary: isObject(drill) ? drill : null,
      requiresRePromotion: true,
    };

    const detailsBody = {
      kind: canMarkRolledBack ? 'rollback_completed' : 'rollback_contained_incomplete',
      requiresFutureReleaseDecision: true,
      evaluatorVersion,
      lastEvaluatedAt: isIsoTime(recoveryInput.evaluatedAt)
        ? recoveryInput.evaluatedAt
        : (currentState.details?.lastEvaluatedAt ?? null),
      acceptedPolicyDigest: currentState.details?.acceptedPolicyDigest ?? null,
      incidents: storedIncidents,
      incidentLedgerDigest: ledgerDigest,
      preparedStages: extractPreparedStages(currentState),
      recoveryDecisions: appendRecoveryDecisions(currentState, [recSummary]),
      lastIncident: currentState.details?.lastIncident ?? null,
      lastRollback: rollbackRecord,
      preservedCustody: currentState.details?.preservedCustody ?? null,
      journalSequence: journalState.headSequence + 1,
      enforcementEnabled: false,
    };

    const postState = buildStateRecord({
      generation: nextGeneration,
      stage: currentState.summary.stage,
      status: nextStatus,
      candidateDigest: currentState.summary.candidateDigest,
      minimumEvaluatorVersion: minVersion,
      detailsBody,
    });

    const wal = commitWithWal(paths, {
      operation: canMarkRolledBack ? 'rollback_completed' : 'rollback_contained_incomplete',
      currentState,
      postState,
      metadata: {
        incidentId,
        containmentConfirmed,
        drillPassed,
        reentryEligible: recDecision.admission === 'eligible',
        recoveryDecisionDigest: recDecision.decisionDigest,
      },
    });

    return {
      committed: true,
      rolledBack: canMarkRolledBack,
      reentryEligible: recDecision.admission === 'eligible',
      summary: isPlainSummaryOnly(postState),
      recoveryDecision: recDecision,
      journalSequence: wal.sequence,
      journalEntryDigest: wal.entryDigest,
      enforcementEnabled: false,
    };
  });
}

function quarantineCorruptState(paths, label) {
  if (!checkExistingDir(paths.quarantineDir, 'quarantine', { required: false })) {
    ensurePrivateDir(paths.quarantineDir, 'quarantine');
  }
  try {
    const stat = lstatSync(paths.statePath);
    assertOwnerAndMode(stat, STATE_FILENAME, { expectDir: false, requirePrivate: true });
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
    const dest = path.join(paths.quarantineDir, `state.${label}.${stamp}.json`);
    renameSync(paths.statePath, dest);
    fsyncDirectory(paths.quarantineDir);
    fsyncDirectory(paths.rolloutDir);
    return path.relative(paths.rolloutDir, dest);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Explicitly recovers orphan temp files, stale locks, torn WAL intents, and
 * (when restoreFromJournal is true) externally corrupted state.json from the
 * verified hash-chained journal while quarantining corrupt bytes.
 */
export async function recoverRolloutStore({
  rootDir,
  restoreFromJournal = false,
  reclaimStaleLock = false,
  lockTimeoutMs,
} = {}) {
  const paths = storePaths(rootDir);
  return withStoreLock(paths, { timeoutMs: lockTimeoutMs, reclaimStaleLock }, async () => {
    const cleanedTemps = [];
    for (const tmpFile of listOrphanTemps(paths)) {
      const stat = lstatSync(tmpFile);
      assertOwnerAndMode(stat, 'orphan temp file', { expectDir: false });
      unlinkSync(tmpFile);
      cleanedTemps.push(path.relative(paths.rolloutDir, tmpFile));
    }
    if (cleanedTemps.length > 0) {
      fsyncDirectory(paths.rolloutDir);
      fsyncDirectory(paths.pendingDir);
      fsyncDirectory(paths.journalDir);
    }

    const journal = readAndVerifyJournal(paths);
    if (!journal.valid) {
      throw new RolloutStoreError('CORRUPT_JOURNAL', 'Journal chain cannot be verified for recovery', { errors: journal.errors });
    }
    const intent = readPendingIntent(paths);
    let currentState = null;
    let stateError = null;
    try {
      currentState = readCurrentStateUnlocked(paths);
    } catch (err) {
      stateError = err;
    }

    if (intent !== null) {
      if (currentState !== null && stateDigest(currentState.raw) === intent.targetStateDigest) {
        unlinkSync(paths.intentPath);
        fsyncDirectory(paths.pendingDir);
        return {
          outcome: 'intent_already_committed',
          cleanedTemps,
          quarantinedState: null,
          summary: isPlainSummaryOnly(currentState.summary),
          enforcementEnabled: false,
        };
      }
      const tail = journal.entries.length > 0 ? journal.entries[journal.entries.length - 1].entry : null;
      if (tail && tail.entryDigest === intent.journalDigest && tail.postStateDigest === intent.targetStateDigest) {
        const quarantinedState = stateError ? quarantineCorruptState(paths, 'torn') : null;
        atomicWriteJson(paths.statePath, tail.postState, STATE_FILENAME, { compact: true, maxBytes: MAX_STATE_BYTES });
        unlinkSync(paths.intentPath);
        fsyncDirectory(paths.pendingDir);
        return {
          outcome: 'replayed_pending_intent',
          cleanedTemps,
          quarantinedState,
          summary: isPlainSummaryOnly(assertValidSummary(tail.postState)),
          enforcementEnabled: false,
        };
      }
      throw new RolloutStoreError(
        'CORRUPT_PENDING_INTENT',
        'Pending transaction intent does not match the verified journal tail',
      );
    }

    const tail = journal.entries.length > 0 ? journal.entries[journal.entries.length - 1].entry : null;
    const stateSeq = currentState?.details?.journalSequence;
    if (currentState !== null && isNonNegInt(stateSeq) && stateSeq > journal.headSequence) {
      throw new RolloutStoreError(
        'JOURNAL_STATE_MISMATCH',
        'state.json journalSequence is ahead of the verified journal head',
      );
    }
    const stateBehindJournal = currentState !== null
      && tail !== null
      && (
        (isNonNegInt(stateSeq) && stateSeq < journal.headSequence)
        || (stateSeq === journal.headSequence && stateDigest(currentState.raw) !== tail.postStateDigest)
      );

    if (stateError || (currentState === null && journal.entries.length > 0) || stateBehindJournal) {
      if (!restoreFromJournal) {
        const message = stateError
          ? stateError.message
          : stateBehindJournal
            ? 'state.json lags behind the verified journal head; pass restoreFromJournal: true to restore'
            : 'state.json is missing while journal entries exist; pass restoreFromJournal: true to restore';
        throw new RolloutStoreError('CORRUPT_STATE', message);
      }
      if (!tail) {
        throw new RolloutStoreError('CORRUPT_STATE', 'No verified journal entry available to restore state.json');
      }
      const quarantineReason = stateError ? 'corrupt' : stateBehindJournal ? 'lagging' : 'missing';
      const quarantinedState = (stateError || stateBehindJournal) ? quarantineCorruptState(paths, quarantineReason) : null;
      atomicWriteJson(paths.statePath, tail.postState, STATE_FILENAME, { compact: true, maxBytes: MAX_STATE_BYTES });
      return {
        outcome: 'restored_from_journal',
        cleanedTemps,
        quarantinedState,
        summary: isPlainSummaryOnly(assertValidSummary(tail.postState)),
        enforcementEnabled: false,
      };
    }

    return {
      outcome: 'clean',
      cleanedTemps,
      quarantinedState: null,
      summary: currentState ? isPlainSummaryOnly(currentState.summary) : null,
      enforcementEnabled: false,
    };
  });
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) throw new RolloutStoreError('CLI_USAGE', 'Missing command (status|prepare|incident|rollback|recover)');
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--restore-from-journal') {
      opts.restoreFromJournal = true;
    } else if (arg === '--reclaim-stale-lock') {
      opts.reclaimStaleLock = true;
    } else if (arg === '--root' || arg === '--input' || arg === '--expected-generation'
      || arg === '--evaluator-version' || arg === '--now') {
      const val = rest[i + 1];
      if (val === undefined) throw new RolloutStoreError('CLI_USAGE', `Missing value for ${arg}`);
      opts[arg.slice(2)] = val;
      i += 1;
    } else {
      throw new RolloutStoreError('CLI_USAGE', `Unknown or disallowed argument "${arg}"`);
    }
  }
  if (!opts.root) throw new RolloutStoreError('CLI_USAGE', '--root <absolute-private-dir> is required');
  return { command, opts };
}

function parseIntArg(raw, flagName) {
  if (raw === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new RolloutStoreError('CLI_USAGE', `${flagName} must be a non-negative integer`);
  }
  const n = Number(raw);
  if (!isNonNegInt(n)) {
    throw new RolloutStoreError('CLI_USAGE', `${flagName} is out of safe integer range`);
  }
  return n;
}

async function runCli(argv) {
  const { command, opts } = parseCliArgs(argv);
  const rootDir = opts.root;
  if (command === 'status') {
    const record = loadRolloutRecord({ rootDir });
    const inspected = inspectRolloutStore({ rootDir });
    process.stdout.write(`${JSON.stringify({
      record,
      exists: inspected.exists,
      journalCount: inspected.journalCount,
      journalValid: inspected.journalValid,
      hasPendingIntent: inspected.pendingIntent !== null,
      orphanTempCount: inspected.orphanTempFiles.length,
      lockPresent: inspected.lockPresent,
      enforcementEnabled: false,
      errors: inspected.errors,
    }, null, 2)}\n`);
    return inspected.errors.length === 0 ? 0 : 1;
  }
  if (command === 'recover') {
    const result = await recoverRolloutStore({
      rootDir,
      restoreFromJournal: Boolean(opts.restoreFromJournal),
      reclaimStaleLock: Boolean(opts.reclaimStaleLock),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  if (!opts.input) {
    throw new RolloutStoreError('CLI_USAGE', `${command} requires --input <json-file>`);
  }
  const inputLoaded = readSecureJsonFile(path.resolve(opts.input), 'cli input', {
    maxBytes: MAX_JOURNAL_BYTES,
    requirePrivate: false,
  });
  rejectEnforcementToggle(inputLoaded.value, 'cli input');
  const expectedGeneration = parseIntArg(opts['expected-generation'], '--expected-generation');
  const evaluatorVersion = parseIntArg(opts['evaluator-version'], '--evaluator-version') ?? 1;

  if (command === 'prepare') {
    const result = await prepareRolloutStage({
      rootDir,
      expectedGeneration,
      evaluatorVersion,
      rolloutInput: inputLoaded.value,
      now: opts.now,
    });
    process.stdout.write(`${JSON.stringify({
      committed: result.committed,
      admission: result.admission,
      summary: result.summary,
      decisionDigest: result.decision.decisionDigest,
      holds: result.decision.holds,
      storeHolds: result.storeHolds,
      journalSequence: result.journalSequence,
      enforcementEnabled: false,
    }, null, 2)}\n`);
    return result.admission === 'eligible' ? 0 : 2;
  }
  if (command === 'incident') {
    const result = await recordIncident({
      rootDir,
      expectedGeneration,
      evaluatorVersion,
      incident: inputLoaded.value.incident,
      containment: inputLoaded.value.containment ?? null,
      recoveryInput: inputLoaded.value.recoveryInput ?? null,
      preservedCustody: inputLoaded.value.preservedCustody ?? null,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  if (command === 'rollback') {
    const result = await recordRollback({
      rootDir,
      expectedGeneration,
      evaluatorVersion,
      incidentId: inputLoaded.value.incidentId,
      reason: inputLoaded.value.reason,
      recoveryInput: inputLoaded.value.recoveryInput,
      drill: inputLoaded.value.drill ?? null,
      now: opts.now,
    });
    process.stdout.write(`${JSON.stringify({
      committed: result.committed,
      rolledBack: result.rolledBack,
      reentryEligible: result.reentryEligible,
      summary: result.summary,
      recoveryDecisionDigest: result.recoveryDecision.decisionDigest,
      journalSequence: result.journalSequence,
      enforcementEnabled: false,
    }, null, 2)}\n`);
    return result.rolledBack ? 0 : 2;
  }
  throw new RolloutStoreError('CLI_USAGE', `Unknown command "${command}"`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      const code = err instanceof RolloutStoreError ? err.code : 'UNEXPECTED_ERROR';
      process.stderr.write(`${JSON.stringify({ error: code, message: err?.message ?? 'failed', enforcementEnabled: false })}\n`);
      process.exitCode = 1;
    });
}
