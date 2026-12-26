import { readFileSync } from "node:fs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideCustomBuild, scriptedBuildGateCurrent, scriptedBuildFixtureInput } from './workflow-policy.mjs';

const base = { ...scriptedBuildFixtureInput, contract: 'build-preflight', triggered: true, authorized: true,
  mode: 'strict-final', statePacketCurrent: true, strictBaselineCurrent: true, helperReady: true, guardReady: true };
test('unrecorded, stale and boolean-only pre-build checks are held by workflow routing', () => {
  for (const change of [{ scriptedGate: undefined }, { scriptedGate: true }, { sourceCommit: 'c'.repeat(40) },
    { planSha256: 'd'.repeat(64) }, { scriptedGate: { ...base.scriptedGate, fullChainPassed: false } }]) {
    assert.equal(decideCustomBuild({ ...base, ...change }).exitProof, 'scripted-build-gate-gap');
  }
  assert.equal(scriptedBuildGateCurrent(base), true);
});
const acp = { ...base, scriptedGate: { ...base.scriptedGate, acpEnabled: true } };
test('ACP builds retain source and package checks without per-model admission records', () => {
  assert.equal(scriptedBuildGateCurrent(acp), true);
  assert.equal(scriptedBuildGateCurrent({ ...acp, scriptedGate: { ...acp.scriptedGate, signedInputVerified: false } }), false);
});
test('packaging still requires the scripted preflight and an explicit feature state', () => {
  const input = { contract: 'build-package', triggered: true, authorized: true, mode: 'strict-final',
    preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: 'installable-package', sourceCleanCommitted: true };
  assert.equal(decideCustomBuild(input).exitProof, 'scripted-build-gate-gap');
  assert.equal(scriptedBuildGateCurrent({ ...base, scriptedGate: { ...base.scriptedGate, acpEnabled: undefined } }), false);
});

function assertWorkflowOrder(source, steps) {
  let previous = -1;
  for (const step of steps) {
    const position = source.indexOf(step);
    assert.ok(position > previous, `Missing or out-of-order workflow step: ${step.trim()}`);
    previous = position;
  }
}

test('maintainer plans register artifact proof against the selected prebuilt CLI', () => {
  const workflow = readFileSync(new URL('./build-workflow.mjs', import.meta.url), 'utf8');
  assertWorkflowOrder(workflow, [
    '\n    const helpers = captureHelpers(repository, prebuiltRoot, enabled);',
    "\n    const cliArtifactEvidence = captureCliArtifactEvidence(repository, helpers.find(row => row.id === 'structured-decisions'));",
    '\n      helpers, cliArtifactEvidence, packageVersion: version,',
    "\n    writeNew(path.join(root, 'plan.json'), plan);",
  ]);
});

test('maintainer handoff consumes CLI artifact proof after package verification', () => {
  const workflow = readFileSync(new URL('./build-workflow.mjs', import.meta.url), 'utf8');
  const handoff = /^  \} else if \(command === 'handoff'\) \{\n([\s\S]*?)^  \} else if \(command === 'installed-check'\)/m.exec(workflow)?.[1];
  assert.ok(handoff);
  assertWorkflowOrder(handoff, [
    "checkpoint(plan, 'finalization');",
    "const verified = checkpoint(plan, 'verification');",
    "\n    if (verified.packageSha256 !== fileHash(plan.deb)) throw Error('BUILD_PACKAGE_CHANGED');",
    '\n    const cleanup = reclaimBuildScratch(plan,',
    "\n    const cliArtifacts = reclaimCliArtifacts(repository, plan.helpers.find(row => row.id === 'structured-decisions'),\n" +
      '      plan.cliArtifactEvidence);',
    '\n      sourceCommit: plan.pin.commit, ...cleanup, cliArtifacts });',
    '\n    const nextBuild = nextBuildCapacity(plan);',
  ]);
});

test('background builds request visibility only for interactive sudo authentication', () => {
  for (const mirror of ['.codex', '.claude', '.agents']) {
    const root = new URL('../' + mirror + '/skills/codex-desktop-custom-build/', import.meta.url);
    const policy = readFileSync(new URL('references/scripted-build-checkpoints.md', root), 'utf8');
    const gate = policy.split('## Integrated terminal gate')[1].split('## Inputs')[0];
    assert.match(gate, /activate: false/);
    assert.match(gate, /No foreground chat is required/);
    assert.match(gate, /interactive sudo authentication, only then request/);
    assert.match(gate, /BUILD_TERMINAL_READY/);
    assert.match(readFileSync(new URL('SKILL.md', root), 'utf8'), /activate: false/);
  }
});
