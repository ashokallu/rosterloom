#!/usr/bin/env node
// Minimal zero-dependency runner for Phase 8 / M3 rollout tests.
// Uses process.execPath directly (no version guessing, override, or fallback).
// On linux/x64, applies --jitless via CLI only when the declared scope includes
// `rollout` (mitigates the observed unattributed SIGSEGV on both v24.18.0 and
// bundled v24.24.0; slower, no proven root cause).
//
// Runs only the explicit safe scope allowlist through scripts/ci/acp-test-slot.sh,
// prints transparent driver/version/flags readback, preserves exact exit and
// signal status, and never retries or skips tests. Direct `node --test` remains
// unchanged and exposed for forensic reproduction.

import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '../..');
export const DEFAULT_SLOT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci', 'acp-test-slot.sh');

export const ALLOWED_SCOPES = Object.freeze({
  rollout: 'scripts/council-qualification/rollout.test.mjs',
  'rollout-store': 'scripts/council-qualification/rollout-store.test.mjs',
  recovery: 'scripts/council-qualification/recovery.test.mjs',
});

export const DEFAULT_SCOPES = Object.freeze(['rollout']);
export const TEST_RUNNER_FLAGS = Object.freeze([
  '--test',
  '--test-concurrency=1',
  '--test-timeout=600000',
  '--test-reporter=tap',
]);

export const MITIGATION_NOTE = 'Both Node v24.18.0 and bundled v24.24.0 hit SIGSEGV in rollout.test.mjs; linux/x64 --jitless is an observed CLI-only mitigation (slower, no proven root cause).';

export class RolloutRunnerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RolloutRunnerError';
    this.code = code;
  }
}

export function resolveScopes(requestedScopes) {
  const input = (!requestedScopes || requestedScopes.length === 0)
    ? DEFAULT_SCOPES
    : requestedScopes;
  const deduped = [];
  const seen = new Set();
  for (const scope of input) {
    if (typeof scope !== 'string' || !Object.hasOwn(ALLOWED_SCOPES, scope)) {
      throw new RolloutRunnerError(
        'INVALID_SCOPE',
        `Unknown or disallowed scope "${String(scope)}". Allowed scopes: ${Object.keys(ALLOWED_SCOPES).join(', ')}.`,
      );
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope);
    }
  }
  return Object.freeze({
    scopes: Object.freeze(deduped),
    files: Object.freeze(deduped.map((scope) => ALLOWED_SCOPES[scope])),
  });
}

export function parseArgs(argv) {
  const requestedScopes = [];
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--scope') {
      const val = argv[i + 1];
      if (val === undefined || val === '') {
        throw new RolloutRunnerError('CLI_USAGE', 'Missing value for --scope');
      }
      requestedScopes.push(val);
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new RolloutRunnerError(
        'CLI_USAGE',
        `Unknown or disallowed option "${arg}". Only --scope <name> and --dry-run are accepted.`,
      );
    } else {
      requestedScopes.push(arg);
    }
  }

  const { scopes, files } = resolveScopes(requestedScopes);
  return { scopes, files, dryRun };
}

export function selectNodeFlags({
  scopes,
  platform = process.platform,
  arch = process.arch,
}) {
  return platform === 'linux' && arch === 'x64' && scopes.includes('rollout')
    ? Object.freeze(['--jitless'])
    : Object.freeze([]);
}

export function buildSlotCommand({
  execPath = process.execPath,
  nodeFlags,
  files,
  slotScript = DEFAULT_SLOT_SCRIPT,
}) {
  return Object.freeze({
    command: slotScript,
    args: Object.freeze([
      execPath,
      ...nodeFlags,
      ...TEST_RUNNER_FLAGS,
      ...files,
    ]),
  });
}

export function signalExitCode(signal) {
  const num = signal ? os.constants.signals[signal] : undefined;
  return Number.isInteger(num) ? 128 + num : 1;
}

function defaultCheckSlot(slotScript) {
  try {
    if (!path.isAbsolute(slotScript) || !statSync(slotScript).isFile()) return false;
    accessSync(slotScript, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSpawnSlot(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    });
    child.on('error', (err) => resolve({ status: null, signal: null, error: err }));
    child.on('close', (status, signal) => resolve({ status, signal, error: null }));
  });
}

export async function runRolloutTests({
  argv = [],
  slotScript = DEFAULT_SLOT_SCRIPT,
  execPath = process.execPath,
  version = process.version,
  v8 = process.versions.v8,
  platform = process.platform,
  arch = process.arch,
  checkSlot = defaultCheckSlot,
  spawnSlot = defaultSpawnSlot,
  stderr = process.stderr,
  stdout = process.stdout,
} = {}) {
  const { scopes, files, dryRun } = parseArgs(argv);
  if (!checkSlot(slotScript)) {
    throw new RolloutRunnerError(
      'SLOT_WRAPPER_UNAVAILABLE',
      `Required slot wrapper "${slotScript}" is missing or not executable.`,
    );
  }

  const nodeFlags = selectNodeFlags({ scopes, platform, arch });
  const { command, args } = buildSlotCommand({ execPath, nodeFlags, files, slotScript });
  const readback = {
    event: 'rollout_test_driver',
    driver: execPath,
    version,
    v8,
    platform,
    arch,
    nodeFlags,
    testFlags: TEST_RUNNER_FLAGS,
    scopes,
    files,
    slotWrapper: path.relative(REPO_ROOT, slotScript) || slotScript,
    retries: 0,
    note: MITIGATION_NOTE,
  };

  if (dryRun) {
    stdout.write(`${JSON.stringify({ ...readback, command, args })}\n`);
    return 0;
  }

  stderr.write(`${JSON.stringify(readback)}\n`);
  const outcome = await spawnSlot(command, args);
  if (outcome.error) {
    stderr.write(`${JSON.stringify({
      event: 'rollout_test_spawn_error',
      code: outcome.error.code ?? 'spawn_error',
      driver: execPath,
      version,
      nodeFlags,
      scopes,
    })}\n`);
    return 1;
  }
  if (outcome.signal) {
    stderr.write(`${JSON.stringify({
      event: 'rollout_test_signal',
      signal: outcome.signal,
      driver: execPath,
      version,
      v8,
      nodeFlags,
      scopes,
      files,
    })}\n`);
    return signalExitCode(outcome.signal);
  }
  return Number.isInteger(outcome.status) ? outcome.status : 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runRolloutTests({ argv: process.argv.slice(2) })
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      const code = err instanceof RolloutRunnerError ? err.code : 'UNEXPECTED_ERROR';
      process.stderr.write(`${JSON.stringify({
        event: 'rollout_test_runner_error',
        code,
        message: err?.message ?? 'failed',
      })}\n`);
      process.exitCode = 2;
    });
}
