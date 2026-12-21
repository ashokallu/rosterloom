// The trusted bridge must accept and preserve the new stored fields.
//
// The bridge validates the Council activity view envelope and hands the
// snapshot to the renderer. The stored status and the measurements must
// survive that hop unchanged, or the surface can never show them.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { rendererBridgeSource } from "./host-renderer-bridge.js";

function installBridge(post) {
  const source = rendererBridgeSource({
    requestAsset: "request-fixture.js", requestExportName: "createHostRequest",
    requestModuleId: "request-fixture-module", requestChunkId: 0, requireName: "__fixtureRequire",
  });
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => ({ unref() {} }), clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
  };
  sandbox.__fixtureRequire = () => ({
    createHostRequest: (route, options) => Promise.resolve(post(route, options.params)),
  });
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  return sandbox.__codexLinuxAcpTaskUiBridge;
}

test("the bridge keeps the stored status and the measurements", async () => {
  const snapshot = {
    schema: "CouncilActivityView.v1", version: 1, conversationId: "fixture-task", taskId: "fixture-task",
    binding: { taskId: "fixture-task", viewerPrincipalDigest: "preview000000001", snapshotRevision: 3,
      authzGeneration: 1, authorizedTrustEpochs: ["epoch-1"], trustState: "trusted", generatedAt: 1760000000000,
      sourceCapabilities: { dutyDerivation: "none", diversityCatalog: "none", roundAccounting: "none", completionAuthority: "none" } },
    availability: { presence: "none", enabledCount: 1, roles: ["Workhorse"], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: [] },
    assignments: { presence: "none", roles: [{
      role: "workhorse", ownerType: "external", selfReviewFlag: false, recorded: true,
      model: "minimax/MiniMax-M3.1-Flash", status: "running", reason: "recorded",
      telemetry: { presence: "none", inputTokens: 18432, outputTokens: 6144, cacheReadTokens: 131072,
        meanTokensPerSecond: 62.5, requestCount: 9 },
    }] },
    progress: { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 1, reconciling: 0, settled: 0, uncertain: 0 },
    coverage: { presence: "none", subjects: [] },
    diversity: { presence: "unavailable", state: "unknown_family", catalogBasis: null, correlatedBlindSpotNote: null },
    critiqueAccounting: { presence: "unavailable" },
    operationalUsage: { presence: "none", callsActual: 0, callsReserved: 0, callsUncertain: 0, spendActual: null, spendBounded: null, spendUncertain: null },
    holds: { presence: "none", list: [] },
    completion: { state: "open", qualifiers: [] },
    custody: { presence: "unavailable", claimState: null, dirtyCustodyHolder: null, attributionClass: null, releasePath: null },
    quiet: { inlineQuiet: false, reason: "council-state" },
  };
  const bridge = installBridge(() => ({ ok: true, json: snapshot }));
  const value = await bridge.readCouncilActivityView({ conversationId: "fixture-task" });
  assert.equal(value.error, undefined);
  const row = value.assignments.roles[0];
  assert.equal(row.status, "running");
  assert.equal(row.telemetry.inputTokens, 18432);
  assert.equal(row.telemetry.outputTokens, 6144);
  assert.equal(row.telemetry.cacheReadTokens, 131072);
  assert.equal(row.telemetry.meanTokensPerSecond, 62.5);
  assert.equal(row.telemetry.requestCount, 9);
});

test("the bridge still refuses a view it cannot confirm", async () => {
  const bridge = installBridge(() => ({ ok: true, json: { schema: "CouncilActivityView.v1" } }));
  const refused = await bridge.readCouncilActivityView({ conversationId: "fixture-task" });
  assert.match(refused.error, /did not confirm the council activity view/);
});
