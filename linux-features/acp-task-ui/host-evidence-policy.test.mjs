import assert from "node:assert/strict";
import test from "node:test";
import {
  EVIDENCE_CODES,
  classifyEvidence,
  evaluateEvidenceAccess,
  evaluateJointEvidenceReadiness,
  gateEvidenceTransfer,
  projectEvidenceForViewer,
  redactSensitiveText,
  toObligationEvidenceRecord,
} from "./host-evidence-policy.mjs";

test("missing or unrecognized sensitivity defaults to unknown, never low (C1.2)", () => {
  const missing = classifyEvidence({ evidenceId: "e1", summary: "plain note" });
  assert.equal(missing.sensitivity, "unknown");
  assert.equal(missing.classified, false);

  const bogus = classifyEvidence({ evidenceId: "e2", sensitivity: "super-low", allowedAudiences: ["owner"] });
  assert.equal(bogus.sensitivity, "unknown");
  assert.equal(bogus.classified, false);
});

test("G02.a:unclassified holds wider movement while allowing access inside authorized route", () => {
  const item = { evidenceId: "e-unk", allowedAudiences: ["project:B"] };

  const inside = evaluateEvidenceAccess({ item, movement: "access", withinAuthorizedRoute: true });
  assert.equal(inside.allowed, true);
  assert.equal(inside.code, EVIDENCE_CODES.UNCLASSIFIED);
  assert.equal(inside.widerMovementBlocked, true);

  const transfer = evaluateEvidenceAccess({ item, movement: "transfer", recipient: "project:B", transport: "local" });
  assert.equal(transfer.allowed, false);
  assert.equal(transfer.held, true);
  assert.equal(transfer.refused, false);
  assert.equal(transfer.code, EVIDENCE_CODES.UNCLASSIFIED);

  const persist = evaluateEvidenceAccess({ item, movement: "persist", persistence: "store" });
  assert.equal(persist.allowed, false);
  assert.equal(persist.held, true);
  assert.equal(persist.code, EVIDENCE_CODES.UNCLASSIFIED);
});

test("A15/A33: G02.b:prohibited refuses unapproved cross-project transfer with zero implicit authority", () => {
  const privateItem = {
    evidenceId: "e-priv",
    sensitivity: "restricted",
    sourceProjectCanonical: "fs:/work/a:1:1",
    allowedAudiences: ["owner", "project:fs:/work/a:1:1"],
    permittedTransports: ["local_ipc"],
    permittedPersistence: ["encrypted_store"],
    retentionClass: "short",
    redactedSummary: "private finding",
    material: true,
  };

  // Multi-project membership grants zero implicit disclosure authority.
  const denied = gateEvidenceTransfer({
    item: privateItem,
    recipient: "project:fs:/work/b:1:2",
    recipientProject: "fs:/work/b:1:2",
    transport: "local_ipc",
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.refused, true);
  assert.equal(denied.held, false);
  assert.equal(denied.code, EVIDENCE_CODES.PROHIBITED);
  assert.equal(denied.affectsJointDecision, true);
  assert.equal(denied.redactedSummary, "[redacted-prohibited]");

  // Unpermitted transport also refuses.
  const badTransport = gateEvidenceTransfer({
    item: privateItem,
    recipient: "owner",
    transport: "external_provider",
  });
  assert.equal(badTransport.code, EVIDENCE_CODES.PROHIBITED);
  assert.equal(badTransport.refused, true);

  // Authorized recipient + transport succeeds.
  const ok = gateEvidenceTransfer({
    item: privateItem,
    recipient: "owner",
    transport: "local_ipc",
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.code, EVIDENCE_CODES.ALLOWED);
});

test("A33: joint decision holds when refusing private evidence leaves material evidence missing", () => {
  const readiness = evaluateJointEvidenceReadiness({
    items: [
      {
        evidenceId: "e-mat",
        sensitivity: "restricted",
        sourceProjectCanonical: "fs:/work/a:1:1",
        allowedAudiences: ["owner"],
        permittedTransports: ["local_ipc"],
        material: true,
        redactedSummary: "blocking secret audit",
      },
      {
        evidenceId: "e-info",
        sensitivity: "internal",
        sourceProjectCanonical: "fs:/work/b:1:2",
        allowedAudiences: ["project:fs:/work/b:1:2", "joint_viewer"],
        permittedTransports: ["local_ipc"],
        material: false,
        redactedSummary: "ordinary note",
      },
    ],
    destination: { recipient: "joint_viewer", transport: "local_ipc" },
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.blocked, true);
  assert.equal(readiness.outcome, "hold_joint_decision");
  assert.equal(readiness.materialMissing.length, 1);
  assert.equal(readiness.materialMissing[0].evidenceId, "e-mat");
  assert.equal(readiness.materialMissing[0].code, EVIDENCE_CODES.PROHIBITED);
});

test("redactSensitiveText strips tokens, headers, IDs, and worktree paths", () => {
  const raw = "Bearer abcdefghij123456 session_id=sess_99999999 /home/example/tmp/worktrees/ct_0123456789abcdef0123/file.js Authorization: xyz987654";
  const cleaned = redactSensitiveText(raw);
  assert.equal(cleaned.includes("abcdefghij123456"), false);
  assert.equal(cleaned.includes("sess_99999999"), false);
  assert.equal(cleaned.includes("/tmp/worktrees/"), false);
  assert.equal(cleaned.includes("xyz987654"), false);
});

test("5B projectEvidenceForViewer filters evidence and authorizedTrustEpochs safely", () => {
  const proj = projectEvidenceForViewer({
    viewerAudience: "viewer:b",
    authorizedProjects: ["fs:/work/b:1:2"],
    trustEpochsByRoot: {
      "fs:/work/a:1:1": { state: "revoked", trustEpoch: 4 },
      "fs:/work/b:1:2": { state: "trusted", trustEpoch: 2 },
    },
    items: [
      {
        evidenceId: "ev-a",
        sensitivity: "restricted",
        sourceProjectCanonical: "fs:/work/a:1:1",
        allowedAudiences: ["owner"],
        redactedSummary: "must not leak",
      },
      {
        evidenceId: "ev-b",
        sensitivity: "internal",
        sourceProjectCanonical: "fs:/work/b:1:2",
        allowedAudiences: ["viewer:b"],
        redactedSummary: "visible note",
      },
      {
        evidenceId: "ev-u",
        redactedSummary: "unknown note",
      },
    ],
  });
  assert.equal(proj.redactedCount, 1);
  assert.equal(proj.heldCount, 1);
  assert.equal(proj.items.length, 2);
  assert.deepEqual(Object.keys(proj.authorizedTrustEpochs), ["fs:/work/b:1:2"]);
  assert.equal(proj.authorizedTrustEpochs["fs:/work/a:1:1"], undefined);
});

test("toObligationEvidenceRecord matches council-obligations.mjs shape", () => {
  const rec = toObligationEvidenceRecord(
    { evidenceId: "ev-1", sensitivity: "internal", allowedAudiences: ["owner"] },
    { movement: "transfer", recipient: "owner", transportPermitted: true },
  );
  assert.equal(rec.id, "ev-1");
  assert.equal(rec.sensitivity, "internal");
  assert.deepEqual(rec.audience, ["owner"]);
  assert.equal(rec.movement, "transfer");
  assert.equal(rec.transportPermitted, true);
});
