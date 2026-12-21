// Focused unit tests for the minimal run-rollout-tests.mjs runner.
// Uses injected fakes only; never executes Apport or rollout tests.

import assert from 'node:assert/strict';
import os from 'node:os';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  ALLOWED_SCOPES,
  DEFAULT_SLOT_SCRIPT,
  TEST_RUNNER_FLAGS,
  buildSlotCommand,
  parseArgs,
  runRolloutTests,
  selectNodeFlags,
} from './run-rollout-tests.mjs';

const FAKE_NODE = '/fake/node';
const alwaysOk = () => true;

function makeSink() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

describe('run-rollout-tests', () => {
  it('applies --jitless only on linux/x64 when scope includes rollout', () => {
    assert.deepEqual(selectNodeFlags({ scopes: ['rollout'], platform: 'linux', arch: 'x64' }), ['--jitless']);
    assert.deepEqual(selectNodeFlags({ scopes: ['rollout', 'rollout-store', 'recovery'], platform: 'linux', arch: 'x64' }), ['--jitless']);
    assert.deepEqual(selectNodeFlags({ scopes: ['rollout-store', 'recovery'], platform: 'linux', arch: 'x64' }), []);
    assert.deepEqual(selectNodeFlags({ scopes: ['rollout'], platform: 'linux', arch: 'arm64' }), []);
    assert.deepEqual(selectNodeFlags({ scopes: ['rollout'], platform: 'darwin', arch: 'x64' }), []);
  });

  it('enforces explicit safe scope allowlist and rejects overrides, retries, skips, or extra flags', () => {
    assert.deepEqual(parseArgs([]), { scopes: ['rollout'], files: [ALLOWED_SCOPES.rollout], dryRun: false });
    const combo = parseArgs(['--scope', 'rollout', 'rollout-store', 'recovery', 'rollout']);
    assert.deepEqual(combo.scopes, ['rollout', 'rollout-store', 'recovery']);
    assert.deepEqual(combo.files, [
      ALLOWED_SCOPES.rollout,
      ALLOWED_SCOPES['rollout-store'],
      ALLOWED_SCOPES.recovery,
    ]);

    assert.throws(() => parseArgs(['linux-features/acp-task-ui/host-council-policy.test.mjs']), (e) => e.code === 'INVALID_SCOPE');
    assert.throws(() => parseArgs(['--node', '/other/node']), (e) => e.code === 'CLI_USAGE');
    assert.throws(() => parseArgs(['--retry']), (e) => e.code === 'CLI_USAGE');
    assert.throws(() => parseArgs(['--test-name-pattern=foo']), (e) => e.code === 'CLI_USAGE');
    assert.throws(() => parseArgs(['--test-skip-pattern=foo']), (e) => e.code === 'CLI_USAGE');
    assert.throws(() => parseArgs(['--no-maglev']), (e) => e.code === 'CLI_USAGE');

    const cmd = buildSlotCommand({ execPath: FAKE_NODE, nodeFlags: ['--jitless'], files: combo.files });
    assert.equal(cmd.command, DEFAULT_SLOT_SCRIPT);
    assert.deepEqual(cmd.args, [FAKE_NODE, '--jitless', ...TEST_RUNNER_FLAGS, ...combo.files]);
  });

  it('emits driver/flags readback and propagates exit codes and signals verbatim with zero retries', async () => {
    let calls = 0;
    const err1 = makeSink();
    const code1 = await runRolloutTests({
      argv: ['rollout', 'rollout-store', 'recovery'],
      execPath: FAKE_NODE,
      version: 'v24.18.0',
      v8: '13.6.233.17-node.50',
      platform: 'linux',
      arch: 'x64',
      checkSlot: alwaysOk,
      stderr: err1.stream,
      stdout: makeSink().stream,
      spawnSlot: async (command, args) => {
        calls += 1;
        assert.equal(command, DEFAULT_SLOT_SCRIPT);
        assert.deepEqual(args, [
          FAKE_NODE,
          '--jitless',
          ...TEST_RUNNER_FLAGS,
          ALLOWED_SCOPES.rollout,
          ALLOWED_SCOPES['rollout-store'],
          ALLOWED_SCOPES.recovery,
        ]);
        return { status: 1, signal: null, error: null };
      },
    });
    assert.equal(code1, 1);
    assert.equal(calls, 1);
    const readback = JSON.parse(err1.text().trim());
    assert.equal(readback.event, 'rollout_test_driver');
    assert.equal(readback.driver, FAKE_NODE);
    assert.equal(readback.version, 'v24.18.0');
    assert.deepEqual(readback.nodeFlags, ['--jitless']);
    assert.equal(readback.retries, 0);

    let sigCalls = 0;
    const err2 = makeSink();
    const code2 = await runRolloutTests({
      argv: [],
      execPath: FAKE_NODE,
      version: 'v24.24.0',
      v8: '13.6.233.17-node.66',
      platform: 'linux',
      arch: 'x64',
      checkSlot: alwaysOk,
      stderr: err2.stream,
      stdout: makeSink().stream,
      spawnSlot: async () => {
        sigCalls += 1;
        return { status: null, signal: 'SIGSEGV', error: null };
      },
    });
    assert.equal(code2, 128 + os.constants.signals.SIGSEGV);
    assert.equal(sigCalls, 1);
    const lines = err2.text().trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[1].event, 'rollout_test_signal');
    assert.equal(lines[1].signal, 'SIGSEGV');
    assert.equal(lines[1].version, 'v24.24.0');
    assert.deepEqual(lines[1].nodeFlags, ['--jitless']);

    let dryCalls = 0;
    const out3 = makeSink();
    const code3 = await runRolloutTests({
      argv: ['--dry-run', 'rollout-store'],
      execPath: FAKE_NODE,
      version: 'v24.18.0',
      v8: '13.6.233.17-node.50',
      platform: 'linux',
      arch: 'x64',
      checkSlot: alwaysOk,
      stderr: makeSink().stream,
      stdout: out3.stream,
      spawnSlot: async () => {
        dryCalls += 1;
        return { status: 0, signal: null, error: null };
      },
    });
    assert.equal(code3, 0);
    assert.equal(dryCalls, 0);
    const dryPlan = JSON.parse(out3.text().trim());
    assert.deepEqual(dryPlan.nodeFlags, []);
    assert.deepEqual(dryPlan.scopes, ['rollout-store']);
  });
});
