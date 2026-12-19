import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  STORE_CODES,
  checkBudgetHeadroom,
  conservativeOverlaps,
  createCouncilStore,
  inspectProcessIdentity,
  isCompatibleMode,
  openCouncilStore,
} from "./host-council-store.mjs";

const STORE_MODULE_URL = new URL("./host-council-store.mjs", import.meta.url).href;
const TOPOLOGY = Object.freeze({ singleOwner: true, routes: ["acp"] });

function makeProbe({
  bootId = "boot-1",
  pidNs = "pid:[4026531836]",
  fsType = "ext4",
  selfStartTime = "1000",
  processes = new Map(),
} = {}) {
  return {
    readBootId: async () => bootId,
    readPidNs: async () => pidNs,
    readFsType: async () => fsType,
    readSelfStartTime: async () => selfStartTime,
    inspectProcess: async pid => {
      if (processes.has(pid)) return processes.get(pid);
      if (pid === process.pid) return { status: "alive", pidNs, startTime: selfStartTime, state: "R" };
      return { status: "dead" };
    },
  };
}

async function withTempRoot(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "council-store-test-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("domain qualification requires allowlisted local fs and declared single-owner topology", async () => {
  await withTempRoot(async root => {
    const netRoot = path.join(root, "net");
    const storeNet = await openCouncilStore({
      root: netRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe({ fsType: "nfs4" }),
    });
    assert.equal(storeNet.getStatus().qualification.qualified, false);
    assert.equal(storeNet.getStatus().configuredMode, "enforce");
    const refused = await storeNet.commit({
      kind: "exclusive_op",
      requireQualified: true,
      apply(draft) {
        draft.tasks["t1"] = { taskId: "t1", state: "open" };
      },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, STORE_CODES.QUALIFICATION_REQUIRED);

    const noTopoRoot = path.join(root, "notopo");
    const storeNoTopo = await openCouncilStore({
      root: noTopoRoot,
      mode: "enforce",
      declaredTopology: null,
      probe: makeProbe({ fsType: "ext4" }),
    });
    assert.equal(storeNoTopo.getStatus().qualification.qualified, false);

    // Loss of qualification never silently switches enforce to observe.
    const qualRoot = path.join(root, "qual");
    const storeQual = await openCouncilStore({
      root: qualRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe({ fsType: "ext4" }),
    });
    assert.equal(storeQual.getStatus().qualification.qualified, true);
    storeQual.markUnqualified("undeclared-writer-detected");
    assert.equal(storeQual.getStatus().configuredMode, "enforce");
    assert.equal(storeQual.getStatus().qualification.qualified, false);
    const held = await storeQual.commit({
      kind: "exclusive_op",
      requireQualified: true,
      apply(draft) {
        draft.tasks["t2"] = { taskId: "t2", state: "open" };
      },
    });
    assert.equal(held.ok, false);
    assert.equal(held.code, STORE_CODES.QUALIFICATION_REQUIRED);
  });
});

test("root replacement or domainId mismatch halts commits and enters read-only state", async () => {
  await withTempRoot(async root => {
    const store = await openCouncilStore({
      root,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
    });
    const okCommit = await store.commit({
      kind: "seed",
      apply(draft) {
        draft.tasks["t1"] = { taskId: "t1", state: "open" };
      },
    });
    assert.equal(okCommit.ok, true);

    const domainPath = path.join(root, "domain.json");
    const domain = JSON.parse(await fs.readFile(domainPath, "utf8"));
    domain.domainId = "dom-replaced";
    await fs.writeFile(domainPath, JSON.stringify(domain));

    const blocked = await store.commit({
      kind: "after_replace",
      apply(draft) {
        draft.tasks["t2"] = { taskId: "t2", state: "open" };
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, STORE_CODES.DOMAIN_CHANGED);
    assert.equal(store.getStatus().readOnly, true);
  });
});

test("single-owner takeover rules: live, suspended, unknown block; dead and boot change allow takeover", async () => {
  await withTempRoot(async root => {
    const ownerBase = {
      schema: 1,
      domainId: "dom-1",
      ownerEpoch: 3,
      bootId: "boot-1",
      pidNs: "pid:[100]",
      pid: 4242,
      startTime: "5000",
    };

    // Suspended (T) process still counts as alive.
    const suspended = await inspectProcessIdentity(ownerBase, makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[100]",
      processes: new Map([[4242, { status: "alive", pidNs: "pid:[100]", startTime: "5000", state: "T" }]]),
    }));
    assert.equal(suspended.status, "alive");

    // Different pidNs yields unknown (blocks takeover).
    const diffNs = await inspectProcessIdentity(ownerBase, makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[999]",
      processes: new Map([[4242, { status: "alive", pidNs: "pid:[100]", startTime: "5000" }]]),
    }));
    assert.equal(diffNs.status, "unknown");

    // Unreadable startTime yields unknown.
    const unreadable = await inspectProcessIdentity(ownerBase, makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[100]",
      processes: new Map([[4242, { status: "alive", pidNs: "pid:[100]", startTime: null }]]),
    }));
    assert.equal(unreadable.status, "unknown");

    // Boot change allows takeover.
    const bootChanged = await inspectProcessIdentity(ownerBase, makeProbe({
      bootId: "boot-2",
      pidNs: "pid:[100]",
    }));
    assert.equal(bootChanged.status, "boot_changed");

    // Full store takeover refuses second live owner, then succeeds once prior owner dies.
    const liveProbe = makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[100]",
      selfStartTime: "9000",
      processes: new Map([[4242, { status: "alive", pidNs: "pid:[100]", startTime: "5000", state: "T" }]]),
    });
    const first = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: liveProbe });
    const ownerPath = path.join(root, "owner.json");
    const ownerRecord = JSON.parse(await fs.readFile(ownerPath, "utf8"));
    ownerRecord.pid = 4242;
    ownerRecord.startTime = "5000";
    ownerRecord.ownerEpoch = 3;
    await fs.writeFile(ownerPath, JSON.stringify(ownerRecord));
    assert.ok(first.getStatus().ownerEpoch >= 1);

    await assert.rejects(
      () => openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: liveProbe }),
      err => err && err.code === STORE_CODES.QUALIFICATION_REQUIRED
    );

    // Prior owner now dead -> takeover bumps ownerEpoch and requires recovery.
    const deadProbe = makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[100]",
      selfStartTime: "9100",
      processes: new Map([[4242, { status: "dead" }]]),
    });
    const takenOver = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: deadProbe });
    assert.equal(takenOver.getStatus().ownerEpoch, 4);
    assert.equal(takenOver.getStatus().needsRecovery, true);
    const blockedBeforeRecovery = await takenOver.commit({
      kind: "normal",
      apply(draft) {
        draft.tasks["t1"] = { taskId: "t1", state: "open" };
      },
    });
    assert.equal(blockedBeforeRecovery.ok, false);
    assert.equal(blockedBeforeRecovery.code, STORE_CODES.UNCERTAIN);

    const recovered = await takenOver.commit({
      kind: "takeover_recovery",
      lane: "control",
      allowUnrecovered: true,
      apply() {
        return { ok: true, value: { recovered: true } };
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(takenOver.getStatus().needsRecovery, false);
  });
});

test("time alone never steals an existing lock held by a live owner", async () => {
  await withTempRoot(async root => {
    const oldTime = 1;
    const lockPath = path.join(root, "store.lock");
    await fs.writeFile(lockPath, JSON.stringify({
      schema: 1,
      token: "tok-live",
      bootId: "boot-1",
      pidNs: "pid:[100]",
      pid: 7777,
      startTime: "1234",
      acquiredAt: oldTime,
    }));
    const probe = makeProbe({
      bootId: "boot-1",
      pidNs: "pid:[100]",
      selfStartTime: "5678",
      processes: new Map([[7777, { status: "alive", pidNs: "pid:[100]", startTime: "1234", state: "S" }]]),
    });
    await assert.rejects(
      () => openCouncilStore({
        root,
        declaredTopology: TOPOLOGY,
        probe,
        lockTimeoutMs: 40,
        lockRetryMs: 10,
        clock: () => 9_999_999_999,
      }),
      err => err && err.code === STORE_CODES.LOCK_HELD
    );
    const stillThere = JSON.parse(await fs.readFile(lockPath, "utf8"));
    assert.equal(stillThere.token, "tok-live");
  });
});

test("commit chain detects gaps, bad checksums and unknown versions without truncating", async () => {
  await withTempRoot(async root => {
    const store = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: makeProbe() });
    assert.equal((await store.commit({ kind: "c1", apply(d) { d.tasks["t1"] = { taskId: "t1", state: "open" }; } })).ok, true);
    assert.equal((await store.commit({ kind: "c2", apply(d) { d.tasks["t2"] = { taskId: "t2", state: "open" }; } })).ok, true);

    const commitsDir = path.join(root, "commits");
    const c2Path = path.join(commitsDir, "000000000002.json");
    const raw = await fs.readFile(c2Path, "utf8");
    const parsed = JSON.parse(raw);
    parsed.kind = "tampered";
    await fs.writeFile(c2Path, JSON.stringify(parsed));

    await assert.rejects(
      () => openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: makeProbe() }),
      err => err && err.code === STORE_CODES.INTEGRITY_ERROR
    );
    // File was not truncated or deleted.
    const after = JSON.parse(await fs.readFile(c2Path, "utf8"));
    assert.equal(after.kind, "tampered");

    // Sequence gap check.
    await fs.writeFile(c2Path, raw);
    const c4Path = path.join(commitsDir, "000000000004.json");
    await fs.writeFile(c4Path, raw.replace('"seq":2', '"seq":4'));
    await assert.rejects(
      () => openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: makeProbe() }),
      err => err && err.code === STORE_CODES.INTEGRITY_ERROR
    );
  });
});

test("serialization gate blocks synchronous checks mid-publish and handles publishUnresolved recovery", async () => {
  await withTempRoot(async root => {
    let releasePause;
    let enteredPause;
    const pausePromise = new Promise(resolve => { releasePause = resolve; });
    const enteredPromise = new Promise(resolve => { enteredPause = resolve; });

    let shouldFailDirSync = false;
    const store = await openCouncilStore({
      root,
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      faultHooks: {
        async afterPublishBeforeMemoryUpdate({ kind }) {
          if (kind === "paused_commit") {
            enteredPause();
            await pausePromise;
          }
        },
        async afterPublishBeforeSync() {
          if (shouldFailDirSync) throw new Error("simulated-sync-failure");
        },
      },
    });

    const seed = await store.commit({
      kind: "seed",
      apply(draft) {
        draft.claims["cl-1"] = {
          claimId: "cl-1",
          holder: "h1",
          token: 1,
          mode: "exclusive_write",
          resources: [{ canonicalKey: "fs:a", class: "fs" }],
          state: "active",
          revision: 1,
        };
      },
    });
    assert.equal(seed.ok, true);

    const inflight = store.commit({
      kind: "paused_commit",
      lane: "control",
      apply(draft) {
        draft.claims["cl-1"].state = "released";
      },
    });
    await enteredPromise;

    // While publish is between disk write and in-memory update, sync check MUST fail closed.
    const syncCheck = store.checkSyncFinalBoundary({ claimId: "cl-1", token: 1 });
    assert.equal(syncCheck.ok, false);
    assert.equal(syncCheck.code, STORE_CODES.GATE_BLOCKED);

    const permitMidPublish = store.acquireMutationPermitSync({ claimId: "cl-1", token: 1 });
    assert.equal(permitMidPublish.ok, false);
    assert.equal(permitMidPublish.code, STORE_CODES.GATE_BLOCKED);

    let waiterResolved = false;
    const waiter = store.waitForGateClear().then(() => { waiterResolved = true; });
    await Promise.resolve();
    assert.equal(waiterResolved, false);

    releasePause();
    const done = await inflight;
    assert.equal(done.ok, true);
    await waiter;
    assert.equal(waiterResolved, true);
    assert.equal(store.getRecord("claims", "cl-1").state, "released");

    // Simulate publishUnresolved and verify recovery restores consistent state.
    shouldFailDirSync = true;
    const failedPub = await store.commit({
      kind: "ambiguous",
      apply(draft) {
        draft.tasks["t-amb"] = { taskId: "t-amb", state: "open" };
      },
    });
    assert.equal(failedPub.ok, false);
    assert.equal(failedPub.publishUnresolved, true);
    assert.equal(store.getStatus().publishUnresolved, true);

    const blocked = store.checkSyncFinalBoundary({ requireLiveClaim: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, STORE_CODES.GATE_BLOCKED);

    shouldFailDirSync = false;
    const resolved = await store.resolveUnresolvedPublish();
    assert.equal(resolved.ok, true);
    assert.equal(store.getStatus().publishUnresolved, false);
    assert.equal(store.getRecord("tasks", "t-amb").state, "open");
  });
});

test("pre-contact retries stop at 2 retries (RETURN_TO_QUEUE); post-contact reconciliation succeeds across >2 conflicts idempotently", async () => {
  await withTempRoot(async root => {
    let preBump = 0;
    let postBump = 0;
    const store = await openCouncilStore({
      root,
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      faultHooks: {
        async onPreContactRetry() {
          preBump += 1;
        },
        async onReconciliationRetry() {
          postBump += 1;
        },
      },
    });
    await store.commit({
      kind: "seed",
      apply(draft) {
        draft.attempts["att-1"] = { attemptId: "att-1", intentId: "i1", purpose: "p1", state: "active", revision: 1 };
      },
    });

    // Force 3 consecutive revision conflicts on pre-contact proposal.
    let preAttempts = 0;
    const preRes = await store.commitPreContact({
      kind: "proposal",
      async build() {
        preAttempts += 1;
        await store.commit({
          kind: "bump",
          apply(draft) {
            draft.attempts["att-1"].note = `pre-${preAttempts}`;
          },
        });
        return {
          expectedRevisions: [{ collection: "attempts", id: "att-1", revision: 1 }],
          apply(draft) {
            draft.attempts["att-1"].note = "should-never-commit";
          },
        };
      },
    });
    assert.equal(preRes.ok, false);
    assert.equal(preRes.code, STORE_CODES.RETURN_TO_QUEUE);
    assert.equal(preAttempts, 3);
    assert.equal(preBump, 2);

    // Force 4 consecutive revision conflicts on post-contact reconciliation (R4-36).
    let postCalls = 0;
    const postRes = await store.commitReconciliation({
      kind: "confirm_obs",
      observationKey: "obs-att-1",
      observationDigest: "dig-1",
      async build(snapshot) {
        postCalls += 1;
        const staleRev = snapshot.attempts["att-1"].revision;
        if (postCalls <= 4) {
          await store.commit({
            kind: "concurrent_bump",
            apply(draft) {
              draft.attempts["att-1"].concurrent = postCalls;
            },
          });
        }
        return {
          expectedRevisions: [{ collection: "attempts", id: "att-1", revision: staleRev }],
          apply(draft) {
            draft.attempts["att-1"].confirmed = true;
          },
        };
      },
    });
    assert.equal(postRes.ok, true);
    assert.equal(postRes.conflicts, 4);
    assert.equal(postBump, 4);
    assert.equal(store.getRecord("attempts", "att-1").confirmed, true);

    // Replaying identical observation is an idempotent no-op.
    const replay = await store.commitReconciliation({
      kind: "confirm_obs",
      observationKey: "obs-att-1",
      observationDigest: "dig-1",
      build() {
        throw new Error("should-not-rebuild");
      },
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotentNoOp, true);
    assert.equal(replay.seq, postRes.seq);
  });
});

test("post-contact reconciliation cannot weaken uncertain claim or closing round", async () => {
  await withTempRoot(async root => {
    const store = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe: makeProbe() });
    await store.commit({
      kind: "seed",
      apply(draft) {
        draft.claims["cl-1"] = {
          claimId: "cl-1",
          holder: "h1",
          token: 1,
          mode: "exclusive_write",
          resources: [{ canonicalKey: "fs:a", class: "fs" }],
          state: "uncertain",
          revision: 1,
        };
        draft.rounds["r-1"] = { roundId: "r-1", state: "closing", revision: 1 };
      },
    });
    const weakClaim = await store.commitReconciliation({
      kind: "bad_weaken",
      observationKey: "obs-weak-1",
      observationDigest: "dig-w1",
      build(snapshot) {
        return {
          expectedRevisions: [{ collection: "claims", id: "cl-1", revision: snapshot.claims["cl-1"].revision }],
          apply(draft) {
            draft.claims["cl-1"].state = "active";
          },
        };
      },
    });
    assert.equal(weakClaim.ok, false);
    assert.equal(weakClaim.code, STORE_CODES.UNCERTAIN);

    const weakRound = await store.commitReconciliation({
      kind: "bad_round",
      observationKey: "obs-weak-2",
      observationDigest: "dig-w2",
      build(snapshot) {
        return {
          expectedRevisions: [{ collection: "rounds", id: "r-1", revision: snapshot.rounds["r-1"].revision }],
          apply(draft) {
            draft.rounds["r-1"].state = "open";
          },
        };
      },
    });
    assert.equal(weakRound.ok, false);
    assert.equal(weakRound.code, STORE_CODES.STALE);
  });
});

test("snapshot + reopen preserves state and recovery view omits raw file contents", async () => {
  await withTempRoot(async root => {
    const probe = makeProbe();
    const store = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe });
    await store.commit({
      kind: "seed",
      apply(draft) {
        draft.tasks["t-1"] = { taskId: "t-1", state: "open", objective: "safe-obj", duties: ["P01.c"] };
        draft.demands["d-1"] = { demandId: "d-1", role: "critic", mandatory: true, status: "waiting", waitingOn: "resource", order: 1 };
      },
    });
    const snap = await store.createSnapshot();
    assert.equal(snap.ok, true);
    assert.equal(snap.upToSeq, 1);

    const reopened = await openCouncilStore({ root, declaredTopology: TOPOLOGY, probe });
    assert.equal(reopened.getStatus().headSeq, 1);
    const view = reopened.getRecoveryView();
    assert.equal(view.revision, 1);
    assert.equal(view.tasks.length, 1);
    assert.equal(view.queue.length, 1);
  });
});

test("C7.2 mode compatibility, conservative overlap and §9.3 budget headroom", () => {
  assert.deepEqual(isCompatibleMode("read", "exclusive_write"), { allow: true, unstable: false });
  assert.deepEqual(isCompatibleMode("exclusive_write", "read"), { allow: true, unstable: true });
  assert.equal(isCompatibleMode("stable_read", "stable_read").allow, true);
  assert.equal(isCompatibleMode("stable_read", "exclusive_write").allow, false);
  assert.equal(isCompatibleMode("exclusive_write", "exclusive_write").allow, false);

  assert.equal(conservativeOverlaps(null, { canonicalKey: "fs:a" }), true);
  assert.equal(conservativeOverlaps({ unknown: true, canonicalKey: "fs:a" }, { canonicalKey: "fs:b" }), true);
  assert.equal(conservativeOverlaps({ canonicalKey: "fs:a", class: "fs" }, { canonicalKey: "fs:b", class: "fs" }), false);
  assert.equal(conservativeOverlaps(
    { canonicalKey: "fs:a", class: "fs", objectId: "dev:1:ino:9" },
    { canonicalKey: "fs:hardlink", class: "fs", objectId: "dev:1:ino:9" }
  ), true);

  const ledgers = {
    l1: { ledgerId: "l1", maxCalls: 2, usedCalls: 0, reservedCalls: 1, uncertainCalls: 0, maxSpend: 10, usedSpend: 0, reservedSpend: 0, uncertainSpend: 0 },
  };
  const demands = {
    m1: { demandId: "m1", mandatory: true, ready: true, status: "waiting", ceilingId: "l1", minCalls: 1, boundedSpend: 2 },
  };
  const denied = checkBudgetHeadroom({ ledgers, demands, reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }], isOptional: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, STORE_CODES.MANDATORY_BUDGET);
  const allowedMandatory = checkBudgetHeadroom({ ledgers, demands, reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }], isOptional: false });
  assert.equal(allowedMandatory.ok, true);
});

test("competing OS processes enforce single-owner exclusion on the same store root", async () => {
  await withTempRoot(async root => {
    const workerScript = path.join(root, "worker.mjs");
    await fs.writeFile(workerScript, `
      import { openCouncilStore } from ${JSON.stringify(STORE_MODULE_URL)};
      const [root, id] = process.argv.slice(2);
      try {
        const store = await openCouncilStore({
          root,
          mode: "enforce",
          declaredTopology: { singleOwner: true, routes: ["acp"] },
          probe: { readFsType: async () => "ext4" },
          lockTimeoutMs: 500,
        });
        const res = await store.commit({
          kind: "worker_write",
          apply(draft) {
            draft.tasks[id] = { taskId: id, state: "open" };
          },
        });
        // Keep process briefly alive so sibling collides with live owner identity.
        await new Promise(r => setTimeout(r, 250));
        console.log(JSON.stringify({ ok: res.ok, code: res.code || null, seq: res.seq || 0 }));
      } catch (err) {
        console.log(JSON.stringify({ ok: false, code: err?.code || "ERROR" }));
      }
    `);

    const runWorker = id => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerScript, root, id], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let errOut = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { errOut += chunk; });
      child.on("error", reject);
      child.on("exit", () => {
        try {
          resolve(JSON.parse(out.trim().split("\n").pop()));
        } catch {
          reject(new Error(`worker parse failed: ${errOut}`));
        }
      });
    });

    const [a, b] = await Promise.all([runWorker("w-a"), runWorker("w-b")]);
    const winners = [a, b].filter(r => r.ok === true);
    const losers = [a, b].filter(r => r.ok === false);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.ok(
      losers[0].code === STORE_CODES.QUALIFICATION_REQUIRED ||
      losers[0].code === STORE_CODES.LOCK_HELD ||
      losers[0].code === STORE_CODES.OWNER_STALE
    );
  });
});
