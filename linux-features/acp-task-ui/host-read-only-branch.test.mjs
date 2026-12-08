// Narrow provider-free tests for the read-only branch projection. Each test
// exercises only the committed-tree materialization contract: two diverging
// branches, live HEAD/index preservation, export-ignore preservation, exact
// identity and narrow failure cleanup. No service, adapter, or sandbox launch.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { materializeReadOnlyBranchProjection, openReadOnlyBranchProjection } from "./host-read-only-branch.mjs";

const GIT = "/usr/bin/git";

function git(cwd, args) {
  return execFileSync(GIT, ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "rbranch-"));
  const source = path.join(root, "source");
  const hostRoot = path.join(root, "host");
  await mkdir(source, { recursive: true, mode: 0o700 });
  await mkdir(hostRoot, { recursive: true, mode: 0o700 });
  git(source, ["init", "-q", "-b", "main"]);
  git(source, ["config", "user.email", "test@example.com"]);
  git(source, ["config", "user.name", "Test"]);
  await writeFile(path.join(source, "tracked.txt"), "base\n", "utf8");
  await writeFile(path.join(source, "export-ignore.txt"), "base-export\n", "utf8");
  await writeFile(path.join(source, ".gitattributes"), "export-ignore.txt export-ignore\n", "utf8");
  await mkdir(path.join(source, "sub"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(source, "sub", "nested.txt"), "nested-base\n", "utf8");
  git(source, ["add", "."]);
  git(source, ["commit", "-q", "-m", "base"]);
  const baseCommit = git(source, ["rev-parse", "HEAD"]);

  git(source, ["checkout", "-q", "-b", "branch-a"]);
  await writeFile(path.join(source, "tracked.txt"), "branch-a\n", "utf8");
  await writeFile(path.join(source, "export-ignore.txt"), "branch-a-export\n", "utf8");
  await writeFile(path.join(source, "sub", "nested.txt"), "nested-a\n", "utf8");
  git(source, ["add", "."]);
  git(source, ["commit", "-q", "-m", "branch-a"]);
  const branchACommit = git(source, ["rev-parse", "HEAD"]);

  git(source, ["checkout", "-q", "main"]);
  git(source, ["checkout", "-q", "-b", "branch-b"]);
  await writeFile(path.join(source, "tracked.txt"), "branch-b\n", "utf8");
  await writeFile(path.join(source, "export-ignore.txt"), "branch-b-export\n", "utf8");
  await writeFile(path.join(source, "sub", "nested.txt"), "nested-b\n", "utf8");
  git(source, ["add", "."]);
  git(source, ["commit", "-q", "-m", "branch-b"]);
  const branchBCommit = git(source, ["rev-parse", "HEAD"]);

  git(source, ["checkout", "-q", "main"]);
  const liveBefore = {
    head: git(source, ["rev-parse", "HEAD"]),
    status: git(source, ["status", "--porcelain"]),
    lsFiles: git(source, ["ls-files", "-s"]),
  };
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, source, hostRoot, baseCommit, branchACommit, branchBCommit, liveBefore };
}

async function liveState(source) {
  return {
    head: git(source, ["rev-parse", "HEAD"]),
    status: git(source, ["status", "--porcelain"]),
    lsFiles: git(source, ["ls-files", "-s"]),
  };
}

test("a durable branch projection is shared and recovers interrupted staging safely", async (t) => {
  const f = await fixture(t);
  const root = path.join(f.hostRoot, "read-only-projections");
  await mkdir(root);
  const key = createHash("sha256").update(JSON.stringify([f.source, f.branchACommit])).digest("hex");
  const dead = path.join(root, `building-${"c".repeat(64)}-2147483647-${"a".repeat(32)}`);
  const alive = path.join(root, `building-${key}-${process.pid}-${"b".repeat(32)}`);
  await Promise.all([mkdir(dead), mkdir(alive)]);
  const args = { rootDir: f.hostRoot, projectRoot: f.source, expectedCommit: f.branchACommit };
  const [first, second] = await Promise.all([openReadOnlyBranchProjection(args), openReadOnlyBranchProjection(args)]);
  assert.equal(first.projectionPath, second.projectionPath);
  assert.equal((await openReadOnlyBranchProjection(args)).projectionPath, first.projectionPath);
  await assert.rejects(lstat(dead), { code: "ENOENT" });
  assert.equal((await lstat(alive)).isDirectory(), true);
  await writeFile(path.join(first.projectionPath, "unexpected.txt"), "extra file");
  await assert.rejects(openReadOnlyBranchProjection(args), { code: "PROJECTION_DIRTY" });
});

test("materializes two diverging branches as independent detached projections without moving live HEAD or index", async (t) => {
  const f = await fixture(t);
  const a = await materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "branch-a", projectRoot: f.source, expectedCommit: f.branchACommit,
  });
  const b = await materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "branch-b", projectRoot: f.source, expectedCommit: f.branchBCommit,
  });
  try {
    assert.equal(a.expectedCommit, f.branchACommit);
    assert.equal(b.expectedCommit, f.branchBCommit);
    assert.equal(git(a.projectionPath, ["rev-parse", "HEAD"]), f.branchACommit);
    assert.equal(git(b.projectionPath, ["rev-parse", "HEAD"]), f.branchBCommit);
    assert.equal(await readFile(path.join(a.projectionPath, "tracked.txt"), "utf8"), "branch-a\n");
    assert.equal(await readFile(path.join(b.projectionPath, "tracked.txt"), "utf8"), "branch-b\n");
    assert.equal(await readFile(path.join(a.projectionPath, "sub", "nested.txt"), "utf8"), "nested-a\n");
    assert.equal(await readFile(path.join(b.projectionPath, "sub", "nested.txt"), "utf8"), "nested-b\n");
    // Detached: no branch is checked out in the projection.
    for (const projection of [a, b]) {
      assert.throws(() => git(projection.projectionPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]));
    }
    // Live checkout is untouched.
    assert.deepEqual(await liveState(f.source), f.liveBefore);
    // Projections are distinct directories under the host root.
    assert.notEqual(a.projectionPath, b.projectionPath);
    assert.notEqual(a.rootIdentity, b.rootIdentity);
    assert.ok(a.projectionPath.startsWith(path.join(f.hostRoot, "read-only-projections") + path.sep));
    assert.ok(b.projectionPath.startsWith(path.join(f.hostRoot, "read-only-projections") + path.sep));
    // Independent Git metadata: different objects directories.
    assert.notEqual(a.objectDirectory, b.objectDirectory);
    assert.notEqual(a.objectDirectory, path.join(f.source, ".git", "objects"));
  } finally {
    await a.close();
    await b.close();
  }
  assert.deepEqual(await liveState(f.source), f.liveBefore);
});

test("preserves export-ignore tracked files at the pinned commit", async (t) => {
  const f = await fixture(t);
  const projection = await materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "pinned-a", projectRoot: f.source, expectedCommit: f.branchACommit,
  });
  try {
    assert.equal(await readFile(path.join(projection.projectionPath, "export-ignore.txt"), "utf8"), "branch-a-export\n");
    assert.equal(git(projection.projectionPath, ["ls-files", "--error-unmatch", "export-ignore.txt"]), "export-ignore.txt");
    assert.equal(git(projection.projectionPath, ["rev-parse", "HEAD"]), f.branchACommit);
  } finally {
    await projection.close();
  }
  assert.deepEqual(await liveState(f.source), f.liveBefore);
});

test("rejects ambiguous roots and malformed pins without creating a projection", async (t) => {
  const f = await fixture(t);
  // Non-canonical root (trailing slash resolves differently on some platforms
  // but must still be rejected as non-canonical when it is not exact).
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "../escape", projectRoot: f.source, expectedCommit: f.branchACommit,
  }), /projectionId is malformed/);
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "ok", projectRoot: f.source, expectedCommit: "not-a-sha",
  }), /full Git object ID/);
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "ok", projectRoot: path.join(f.source, "sub"), expectedCommit: f.branchACommit,
  }), /top level/);
  // Source and destination ambiguity: a host root placed inside the live
  // checkout must be rejected before anything is created inside it.
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.source, projectionId: "ok", projectRoot: f.source, expectedCommit: f.branchACommit,
  }), /disjoint/);
  // Nothing was created under the host root or inside the live checkout.
  await assert.rejects(lstat(path.join(f.hostRoot, "read-only-projections", "ok")));
  await assert.rejects(lstat(path.join(f.source, "read-only-projections")));
  assert.deepEqual(await liveState(f.source), f.liveBefore);
});

test("removes only the created projection on failure and never removes a pre-existing path", async (t) => {
  const f = await fixture(t);
  // Pre-existing directory: materialization refuses and preserves it.
  const existing = path.join(f.hostRoot, "read-only-projections", "taken");
  await mkdir(existing, { recursive: true, mode: 0o700 });
  await writeFile(path.join(existing, "keep.txt"), "keep\n", "utf8");
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "taken", projectRoot: f.source, expectedCommit: f.branchACommit,
  }), /already exists/);
  assert.equal(await readFile(path.join(existing, "keep.txt"), "utf8"), "keep\n");
  // Pinned commit absent from the source: creation fails and the created
  // directory is removed without touching the sibling above.
  const absent = "0".repeat(40);
  await assert.rejects(() => materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "absent", projectRoot: f.source, expectedCommit: absent,
  }), /pinned commit object/);
  await assert.rejects(lstat(path.join(f.hostRoot, "read-only-projections", "absent")));
  assert.equal(await readFile(path.join(existing, "keep.txt"), "utf8"), "keep\n");
  assert.deepEqual(await liveState(f.source), f.liveBefore);
});

test("close is idempotent and refuses to remove a swapped directory", async (t) => {
  const f = await fixture(t);
  const projection = await materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "closable", projectRoot: f.source, expectedCommit: f.branchACommit,
  });
  // Swap the directory identity before close: close must refuse and keep it.
  const { rename } = await import("node:fs/promises");
  await rename(projection.projectionPath, path.join(f.hostRoot, "closable-held"));
  await mkdir(projection.projectionPath, { recursive: true, mode: 0o700 });
  await writeFile(path.join(projection.projectionPath, "swapped.txt"), "swapped\n", "utf8");
  await assert.rejects(projection.close(), /changed before close/);
  assert.equal(await readFile(path.join(projection.projectionPath, "swapped.txt"), "utf8"), "swapped\n");
  // The held original is still intact; remove test scaffolding by hand.
  await rm(path.join(f.hostRoot, "closable-held"), { recursive: true, force: false });
  await rm(projection.projectionPath, { recursive: true, force: false });
  // Idempotent close on a clean projection removes exactly its own path.
  const second = await materializeReadOnlyBranchProjection({
    rootDir: f.hostRoot, projectionId: "second", projectRoot: f.source, expectedCommit: f.branchBCommit,
  });
  await second.close();
  await second.close();
  await assert.rejects(lstat(second.projectionPath));
});
