import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { createHostTaskContextResolver } from "./host-task-context-resolver.mjs";

const require = createRequire(import.meta.url);
const { applyAcpHostMainBridgePatch, HOST_MARKER, ROUTES, hostRouteRegistrationSource } =
  require("./host-main-bridge.js");
const parentTaskId = "123e4567-e89b-42d3-a456-426614174000";
const sourceCallId = "call-1";
const call = { parentTaskId, sourceCallId, sourceHostId: "local" };

function resolver(cwd, overrides = {}) {
  return createHostTaskContextResolver({
    getAuthenticatedCall: async () => call,
    readLocalThread: async () => ({ thread: { id: parentTaskId, cwd } }),
    ...(overrides.canonicalize ? { identify: async (root) => root } : {}),
    ...overrides,
  });
}

test("resolves only first-party local task cwd and bounded host Git HEAD", async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "acp-task-context-"));
  try {
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c",
      "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "test"]);
    const expectedHead = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    const result = await resolver(cwd)({ ...call });
    const { checkoutIdentity, ...scope } = result;
    assert.equal(typeof checkoutIdentity, "string");
    assert.deepEqual(scope, { ...call, cwd, checkoutRoot: cwd, head: expectedHead });
    assert.equal(Object.isFrozen(result), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rejects hostile or mismatched task and source-call claims before readThread", async () => {
  let reads = 0;
  const resolve = resolver("/tmp", { readLocalThread: async () => { reads++; throw Error("unexpected"); } });
  for (const claim of [
    { ...call, parentTaskId: "../other" },
    { ...call, parentTaskId: "123e4567-e89b-42d3-a456-426614174001" },
    { ...call, sourceCallId: "other-call" },
    { ...call, sourceHostId: "remote" },
    { ...call, cwd: "/tmp/forged" },
    { ...call, head: "a".repeat(40) },
  ]) await assert.rejects(resolve(claim), /does not match authenticated source call/);
  assert.equal(reads, 0);
  await assert.rejects(resolver("/tmp", {
    getAuthenticatedCall: async () => ({ ...call, sourceHostId: "remote" }),
  })({ ...call }), /authenticated local source call/);
});

test("rejects missing, remote, and hostile first-party task results", async () => {
  for (const thread of [null, { id: "other", cwd: "/tmp" },
    { id: parentTaskId, cwd: "ssh://remote/repo" },
    { id: parentTaskId, cwd: "../../escape" },
    { id: parentTaskId, cwd: "/tmp/bad\npath" }]) {
    const resolve = resolver("/tmp", { readLocalThread: async (_id, options) => {
      assert.deepEqual(options, { includeTurns: false });
      return { thread };
    } });
    await assert.rejects(resolve({ ...call }), /task identity or checkout/);
  }
});

test("rejects HEAD and task relocation drift during resolution", async () => {
  const head = "a".repeat(40);
  let headReads = 0;
  const driftingHead = resolver("/tmp/repo", {
    canonicalize: async (value) => value,
    git: async (_cwd, args) => args[0] === "--show-toplevel" ? "/tmp/repo" :
      ++headReads === 1 ? head : "b".repeat(40),
  });
  await assert.rejects(driftingHead({ ...call }), /changed during resolution/);

  let taskReads = 0;
  const movedTask = resolver("/tmp/repo", {
    readLocalThread: async () => ({ thread: { id: parentTaskId,
      cwd: ++taskReads === 1 ? "/tmp/repo" : "/tmp/other" } }),
    canonicalize: async (value) => value,
    git: async (_cwd, args) => args[0] === "--show-toplevel" ? "/tmp/repo" : head,
  });
  await assert.rejects(movedTask({ ...call }), /changed during resolution/);
});

test("rejects invalid Git root, invalid HEAD, and source-call drift", async () => {
  const rootOutsideTask = resolver("/tmp/repo", {
    canonicalize: async (value) => value,
    git: async (_cwd, args) => args[0] === "--show-toplevel" ? "/tmp/other" : "a".repeat(40),
  });
  await assert.rejects(rootOutsideTask({ ...call }), /outside its canonical Git checkout/);

  const invalidHead = resolver("/tmp/repo", {
    canonicalize: async (value) => value,
    git: async (_cwd, args) => args[0] === "--show-toplevel" ? "/tmp/repo" : "not-a-head",
  });
  await assert.rejects(invalidHead({ ...call }), /Git HEAD is unavailable/);

  let calls = 0;
  const driftingCall = resolver("/tmp/repo", {
    getAuthenticatedCall: async () => ++calls === 1 ? call :
      { ...call, sourceCallId: "next-call" },
    canonicalize: async (value) => value,
    git: async (_cwd, args) => args[0] === "--show-toplevel" ? "/tmp/repo" : "a".repeat(40),
  });
  await assert.rejects(driftingCall({ ...call }), /changed during resolution/);
});

test("host bridge patches one unique message route and refuses drift", () => {
  const owner = 'class Handler{chunkedMessageSender;globalState;other=1;async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}';
  const patched = applyAcpHostMainBridgePatch(owner);
  assert.notEqual(patched, owner);
  assert.equal(patched.split(HOST_MARKER).length - 1, 1);
  assert.equal(patched.split(hostRouteRegistrationSource()).length - 1, 1);
  assert.equal(applyAcpHostMainBridgePatch(patched), patched);
  for (const drifted of [owner.replace('case"log-message":', 'case"log":'), owner.replace("chunkedMessageSender;", ""), owner + owner]) {
    const previous = console.warn;
    console.warn = () => {};
    try { assert.equal(applyAcpHostMainBridgePatch(drifted), drifted); }
    finally { console.warn = previous; }
  }
});

test("ACP host bridge marker over an incomplete shared host bridge is reported, not accepted", () => {
  const owner = 'class Handler{chunkedMessageSender;globalState;other=1;async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}';
  const { hostBridgeCaseSource, hostBridgeSource, findHostBridgeClause } =
    require("../../scripts/patches/lib/rspack-host-bridge.js");
  const patched = applyAcpHostMainBridgePatch(owner);
  const clause = hostBridgeCaseSource(findHostBridgeClause(patched));
  assert.equal(patched.split(clause).length - 1, 1);
  const partials = [patched.replace(clause, ""), patched.replace(hostBridgeSource(), "")];
  for (const partial of partials) {
    assert.notEqual(partial, patched);
    assert.ok(partial.includes(HOST_MARKER) && partial.includes(hostRouteRegistrationSource()));
    const warnings = [];
    const previous = console.warn;
    console.warn = (message) => warnings.push(String(message));
    try { assert.equal(applyAcpHostMainBridgePatch(partial), partial); }
    finally { console.warn = previous; }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Existing ACP child-task host bridge is incomplete/);
  }
});
