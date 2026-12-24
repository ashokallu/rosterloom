"use strict";

// Controlled integrated regression for Phase 5A <-> 5B host wiring
// (MiMo-51 lines 43-46, Design-04 §4, §7 steps 3-6).
// Uses real host-evidence-policy.mjs, host-workspace-trust.mjs, and
// host-council-view.mjs adapters with synthetic stored records only.
// No ACP startup, no provider calls, no live activation.
// Main owns serialized execution of this suite.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as evidencePolicyMod from "./host-evidence-policy.mjs";
import {
  AUTHZ_INVALIDATION_MESSAGE_TYPE,
  acceptSnapshot,
  buildStoredCouncilFacts,
  createEvidencePolicyAdapter,
  createStoredCouncilActivityView,
  createStoredCouncilFactsAdapter,
  createWorkspaceTrustAdapter,
} from "./host-council-view.mjs";
import {
  canonicalProjectRootKey,
  createWorkspaceTrustStore,
  opaqueRootHandle,
} from "./host-workspace-trust.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const rootA = Object.freeze({ dev: 41, ino: 410, mount: "/work/project-a" });
const rootB = Object.freeze({ dev: 41, ino: 420, mount: "/work/project-b" });
const keyA = canonicalProjectRootKey(rootA);
const keyB = canonicalProjectRootKey(rootB);

test("integrated: real stored facts + 5A trust/evidence show authorized dimensions, then invalidate cleanly on revoke", async () => {
  const trustStore = createWorkspaceTrustStore();
  trustStore.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  trustStore.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });

  let projector = null;
  const workspaceTrust = createWorkspaceTrustAdapter({
    trustStore,
    onInvalidated: () => projector?.advanceAuthzGeneration(),
  });
  const evidencePolicy = createEvidencePolicyAdapter(evidencePolicyMod);
  let loadCalled = false;
  const readStoredFacts = createStoredCouncilFactsAdapter({
    readActivity: async ({ conversationId }) => ({
      ok: true,
      json: {
        storedOnly: true,
        children: [
          { childId: "c1", parentTaskId: conversationId, status: "running", label: "Workhorse", usageUsd: 0.12 },
          { childId: "c2", parentTaskId: conversationId, status: "uncertain", label: "Critic", usageUsd: 0.08, worktree: { lifecycleState: "invalid" }, worktreeVerification: "unavailable" },
        ],
      },
    }),
    readCouncilWorkflow: async () => ({
      version: 3,
      selection: "selected",
      state: "active",
      held: false,
      enabledRoles: ["Workhorse", "Critic"],
      mainExecutionRoles: ["architect"],
      selfReview: true,
    }),
    getAcpEnabled: () => false,
  });

  projector = createStoredCouncilActivityView({
    readStoredFacts,
    evidencePolicy,
    workspaceTrust,
    now: () => 1700000000000,
  });

  const viewerA = { principalDigest: "a1b2c3d4e5f67890", authorizedProjects: [keyA] };
  const before = await projector.readStoredView({ conversationId: "conv-1", taskId: "task-1", viewerContext: viewerA });
  assert.equal(before.ok, true);
  assert.equal(loadCalled, false);

  // Authorized root sees trusted state and opaque handle:epoch ONLY (never raw path or rootB).
  assert.equal(before.json.binding.trustState, "trusted");
  assert.deepEqual(before.json.binding.authorizedTrustEpochs, [`${opaqueRootHandle(keyA)}:1`]);
  assert.equal(JSON.stringify(before.json.binding).includes("/work/project-a"), false);
  assert.equal(JSON.stringify(before.json.binding).includes(opaqueRootHandle(keyB)), false);

  // Real stored facts populate honest observational dimensions without fabricating missing derivations.
  assert.equal(before.json.availability.enabledCount, 2);
  assert.deepEqual(before.json.availability.roles, ["Workhorse", "Critic"]);
  assert.equal(before.json.availability.acpEnabled, false);
  assert.equal(before.json.availability.eligibilityState, "observational");
  assert.equal(before.json.assignments.roles.some(r => r.role === "architect" && r.ownerType === "main_explicit" && r.selfReviewFlag === true), true);
  const storedRunning = before.json.assignments.roles.find(r =>
    r.recorded && r.ownerType === "external" && r.role === "Unassigned" && r.status === "running");
  assert.ok(storedRunning);
  assert.equal(storedRunning.displayState, "saved");
  assert.equal(storedRunning.live, false);
  assert.equal(before.json.progress.active, 0);
  assert.equal(before.json.progress.uncertain, 1);
  assert.equal(before.json.operationalUsage.presence, "unavailable");
  assert.equal(before.json.holds.list.length, 1);
  assert.equal(before.json.duties.presence, "unavailable");
  assert.equal(before.json.diversity.presence, "unavailable");
  assert.equal(before.json.critiqueAccounting.presence, "unavailable");
  assert.equal(before.json.binding.sourceCapabilities.dutyDerivation, "unavailable");

  // Hold an opaque invalidation subscription, then revoke rootA via Phase 5A trust store.
  const signals = [];
  const subPromise = new Promise(resolve => {
    const unsub = projector.subscribeInvalidation(signal => {
      unsub();
      signals.push(signal);
      resolve(signal);
    });
  });

  const beforeGen = before.json.binding.authzGeneration;
  const revoked = trustStore.revoke({ projectRootCanonical: rootA, reason: "owner_revoked" });
  assert.equal(revoked.ok, true);
  const signal = await subPromise;
  assert.deepEqual(Object.keys(signal).sort(), ["authzGeneration", "type"]);
  assert.equal(signal.type, AUTHZ_INVALIDATION_MESSAGE_TYPE);
  assert.ok(signal.authzGeneration > beforeGen);

  // Post-revocation read reflects revoked trust and newer authzGeneration.
  const after = await projector.readStoredView({ conversationId: "conv-1", taskId: "task-1", viewerContext: viewerA });
  assert.equal(after.ok, true);
  assert.equal(after.json.binding.trustState, "revoked");
  assert.ok(after.json.binding.authzGeneration > beforeGen);

  // Stale pre-revocation snapshot and mismatched viewer are rejected once client advances minAcceptedAuthzGeneration.
  const clientState = {
    minAcceptedAuthzGeneration: after.json.binding.authzGeneration,
    authzGeneration: after.json.binding.authzGeneration,
    highestSnapshotRevision: 0,
    expectedTaskId: "task-1",
    expectedViewerDigest: viewerA.principalDigest,
  };
  assert.equal(acceptSnapshot(before.json, clientState), false);
  assert.equal(acceptSnapshot(after.json, clientState), true);
  assert.equal(acceptSnapshot({ binding: { ...after.json.binding, viewerPrincipalDigest: "ffffffffffffffff" } }, clientState), false);

  // Unreadable trust store fails closed to unavailable with zero epochs.
  trustStore.setReadable(false);
  const down = await projector.readStoredView({ conversationId: "conv-1", taskId: "task-1", viewerContext: viewerA });
  assert.equal(down.ok, true);
  assert.equal(down.json.binding.trustState, "unavailable");
  assert.deepEqual(down.json.binding.authorizedTrustEpochs, []);

  workspaceTrust.dispose();
});

test("integrated: G02 evidence adapter redacts secrets, holds unclassified, and refuses prohibited cross-project items", () => {
  const adapter = createEvidencePolicyAdapter(evidencePolicyMod);
  const viewer = { principalDigest: "a1b2c3d4e5f67890", authorizedProjects: [keyA] };

  assert.equal(adapter.filter(viewer, "availability.roles", "Workhorse"), "Workhorse");
  assert.equal(adapter.filter(viewer, "assignments.reason", "Bearer abcdefghij123456"), "redacted");
  assert.equal(adapter.filter(viewer, "assignments.reason", "/home/example/tmp/worktrees/ct_0123456789abcdef0123/x.js"), "redacted");

  // G02.a:unclassified held.
  assert.equal(adapter.filter(viewer, "holds.summary", { evidenceId: "e-unk", allowedAudiences: [keyA], summary: "note" }), "redacted");

  // G02.b:prohibited refused (cross-project rootB item not permitted for viewer authorized only for rootA).
  assert.equal(adapter.filter(viewer, "holds.summary", {
    evidenceId: "e-b",
    sensitivity: "restricted",
    sourceProjectCanonical: keyB,
    allowedAudiences: ["owner"],
    permittedTransports: ["ui_projection"],
    redactedSummary: "private finding",
  }), "redacted");

  // Permitted display evidence passes with redacted safe summary.
  assert.equal(adapter.filter(viewer, "holds.summary", {
    evidenceId: "e-a",
    sensitivity: "internal",
    sourceProjectCanonical: keyA,
    allowedAudiences: [`project:${keyA}`],
    permittedTransports: ["ui_projection"],
    redactedSummary: "safe project note",
  }), "safe project note");
});

test("integrated: buildStoredCouncilFacts and adapter fail closed when activity reader throws", async () => {
  const adapter = createStoredCouncilFactsAdapter({
    readActivity: async () => { throw new Error("disk-io-failed"); },
    getAcpEnabled: () => false,
  });
  const facts = await adapter({ conversationId: "conv-1", taskId: "task-1", viewer: { principalDigest: "a1b2c3d4e5f67890", authorizedProjects: [] } });
  assert.equal(facts.progress, null);
  assert.equal(facts.operationalUsage, null);
  assert.equal(facts.duties, null);
  assert.equal(facts.availability.acpEnabled, false);
  assert.equal(buildStoredCouncilFacts({ children: null, councilWorkflow: null }).sourceCapabilities.dutyDerivation, "unavailable");

  // Cold projector with missing facts, missing evidence policy, and missing trust store fails closed.
  const coldProjector = createStoredCouncilActivityView({ readStoredFacts: null, evidencePolicy: null, workspaceTrust: null });
  const coldView = await coldProjector.readStoredView({
    conversationId: "conv-cold",
    viewerContext: { principalDigest: "a1b2c3d4e5f67890", authorizedProjects: [] },
  });
  assert.equal(coldView.ok, true);
  assert.equal(coldView.json.binding.trustState, "unavailable");
  assert.deepEqual(coldView.json.binding.authorizedTrustEpochs, []);
  assert.equal(coldView.json.duties.presence, "unavailable");
  assert.equal(coldView.json.progress.presence, "unavailable");
  assert.equal(coldView.json.binding.sourceCapabilities.dutyDerivation, "unavailable");

  // Missing evidence policy still redacts private strings (never collapses to null).
  const deniedProjector = createStoredCouncilActivityView({
    readStoredFacts: async () => ({
      custody: { presence: "none", claimState: "dirty_work", dirtyCustodyHolder: "~/.config/private-value", attributionClass: "retained", releasePath: null },
    }),
    evidencePolicy: null,
    workspaceTrust: null,
  });
  const deniedView = await deniedProjector.readStoredView({
    conversationId: "conv-denied",
    viewerContext: { principalDigest: "a1b2c3d4e5f67890", authorizedProjects: [] },
  });
  assert.equal(deniedView.ok, true);
  assert.equal(deniedView.json.custody.dirtyCustodyHolder, "redacted");
  assert.equal(deniedView.json.custody.claimState, "dirty_work");
});

test("main bridge wires 5A modules + stored facts adapter + revocation without calling load(), and modules are registered", () => {
  const mainBridge = readFileSync(path.join(here, "host-main-bridge.js"), "utf8");
  const start = mainBridge.indexOf("async function createStoredCouncilView(){");
  const end = mainBridge.indexOf("function loadStoredCouncilView(){", start);
  assert.ok(start > 0 && end > start);
  const fnSlice = mainBridge.slice(start, end);

  assert.match(fnSlice, /EVIDENCE_POLICY_MODULE/);
  assert.match(fnSlice, /WORKSPACE_TRUST_MODULE/);
  assert.match(fnSlice, /createEvidencePolicyAdapter/);
  assert.match(fnSlice, /createWorkspaceTrustAdapter/);
  assert.match(fnSlice, /createStoredCouncilFactsAdapter/);
  assert.match(fnSlice, /loadStoredActivity\(\)/);
  assert.match(fnSlice, /__codexLinuxAcpCouncilAuthzInvalidateV1/);
  assert.equal(fnSlice.includes("await load()"), false);
  assert.equal(fnSlice.includes("load()"), false);

  const featureJson = JSON.parse(readFileSync(path.join(here, "feature.json"), "utf8"));
  const sources = new Set((featureJson.resources || []).map(r => r.source));
  assert.ok(sources.has("host-council-view.mjs"));
  assert.ok(sources.has("renderer/council-activity-view.js"));
  assert.ok(readFileSync(path.join(here, "host-codex-runtime.mjs"), "utf8").includes('"host-council-view.mjs"'));
  assert.ok(readFileSync(path.join(here, "host-deepseek-runtime.mjs"), "utf8").includes('"host-council-view.mjs"'));
});

test("stored sessions never supply task descriptions or fabricated call totals", () => {
  const children = Array.from({ length: 55 }, (_, index) => ({
    label: "private assignment description",
    currentPurpose: "private fallback",
    status: index ? "cancelled" : "completed",
    council: { assignments: [{ current: true, role: "workhorse" }] },
    modelId: "Example Model"
  }));
  const facts = buildStoredCouncilFacts({ children, acpEnabled: false });
  assert.equal(facts.progress.active, 0);
  assert.equal(facts.progress.settled, 55);
  assert.equal(facts.assignments.roles.length, 55);
  assert.ok(facts.assignments.roles.every(row => row.recorded && row.role === "workhorse" && row.model === "Example Model"));
  assert.ok(!JSON.stringify(facts).includes("private"));
  assert.equal(facts.operationalUsage, null);
});
