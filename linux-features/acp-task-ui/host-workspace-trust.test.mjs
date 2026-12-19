import assert from "node:assert/strict";
import test from "node:test";
import {
  WORKSPACE_TRUST_CODES,
  buildOpaqueInvalidationEvent,
  canonicalProjectRootKey,
  createWorkspaceTrustStore,
  isRouteApprovalShape,
  isWorkspaceTrusted,
  opaqueRootHandle,
  resolveWorkspaceTrust,
} from "./host-workspace-trust.mjs";

const rootA = Object.freeze({ dev: 101, ino: 202, mount: "/work/project-a" });
const rootB = Object.freeze({ dev: 101, ino: 303, mount: "/work/project-b" });

test("canonicalProjectRootKey binds strictly to canonical fs identity", () => {
  assert.equal(canonicalProjectRootKey(rootA), "fs:/work/project-a:101:202");
  assert.equal(canonicalProjectRootKey("/work/project-a"), null);
  assert.equal(canonicalProjectRootKey({ dev: 101, ino: 202, mount: "relative/path" }), null);
  assert.equal(canonicalProjectRootKey({ dev: 101, ino: 202, mount: "/work/../escape" }), null);
  assert.equal(canonicalProjectRootKey({ routeId: "codex-acp-trusted-host", agentKind: "codex" }), null);
  assert.equal(canonicalProjectRootKey({ schema: "trusted-host-routes.v1", dev: 1, ino: 2, mount: "/x" }), null);
  // Real Phase 4 canonical fs shape works; unknown: true fails closed to null.
  assert.equal(canonicalProjectRootKey({
    canonical: 1,
    class: "fs",
    fingerprint: "a".repeat(64),
    object: "101:202",
    chain: ["101:202"],
    missing: [],
    linked: [],
    linksComplete: true,
    locations: [{ device: "dev0", path: ["work", "project-a"] }],
  }), "fs:dev0:/work/project-a:101:202");
  assert.equal(canonicalProjectRootKey({ canonical: 1, class: "fs", fingerprint: "b".repeat(64), unknown: true }), null);
});

test("A15: agent-route approval never establishes workspace trust", () => {
  const store = createWorkspaceTrustStore();
  const routePayload = { schema: "trusted-host-routes.v1", routeId: "codex-acp-trusted-host", agentKind: "codex" };
  assert.equal(isRouteApprovalShape(routePayload), true);

  const grantAttempt = store.grant({ projectRootCanonical: routePayload, acceptingDecisionId: "dec-1" });
  assert.equal(grantAttempt.ok, false);
  assert.equal(grantAttempt.code, WORKSPACE_TRUST_CODES.ROUTE_APPROVAL_REJECTED);

  const resFromRoute = store.resolve({ routeApproval: routePayload });
  assert.equal(resFromRoute.state, "untrusted");
  assert.equal(resFromRoute.reason, WORKSPACE_TRUST_CODES.ROUTE_APPROVAL_REJECTED);

  const resRealRoot = resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: store });
  assert.equal(resRealRoot.state, "untrusted");
  assert.equal(isWorkspaceTrusted(resRealRoot), false);
});

test("grant and revoke advance monotonic trustEpoch and host authzGeneration with opaque invalidation", () => {
  const events = [];
  const store = createWorkspaceTrustStore({
    onAuthzInvalidated: event => events.push(event),
  });
  const unsub = store.subscribeAuthzInvalidation(event => events.push({ sub: event }));

  assert.equal(store.getAuthzGeneration(), 0);
  const granted = store.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-owner-1" });
  assert.equal(granted.ok, true);
  assert.equal(granted.trustEpoch, 1);
  assert.equal(granted.authzGeneration, 1);
  assert.equal(isWorkspaceTrusted(resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: store })), true);

  const revoked = store.revoke({ projectRootCanonical: rootA, reason: "owner_revoked" });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.trustEpoch, 2);
  assert.equal(revoked.authzGeneration, 2);

  // Re-grant keeps trustEpoch monotonic (never resets to 1).
  const regranted = store.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-owner-2" });
  assert.equal(regranted.trustEpoch, 3);
  assert.equal(regranted.authzGeneration, 3);

  // Every push invalidation event is strictly opaque: only authzGeneration, zero root IDs.
  assert.equal(events.length, 6);
  for (const raw of events) {
    const ev = raw.sub ?? raw;
    assert.deepEqual(Object.keys(ev), ["authzGeneration"]);
  }
  unsub();
  assert.deepEqual(Object.keys(buildOpaqueInvalidationEvent(9)), ["authzGeneration"]);
});

test("unreadable trust store fails closed to unavailable without inferring trust", () => {
  const store = createWorkspaceTrustStore();
  store.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-1" });
  assert.equal(resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: store }).state, "trusted");

  store.setReadable(false);
  const down = resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: store });
  assert.equal(down.state, "unavailable");
  assert.equal(down.reason, WORKSPACE_TRUST_CODES.STORE_UNREADABLE);
  assert.equal(store.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-2" }).ok, false);
  assert.equal(store.revoke({ projectRootCanonical: rootA }).ok, false);

  // Throwing or absent store also fails closed to unavailable.
  assert.equal(resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: null }).state, "unavailable");
  assert.equal(resolveWorkspaceTrust({ projectRootCanonical: rootA, trustStore: { resolve() { throw new Error("boom"); } } }).state, "unavailable");
});

test("A33: getAuthorizedTrustEpochs filters out unauthorized root identities for 5B", () => {
  const store = createWorkspaceTrustStore();
  store.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  store.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });
  const keyA = canonicalProjectRootKey(rootA);
  const keyB = canonicalProjectRootKey(rootB);

  const filtered = store.getAuthorizedTrustEpochs({ authorizedRootKeys: [keyB] });
  assert.equal(filtered.available, true);
  assert.equal(filtered.authzGeneration, 2);
  assert.deepEqual(Object.keys(filtered.epochs), [keyB]);
  assert.equal(filtered.epochs[keyA], undefined);
  assert.equal(filtered.epochs[keyB].handle, opaqueRootHandle(keyB));
});
