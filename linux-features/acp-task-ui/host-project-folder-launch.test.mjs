// Focused fixtures for the host project-subfolder launch integration.
// Covers manual default, dynamic exact approval/refusal, and launch
// path authority/fallback. Legacy unscoped behavior is asserted intact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bindProjectFolder } from "./host-project-folder.mjs";
import {
  PROJECT_FOLDER_SCHEMA,
  assertProjectFolderMatchesGrant,
  assertProjectFolderPreserved,
  checkProjectFolderApproval,
  isolatedProjectFolderScopeArg,
  projectFolderReadOnlyMountArgs,
  projectFolderTrustedCwd,
} from "./host-project-folder-launch.mjs";
import { projectReadOnlyMount, withProjectFolderReadOnlyWorkspace, attestProjectMount } from "./host-project-context.mjs";

function fixtureBinding(projectRoot, relativePath) {
  return Object.freeze({
    schema: PROJECT_FOLDER_SCHEMA,
    projectRoot,
    relativePath,
    rootIdentity: Object.freeze({ dev: "1", ino: "2" }),
    identity: Object.freeze({ dev: "3", ino: "4" }),
  });
}

test("manual default: granted scope supplies the send and mismatch never overrides", () => {
  const root = "/proj";
  const granted = fixtureBinding(root, "src/a");
  // No proposal: granted scope remains binding.
  assert.equal(assertProjectFolderPreserved({ stored: granted, requested: granted }), true);
  // Exact proposal: same relative path uses the grant as default.
  assert.equal(granted.relativePath, "src/a");
  // Mismatching tool path would have been rejected in authorizeProjectFolder
  // with PROJECT_FOLDER_SCOPE_MISMATCH; here the preservation guard refuses
  // any non-identical binding.
  assert.throws(
    () => assertProjectFolderPreserved({ stored: granted, requested: fixtureBinding(root, "src/b") }),
    (error) => error.code === "PROJECT_FOLDER_SCOPE_MISMATCH",
  );
  // Prompt-free reuse without a scope refuses when the stored scope exists.
  assert.throws(
    () => assertProjectFolderPreserved({ stored: granted, requested: null }),
    (error) => error.code === "PROJECT_FOLDER_SCOPE_MISSING",
  );
  // Legacy unscoped preserves behavior.
  assert.equal(assertProjectFolderPreserved({ stored: null, requested: null }), true);
});

test("dynamic approval: exact journal tuple only, never booleans or automatic", () => {
  const base = { threadId: "t1", turnId: "u1", relativePath: "src/a", targetMode: "read-only", agentKind: "pi", modelId: "m1", effortId: "e1" };
  const exact = (fn) => {
    const calls = [];
    return {
      fn: (a, b) => { calls.push([a, b]); return fn(a, b); },
      calls,
    };
  };
  // Exact approval returns true.
  const yes = exact(() => true);
  assert.equal(checkProjectFolderApproval(base, yes.fn), true);
  assert.deepEqual(yes.calls[0][0], { sourceThreadId: "t1", sourceTurnId: "u1" });
  assert.deepEqual(yes.calls[0][1], { relativePath: "src/a", targetMode: "read-only", agentKind: "pi", modelId: "m1", effortId: "e1" });
  // Non-true values never approve.
  for (const value of [false, 0, 1, "true", {}, [], undefined, null]) {
    assert.equal(checkProjectFolderApproval(base, () => value), false, `value ${String(value)} must refuse`);
  }
  // Mismatched tuple must be decided by the host parser, not by the caller:
  // the helper forwards the exact tuple and only === true approves.
  const mismatched = { ...base, relativePath: "src/other" };
  const seen = [];
  assert.equal(checkProjectFolderApproval(mismatched, (a, b) => { seen.push(b.relativePath); return false; }), false);
  assert.deepEqual(seen, ["src/other"]);
  // Missing function fails closed.
  assert.equal(checkProjectFolderApproval(base, null), false);
  assert.equal(checkProjectFolderApproval(base, undefined), false);
  // Malformed tuple fails closed without calling the parser.
  let called = false;
  assert.equal(checkProjectFolderApproval({ ...base, targetMode: "elsewhere" }, () => { called = true; return true; }), false);
  assert.equal(called, false);
});

test("grant matching: only the exact project and descendant scope is accepted", () => {
  const root = "/proj";
  const binding = fixtureBinding(root, "src/a");
  assert.equal(assertProjectFolderMatchesGrant(binding, { projectRoot: root, targetMode: "read-only" }), true);
  assert.throws(
    () => assertProjectFolderMatchesGrant(binding, { projectRoot: "/other", targetMode: "read-only" }),
    (error) => error.code === "PROJECT_FOLDER_SCOPE_MISMATCH",
  );
  assert.throws(
    () => assertProjectFolderMatchesGrant(fixtureBinding(root, "."), { projectRoot: root, targetMode: "read-only" }),
    (error) => error.code === "PROJECT_FOLDER_BINDING_INVALID",
  );
});

test("launch authority: subfolder mount only, no whole-project fallback", () => {
  const root = "/proj";
  const targetPath = "/proj/src/a";
  assert.deepEqual(projectFolderReadOnlyMountArgs({ targetPath, projectRoot: root }), ["--ro-bind", targetPath, "/workspace"]);
  assert.equal(projectFolderTrustedCwd({ targetPath, projectRoot: root }), targetPath);
  // Whole-project and outside targets refuse; never fall back.
  for (const bad of ["/proj", "/proj2/a", "/etc", "/proj/../etc"]) {
    assert.throws(
      () => projectFolderReadOnlyMountArgs({ targetPath: bad, projectRoot: root }),
      (error) => error.code === "PROJECT_FOLDER_TARGET_MISMATCH",
    );
    assert.throws(
      () => projectFolderTrustedCwd({ targetPath: bad, projectRoot: root }),
      (error) => error.code === "PROJECT_FOLDER_TARGET_MISMATCH",
    );
  }
});

test("legacy mount preserved without a project scope", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "proj-folder-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "src", "a"), { recursive: true });
  const sub = path.join(dir, "src", "a");
  assert.deepEqual(projectReadOnlyMount(dir), ["--ro-bind", dir, "/workspace"]);
  const binding = await bindProjectFolder({ projectRoot: dir, relativePath: "src/a" });
  const scope = { projectRoot: dir, targetPath: sub, binding };
  const scoped = withProjectFolderReadOnlyWorkspace(scope, () => projectReadOnlyMount(sub));
  assert.deepEqual(scoped, ["--ro-bind", sub, "/workspace"]);
  assert.throws(() => withProjectFolderReadOnlyWorkspace(scope, () => projectReadOnlyMount(dir)),
    /project folder target changed/);
  // Project identity is retained while the mount is scope-relative.
  assert.throws(
    () => withProjectFolderReadOnlyWorkspace({ projectRoot: dir, targetPath: dir, binding }, () => {}),
    /project folder launch scope is invalid/,
  );
});

test("isolated scope: uses the exact binding and rejects the parent or a sibling", () => {
  const root = "/proj";
  const binding = fixtureBinding(root, "src/a");
  const arg = isolatedProjectFolderScopeArg({ binding, targetPath: "/proj/src/a" });
  assert.equal(arg, binding);
  for (const targetPath of [root, "/proj/src/b"]) {
    assert.throws(() => isolatedProjectFolderScopeArg({ binding, targetPath }),
      { code: "PROJECT_FOLDER_TARGET_MISMATCH" });
  }
});

test("a filtered read-only project view is attested against the granted folder, not the folder mount", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "proj-folder-view-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sub = path.join(dir, "src", "a");
  const view = path.join(dir, "view");
  mkdirSync(sub, { recursive: true });
  mkdirSync(view);
  const binding = await bindProjectFolder({ projectRoot: dir, relativePath: "src/a" });
  const scope = { projectRoot: dir, targetPath: sub, binding };
  const goodView = { root: view, projectRoot: sub, sourceIdentity: { dev: binding.identity.dev, ino: binding.identity.ino } };
  // A view built from the granted folder passes the scope checks and only then
  // reaches the process-identity requirement (pid 0 has none).
  await assert.rejects(withProjectFolderReadOnlyWorkspace(scope, () =>
    attestProjectMount(0, view, { writable: false, projectView: goodView })), /no live process identity/);
  for (const bad of [
    { ...goodView, projectRoot: dir },
    { ...goodView, root: dir },
    { ...goodView, sourceIdentity: { dev: "1", ino: "1" } },
    { ...goodView, sourceIdentity: null },
  ]) {
    await assert.rejects(withProjectFolderReadOnlyWorkspace(scope, () =>
      attestProjectMount(0, view, { writable: false, projectView: bad })), /project folder target changed/);
  }
  await assert.rejects(withProjectFolderReadOnlyWorkspace(scope, () =>
    attestProjectMount(0, view, { writable: true, projectView: goodView })), /project folder target changed/);
});
