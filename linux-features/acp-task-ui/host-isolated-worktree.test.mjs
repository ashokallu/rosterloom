import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { access, chmod, lstat, mkdtemp, mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { bindProjectFolder } from "./host-project-folder.mjs";
import { isolatedGit, createIsolatedWorktree, createScopedIsolatedWorktree, removeRecordedIsolatedWorktree, verifyRecordedIsolatedWorktree, verifyRecordedScopedIsolatedWorktree, reuseRecordedIsolatedWorktree, refreshRecordedIsolatedWorktree, migrateIsolatedWorktreeChanges } from "./host-isolated-worktree.mjs";

const execFile = promisify(execFileCallback);
async function git(cwd, args) { return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout.trim(); }
async function fixture(contents = "base\n") {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-isolated-worktree-"));
  const source = path.join(root, "source");
  await mkdir(source); await git(source, ["init", "-q"]);
  await git(source, ["config", "user.name", "fixture"]); await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(path.join(source, "tracked.txt"), contents); await git(source, ["add", "."]); await git(source, ["commit", "-qm", "base"]);
  return { root, source, base: await git(source, ["rev-parse", "HEAD"]) };
}

test("host Git status does not refresh the index as a side effect", async () => {
  const f = await fixture();
  try {
    const tracked = path.join(f.source, "tracked.txt"), index = path.join(f.source, ".git", "index");
    const stale = new Date(Date.now() - 120_000);
    await utimes(tracked, stale, stale);
    const before = await readFile(index);
    assert.equal((await isolatedGit(f.source, ["status", "--porcelain=v1"])).stdout, "");
    const after = await readFile(index);

    // Prove this fixture actually exercises Git's optional index refresh.
    const older = new Date(Date.now() - 240_000);
    await utimes(tracked, older, older);
    const controlBefore = await readFile(index);
    await execFile("git", ["-C", f.source, "status", "--porcelain=v1"], {
      encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "1" },
    });
    const controlAfter = await readFile(index);
    assert.notDeepEqual(controlAfter, controlBefore, "control must refresh the stale index");
    assert.deepEqual(after, before, "read-only host observation must not rewrite the index");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("lifecycle never invokes a repository fsmonitor command", async () => {
  const f = await fixture();
  try {
    const sentinel = path.join(f.root, "executed");
    const monitor = path.join(f.root, "monitor");
    await writeFile(monitor, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    await git(f.source, ["config", "core.fsmonitor", monitor]);
    await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "monitor",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/monitor" });
    await assert.rejects(access(sentinel), /ENOENT/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("host commits ignore hooks and injected Git environment; filters fail closed", async () => {
  const f = await fixture();
  const previous = process.env.GIT_CONFIG_COUNT;
  const key = process.env.GIT_CONFIG_KEY_0, value = process.env.GIT_CONFIG_VALUE_0;
  try {
    const sentinel = path.join(f.root, "executed");
    await writeFile(path.join(f.source, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.worktree";
    process.env.GIT_CONFIG_VALUE_0 = f.root;
    await writeFile(path.join(f.source, "tracked.txt"), "edited\n");
    await isolatedGit(f.source, ["add", "tracked.txt"]);
    await assert.rejects(isolatedGit(f.source, ["commit", "-qm", "missing identity"]), /explicit user.name/);
    await isolatedGit(f.source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "safe host commit"]);
    await assert.rejects(access(sentinel), /ENOENT/);
    assert.equal((await isolatedGit(f.source, ["status", "--porcelain"])).stdout, "");
    // Configure through an explicit sanitized environment while injection is set.
    await isolatedGit(f.source, ["config", "filter.unsafe.clean", "touch " + sentinel]);
    await assert.rejects(isolatedGit(f.source, ["add", "."]), /executable filters/);
    await assert.rejects(access(sentinel), /ENOENT/);
  } finally {
    for (const [k, v] of [["GIT_CONFIG_COUNT", previous], ["GIT_CONFIG_KEY_0", key], ["GIT_CONFIG_VALUE_0", value]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(f.root, { recursive: true, force: true });
  }
});

test("per-worktree configuration cannot bypass the executable config guard", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    await writeFile(path.join(f.source, ".git", "config.worktree"), '[filter "attack"]\nclean = false\n');
    await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /executable filters/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("benign worktree configuration supports an independent clone from a linked checkout", async () => {
  const f = await fixture();
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await mkdir(path.join(repository, "tmp/worktrees"), { recursive: true });
  const scratch = await mkdtemp(path.join(repository, "tmp/worktrees/git-clone-test-"));
  const linked = path.join(scratch, "linked");
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    await git(f.source, ["worktree", "add", "-qb", "linked-fixture", linked, "HEAD"]);
    // No config.worktree exists initially; Git's absent configuration is valid.
    assert.equal((await isolatedGit(linked, ["status", "--porcelain"])).stdout, "");
    await git(linked, ["config", "--worktree", "core.autocrlf", "false"]);
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "linked",
      sourcePath: linked, baseHead: f.base, branch: "acp/child/linked" });
    assert.equal(await git(copy.worktreePath, ["rev-parse", "HEAD"]), f.base);
    assert.notEqual(copy.objectDirectory, await git(linked, ["rev-parse", "--git-path", "objects"]));
    await writeFile(path.join(copy.worktreePath, "tracked.txt"), "child edit\n");
    assert.equal(await readFile(path.join(linked, "tracked.txt"), "utf8"), "base\n");
  } finally {
    await git(f.source, ["worktree", "remove", "--force", linked]).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
});

test("worktree config includes, diff commands, redirects and symlinks fail closed", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["config", "extensions.worktreeConfig", "true"]);
    const config = path.join(f.source, ".git", "config.worktree");
    for (const text of ['[include]\npath = missing\n', '[diff "attack"]\ntextconv = false\n',
      '[core]\nworktree = ..\n', '[core]\nsshCommand = false\n']) {
      await writeFile(config, text);
      await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /executable filters|unsafe.*configuration/i);
    }
    await rm(config);
    await symlink(path.join(f.source, ".git", "config"), config);
    await assert.rejects(isolatedGit(f.source, ["status", "--porcelain"]), /unsafe.*configuration/i);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("isolated lifecycle creates an independent clone at exact source HEAD and child branch", async () => {
  const f = await fixture();
  try {
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "child-1",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/child-1" });
    assert.equal(copy.worktreePath, path.join(f.root, "state", "worktrees", "child-1"));
    assert.equal(await git(copy.worktreePath, ["rev-parse", "HEAD"]), f.base);
    assert.equal(await git(copy.worktreePath, ["branch", "--show-current"]), "acp/child/child-1");
    await assert.rejects(readFile(path.join(copy.objectDirectory, "info", "alternates")), /ENOENT/);
    await writeFile(path.join(copy.worktreePath, "child.txt"), "child\n"); await git(copy.worktreePath, ["add", "."]);
    await git(copy.worktreePath, ["commit", "-qm", "child write"]);
    assert.equal(await readFile(path.join(f.source, "tracked.txt"), "utf8"), "base\n");
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), f.base);
    assert.equal(await git(f.source, ["status", "--porcelain"]), "");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("commit-pinned clones preserve staged, unstaged, untracked and later source edits", async () => {
  const f = await fixture();
  try {
    const tracked = path.join(f.source, "tracked.txt");
    await writeFile(tracked, "staged\n");
    await git(f.source, ["add", "tracked.txt"]);
    await writeFile(tracked, "unstaged\n");
    await writeFile(path.join(f.source, "untracked.txt"), "untracked\n");
    const status = await git(f.source, ["status", "--porcelain"]);
    const index = await readFile(path.join(f.source, ".git", "index"));
    const copy = await createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/dirty" });
    assert.equal(await readFile(path.join(copy.worktreePath, "tracked.txt"), "utf8"), "base\n");
    await assert.rejects(access(path.join(copy.worktreePath, "untracked.txt")), /ENOENT/);
    assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index);
    assert.equal(await git(f.source, ["status", "--porcelain"]), status);
    assert.equal(await readFile(tracked, "utf8"), "unstaged\n");
    assert.equal(await readFile(path.join(f.source, "untracked.txt"), "utf8"), "untracked\n");
    await writeFile(tracked, "concurrent edit\n");
    await writeFile(path.join(copy.worktreePath, "tracked.txt"), "child edit\n");
    await git(copy.worktreePath, ["add", "."]);
    await git(copy.worktreePath, ["commit", "-qm", "isolated child edit"]);
    assert.equal(await readFile(tracked, "utf8"), "concurrent edit\n");
    assert.equal(await git(f.source, ["show", ":tracked.txt"]), "staged");
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), f.base);
    assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index);
    await verifyRecordedIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      ...copy, worktreePath: copy.worktreePath });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("lifecycle rejects changed source HEAD and colliding destinations", async () => {
  const f = await fixture();
  try {
    await assert.rejects(createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "dirty",
      sourcePath: f.source, baseHead: "0".repeat(40), branch: "acp/child/dirty" }), /HEAD no longer matches/);
    await mkdir(path.join(f.root, "state", "worktrees", "collision"), { recursive: true });
    await assert.rejects(createIsolatedWorktree({ rootDir: path.join(f.root, "state"), childId: "collision",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/collision" }), /already exists/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("reconstruction pins the saved base after the authorized source advances", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.source, 'tmp');
    const parent = path.join(rootDir, 'worktrees');
    await mkdir(parent, { recursive: true });
    const info = await lstat(parent, { bigint: true });
    await git(f.source, ['commit', '--allow-empty', '-m', 'advance source']);
    const sourceHead = await git(f.source, ['rev-parse', 'HEAD']);
    await writeFile(path.join(f.source, 'untracked.txt'), 'owner edit');
    const options = {
      rootDir, childId: 'ct_reconstruction', branch: 'acp/child/ct_reconstruction',
      sourcePath: f.source, baseHead: f.base, expectedWorktreesIdentity: `${info.dev}:${info.ino}`,
      reconstructionSourceHead: sourceHead,
    };
    await assert.rejects(createIsolatedWorktree({ ...options, reconstructionSourceHead: f.base }), { code: 'SOURCE_IDENTITY' });
    await assert.rejects(createIsolatedWorktree({ ...options, expectedWorktreesIdentity: null }), { code: 'INVALID_INPUT' });
    const tree = await git(f.source, ['rev-parse', 'HEAD^{tree}']);
    const unrelatedBase = await git(f.source, ['commit-tree', tree, '-m', 'unrelated root']);
    await assert.rejects(createIsolatedWorktree({ ...options, baseHead: unrelatedBase }), { code: 'SOURCE_IDENTITY' });
    const copy = await createIsolatedWorktree(options);
    assert.equal(await git(copy.worktreePath, ['rev-parse', 'HEAD']), f.base);
    await assert.rejects(access(path.join(copy.worktreePath, 'untracked.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(f.source, 'untracked.txt'), 'utf8'), 'owner edit');
    assert.equal(await git(f.source, ['rev-parse', 'HEAD']), sourceHead);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a failed checkout removes its invocation-owned partial clone", async () => {
  const f = await fixture();
  const rootDir = path.join(f.root, "state");
  try {
    await assert.rejects(createIsolatedWorktree({ rootDir, childId: "partial",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/bad..branch" }), /Git refused/);
    await assert.rejects(access(path.join(rootDir, "worktrees", "partial")), /ENOENT/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("record-bound cleanup refuses mismatched paths and removes only its recorded clone", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.root, "state");
    const copy = await createIsolatedWorktree({ rootDir, childId: "child-2", sourcePath: f.source,
      baseHead: f.base, branch: "acp/child/child-2" });
    const record = { childId: "child-2", targetMode: "isolated-worktree", worktree: { cleanupEligible: true,
      sourcePath: f.source, sourceBranch: copy.sourceBranch, baseHead: f.base,
      branch: copy.branch, path: copy.worktreePath } };
    await writeFile(path.join(copy.worktreePath, "committed.txt"), "child commit\n");
    await git(copy.worktreePath, ["add", "committed.txt"]);
    await git(copy.worktreePath, ["commit", "-qm", "child commit"]);
    await verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId, ...record.worktree, worktreePath: record.worktree.path });
    await assert.rejects(removeRecordedIsolatedWorktree({ ...record, worktree: { ...record.worktree, path: f.source } }, { rootDir }), /not its child-root path/);
    await assert.rejects(removeRecordedIsolatedWorktree({ ...record, childId: "../source" }, { rootDir }), /childId is malformed/);
    const other = await fixture("unrelated\n");
    try {
      await assert.rejects(verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId,
        ...record.worktree, sourcePath: other.source, worktreePath: record.worktree.path }),
      /does not contain the recorded base commit/);
    } finally { await rm(other.root, { recursive: true, force: true }); }
    assert.deepEqual(await removeRecordedIsolatedWorktree(record, { rootDir }), { removed: copy.worktreePath });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("verification and cleanup refuse a symlinked worktrees parent", async () => {
  const f = await fixture();
  try {
    const rootDir = path.join(f.root, "state");
    const copy = await createIsolatedWorktree({ rootDir, childId: "child-parent",
      sourcePath: f.source, baseHead: f.base, branch: "acp/child/child-parent" });
    const outside = path.join(f.root, "outside-worktrees");
    await rename(path.join(rootDir, "worktrees"), outside);
    await symlink(outside, path.join(rootDir, "worktrees"), "dir");
    const record = { childId: "child-parent", targetMode: "isolated-worktree", worktree: {
      cleanupEligible: true, sourcePath: f.source, sourceBranch: copy.sourceBranch,
      baseHead: f.base, branch: copy.branch, path: copy.worktreePath } };
    await assert.rejects(verifyRecordedIsolatedWorktree({ rootDir, childId: record.childId,
      ...record.worktree, worktreePath: record.worktree.path }), /worktrees root must be a real directory/);
    await assert.rejects(removeRecordedIsolatedWorktree(record, { rootDir }),
      /worktrees root must be a real directory/);
    await access(path.join(outside, "child-parent", ".git"));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// Focused checks for the batched readback and the verification chains.
// Each case pins one fail-closed branch that a batching or ordering change
// could disturb.
async function recordedClone(f, childId) {
  const sourceBranch = await git(f.source, ["symbolic-ref", "--short", "HEAD"]);
  const rootDir = path.join(f.root, "state");
  const copy = await createIsolatedWorktree({ rootDir, childId, sourcePath: f.source, baseHead: f.base, branch: `acp/child/${childId}` });
  const verifyArgs = { rootDir, childId, sourcePath: f.source, sourceBranch, baseHead: f.base,
    branch: copy.branch, worktreePath: copy.worktreePath };
  return { copy, verifyArgs };
}

test("recorded verification reports the source identity failure before a clone failure", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "both-bad");
    // Source: the recorded base is no longer on the recorded source branch.
    await git(f.source, ["checkout", "-q", "--orphan", "unrelated"]);
    await git(f.source, ["commit", "-q", "--allow-empty", "-m", "unrelated root"]);
    // Clone: its checked-out branch no longer matches the recorded child branch.
    await git(copy.worktreePath, ["checkout", "-q", "-B", "elsewhere"]);
    await assert.rejects(verifyRecordedIsolatedWorktree({ ...verifyArgs, sourceBranch: "unrelated" }),
      /recorded base is not an ancestor of the recorded source branch/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("recorded verification reports a clone branch mismatch while the source is valid", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "branch-drift");
    await git(copy.worktreePath, ["checkout", "-q", "-B", "elsewhere"]);
    await assert.rejects(verifyRecordedIsolatedWorktree(verifyArgs), /clone branch differs from its recorded child branch/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("recorded verification refuses redirected, alternate or shared clone storage", async () => {
  const cases = [
    ["objects", async (gitDir, outside) => {
      await rename(path.join(gitDir, "objects"), outside); await symlink(outside, path.join(gitDir, "objects"));
    }, /objects are redirected/],
    ["refs", async (gitDir, outside) => {
      await rename(path.join(gitDir, "refs"), outside); await symlink(outside, path.join(gitDir, "refs"));
    }, /redirects ref writes outside its own/],
    ["alternates", async (gitDir) => {
      await mkdir(path.join(gitDir, "objects", "info"), { recursive: true });
      await writeFile(path.join(gitDir, "objects", "info", "alternates"), "/nonexistent-alternate\n");
    }, /has object alternates/],
    ["shared", async (gitDir, outside, copy) => {
      await git(copy.worktreePath, ["config", "core.sharedRepository", "true"]);
    }, /enables shared Git repository mode/],
  ];
  for (const [name, mutate, message] of cases) {
    const f = await fixture();
    try {
      const { copy, verifyArgs } = await recordedClone(f, `storage-${name}`);
      await mutate(path.join(copy.worktreePath, ".git"), path.join(f.root, `outside-${name}`), copy);
      await assert.rejects(verifyRecordedIsolatedWorktree(verifyArgs), message, name);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test("recorded verification accepts a clone that advanced past its recorded base", async () => {
  const f = await fixture();
  try {
    const { copy, verifyArgs } = await recordedClone(f, "advanced");
    await git(copy.worktreePath, ["-c", "user.name=Clone", "-c", "user.email=clone@example.invalid",
      "commit", "-q", "--allow-empty", "-m", "child work"]);
    const verified = await verifyRecordedIsolatedWorktree(verifyArgs);
    assert.notEqual(verified.head, f.base);
    assert.equal(verified.branch, copy.branch);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("migration preserves old checkout and copies branch commits, edits, deletions, modes and non-ignored untracked files", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["branch", "-M", "main"]);
    await mkdir(path.join(f.source, "sub"));
    await writeFile(path.join(f.source, "sub/keep.txt"), "keep\n");
    await writeFile(path.join(f.source, ".gitignore"), "ignored.log\n");
    await git(f.source, ["add", "."]);
    await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial layout"]);
    const baseHead = await git(f.source, ["rev-parse", "HEAD"]);
    const rootDir = path.join(f.root, "state");

    const oldCopy = await createIsolatedWorktree({
      rootDir, childId: "old-child", sourcePath: f.source, baseHead, branch: "acp/child/old-child",
    });
    await git(oldCopy.worktreePath, ["switch", "-q", "-c", "agent-drift"]);
    await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "committed v1\n");
    await git(oldCopy.worktreePath, ["rm", "-q", "sub/keep.txt"]);
    await git(oldCopy.worktreePath, ["add", "tracked.txt"]);
    await git(oldCopy.worktreePath, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "agent drift commit"]);
    // Further unstaged modification + executable untracked script + ignored artifact.
    await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "working v2\n");
    await mkdir(path.join(oldCopy.worktreePath, "bin"));
    await writeFile(path.join(oldCopy.worktreePath, "bin/run.sh"), "#!/bin/sh\necho ok\n");
    await chmod(path.join(oldCopy.worktreePath, "bin/run.sh"), 0o755);
    await writeFile(path.join(oldCopy.worktreePath, "ignored.log"), "do-not-migrate\n");
    const oldHeadBefore = await git(oldCopy.worktreePath, ["rev-parse", "HEAD"]);
    const oldInoBefore = (await stat(oldCopy.worktreePath)).ino;

    // Advance source checkout cleanly on the same branch.
    await writeFile(path.join(f.source, "upstream.txt"), "from upstream\n");
    await git(f.source, ["add", "upstream.txt"]);
    await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream advance"]);
    const freshHead = await git(f.source, ["rev-parse", "HEAD"]);
    const freshCopy = await createIsolatedWorktree({
      rootDir, childId: "fresh-child", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/fresh-child",
    });

    const receipt = await migrateIsolatedWorktreeChanges({
      rootDir,
      oldWorktree: {
        path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
        baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
        gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
      },
      freshWorktree: {
        path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
        baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
        gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
      },
      scopePrefixes: ["tracked.txt", "sub", "bin"],
    });

    assert.equal(receipt.migrated, true);
    assert.deepEqual([...receipt.migratedFiles], ["bin/run.sh", "tracked.txt"]);
    assert.deepEqual([...receipt.deletedFiles], ["sub/keep.txt"]);
    assert.equal(receipt.migratedCount, 3);
    assert.match(receipt.migrationDigest, /^[a-f0-9]{64}$/);

    // Fresh checkout received all in-scope edits, modes and deletions, keeping upstream.txt and omitting ignored.log.
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "tracked.txt"), "utf8"), "working v2\n");
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "bin/run.sh"), "utf8"), "#!/bin/sh\necho ok\n");
    assert.ok(((await lstat(path.join(freshCopy.worktreePath, "bin/run.sh"))).mode & 0o111) !== 0);
    assert.equal(await readFile(path.join(freshCopy.worktreePath, "upstream.txt"), "utf8"), "from upstream\n");
    await assert.rejects(lstat(path.join(freshCopy.worktreePath, "sub/keep.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(path.join(freshCopy.worktreePath, "ignored.log")), { code: "ENOENT" });

    // Old checkout remains untouched.
    assert.equal((await stat(oldCopy.worktreePath)).ino, oldInoBefore);
    assert.equal(await git(oldCopy.worktreePath, ["rev-parse", "HEAD"]), oldHeadBefore);
    assert.equal(await git(oldCopy.worktreePath, ["branch", "--show-current"]), "agent-drift");
    assert.equal(await readFile(path.join(oldCopy.worktreePath, "tracked.txt"), "utf8"), "working v2\n");
    assert.equal(await readFile(path.join(oldCopy.worktreePath, "ignored.log"), "utf8"), "do-not-migrate\n");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("migration handles already-landed edits and fails closed on conflicts, scope, symlinks, staged divergence and bad ancestry", async () => {
  // 1. Already landed upstream change produces empty op list without conflict.
  {
    const f = await fixture();
    try {
      await git(f.source, ["branch", "-M", "main"]);
      const baseHead = f.base;
      const rootDir = path.join(f.root, "state");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: "old-landed", sourcePath: f.source, baseHead, branch: "acp/child/old-landed",
      });
      await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "same-edit\n");
      await writeFile(path.join(f.source, "tracked.txt"), "same-edit\n");
      await git(f.source, ["add", "tracked.txt"]);
      await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream same edit"]);
      const freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: "fresh-landed", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/fresh-landed",
      });
      const receipt = await migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: {
          path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
          baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
          gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
        },
        freshWorktree: {
          path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
          baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
          gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
        },
      });
      assert.deepEqual([...receipt.alreadyLandedFiles], ["tracked.txt"]);
      assert.equal(receipt.migratedCount, 0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }

  // 2. Conflict vs Out-of-scope vs Symlink vs Staged divergence vs Non-ancestor base.
  for (const kind of ["conflict", "scope", "symlink", "staged", "ancestry"]) {
    const f = await fixture();
    try {
      await git(f.source, ["branch", "-M", "main"]);
      const baseHead = f.base;
      const rootDir = path.join(f.root, "state");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: `old-${kind}`, sourcePath: f.source, baseHead, branch: `acp/child/old-${kind}`,
      });
      let freshHead = baseHead;
      if (kind === "conflict") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "child version\n");
        await writeFile(path.join(f.source, "tracked.txt"), "upstream different\n");
        await git(f.source, ["add", "tracked.txt"]);
        await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "upstream conflict"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      } else if (kind === "scope") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "outside src\n");
      } else if (kind === "symlink") {
        await symlink("/etc/passwd", path.join(oldCopy.worktreePath, "evil-link"));
      } else if (kind === "staged") {
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "staged\n");
        await git(oldCopy.worktreePath, ["add", "tracked.txt"]);
        await writeFile(path.join(oldCopy.worktreePath, "tracked.txt"), "unstaged\n");
      } else if (kind === "ancestry") {
        await git(f.source, ["checkout", "-q", "--orphan", "rewritten"]);
        await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "unrelated"]);
        await git(f.source, ["branch", "-M", "rewritten", "main"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      }
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: `fresh-${kind}`, sourcePath: f.source, baseHead: freshHead, branch: `acp/child/fresh-${kind}`,
      });
      const expectedErr = {
        conflict: { code: "MIGRATION_CONFLICT" },
        scope: { code: "MIGRATION_OUT_OF_SCOPE" },
        symlink: { code: "MIGRATION_UNSUPPORTED_ENTRY" },
        staged: { code: "MIGRATION_STAGED_DIVERGENCE" },
        ancestry: { code: "BASE_NOT_ANCESTOR" },
      }[kind];
      await assert.rejects(migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: {
          path: oldCopy.worktreePath, sourcePath: oldCopy.sourcePath, sourceBranch: oldCopy.sourceBranch,
          baseHead: oldCopy.baseHead, rootIdentity: oldCopy.rootIdentity,
          gitIdentity: oldCopy.gitIdentity, objectsIdentity: oldCopy.objectsIdentity,
        },
        freshWorktree: {
          path: freshCopy.worktreePath, sourcePath: freshCopy.sourcePath, sourceBranch: freshCopy.sourceBranch,
          baseHead: freshCopy.baseHead, branch: freshCopy.branch, rootIdentity: freshCopy.rootIdentity,
          gitIdentity: freshCopy.gitIdentity, objectsIdentity: freshCopy.objectsIdentity,
        },
        ...(kind === "scope" ? { scopePrefixes: ["src"] } : {}),
      }), expectedErr);
      if (kind === "conflict") {
        assert.equal(await readFile(path.join(freshCopy.worktreePath, "tracked.txt"), "utf8"), "upstream different\n");
        assert.equal(await readFile(path.join(oldCopy.worktreePath, "tracked.txt"), "utf8"), "child version\n");
      }
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test("migration preserves staged and committed renames and detects a destination conflict", async () => {
  for (const kind of ["staged", "committed", "conflict"]) {
    const f = await fixture();
    try {
      const rootDir = path.join(f.root, "copies");
      const oldCopy = await createIsolatedWorktree({
        rootDir, childId: "rename-old", sourcePath: f.source, baseHead: f.base, branch: "acp/child/rename-old",
      });
      await git(oldCopy.worktreePath, ["config", "diff.renames", "true"]);
      await git(oldCopy.worktreePath, ["mv", "tracked.txt", "renamed.txt"]);
      if (kind === "committed") {
        await git(oldCopy.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "rename"]);
      }
      let freshHead = f.base;
      if (kind === "conflict") {
        await writeFile(path.join(f.source, "renamed.txt"), "different upstream content");
        await git(f.source, ["add", "renamed.txt"]);
        await git(f.source, ["commit", "-m", "destination exists"]);
        freshHead = await git(f.source, ["rev-parse", "HEAD"]);
      }
      const freshCopy = await createIsolatedWorktree({
        rootDir, childId: "rename-fresh", sourcePath: f.source, baseHead: freshHead, branch: "acp/child/rename-fresh",
      });
      const migrate = () => migrateIsolatedWorktreeChanges({
        rootDir,
        oldWorktree: { ...oldCopy, path: oldCopy.worktreePath },
        freshWorktree: { ...freshCopy, path: freshCopy.worktreePath },
      });
      if (kind === "conflict") {
        await assert.rejects(migrate, { code: "MIGRATION_CONFLICT" });
        assert.equal(await readFile(path.join(freshCopy.worktreePath, "renamed.txt"), "utf8"), "different upstream content");
        await lstat(path.join(freshCopy.worktreePath, "tracked.txt"));
      } else {
        const receipt = await migrate();
        assert.deepEqual(receipt.deletedFiles, ["tracked.txt"]);
        await assert.rejects(lstat(path.join(freshCopy.worktreePath, "tracked.txt")), { code: "ENOENT" });
        assert.deepEqual(await readFile(path.join(freshCopy.worktreePath, "renamed.txt")),
          await readFile(path.join(oldCopy.worktreePath, "renamed.txt")));
      }
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Scoped isolated-worktree tests
//
// The scoped mechanism materializes only tracked files of a single directory
// at the pinned revision, flat at a fresh isolated repository. These tests
// pin the isolation shape: no sibling files, no parent Git history, no
// alternates/remotes, fail-closed on hostile subtrees, and explicit
// unsupported reuse/refresh/handoff.

async function scopedFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-scoped-worktree-"));
  const source = path.join(root, "source");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "-q"]);
  await git(source, ["config", "user.name", "fixture"]);
  await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await git(source, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(source, "sibling.txt"), "sibling\n");
  await mkdir(path.join(source, "sub", "nested"), { recursive: true });
  await writeFile(path.join(source, "sub", "file1.txt"), "sub1\n");
  await writeFile(path.join(source, "sub", "nested", "file2.txt"), "nested\n");
  await writeFile(path.join(source, "sub", "run.sh"), "#!/bin/sh\necho ok\n");
  await chmod(path.join(source, "sub", "run.sh"), 0o755);
  await writeFile(path.join(source, "sibling-deep.txt"), "deep sibling\n");
  await mkdir(path.join(source, "outside"), { recursive: true });
  await writeFile(path.join(source, "outside", "secret.txt"), "secret\n");
  await writeFile(path.join(source, ".gitignore"), "ignored.log\n");
  await writeFile(path.join(source, "ignored.log"), "do-not-migrate\n");
  await git(source, ["add", "."]);
  // ignored.log is gitignored, so it is not tracked; the scoped subtree must
  // not include untracked or ignored files.
  await writeFile(path.join(source, "sub", ".gitignore"), "file1.txt\n");
  await git(source, ["add", "sub/.gitignore"]);
  await git(source, ["commit", "-qm", "base scoped fixture"]);
  const base = await git(source, ["rev-parse", "HEAD"]);
  const branch = await git(source, ["symbolic-ref", "--short", "HEAD"]);
  const rootInfo = await lstat(source, { bigint: true });
  const subInfo = await lstat(path.join(source, "sub"), { bigint: true });
  const projectFolder = {
    relativePath: "sub",
    projectRoot: source,
    rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`,
    identity: `${subInfo.dev}:${subInfo.ino}`,
  };
  return { root, source, base, sourceBranch: branch, projectFolder };
}

function scopedRootDir(f, childId) {
  return path.join(f.root, "state");
}

test("scoped creation materializes only the subtree flat with a fresh repository", async () => {
  const f = await scopedFixture();
  const binding = await bindProjectFolder({ projectRoot: f.source, relativePath: f.projectFolder.relativePath });
  try {
    const rootDir = scopedRootDir(f, "scoped-success");
    const created = await createScopedIsolatedWorktree({
      rootDir,
      childId: "scoped-success",
      sourcePath: f.source,
      baseHead: f.base,
      branch: "acp/child/scoped-success",
      projectFolder: binding,
    });
    assert.equal(created.scopeKind, "scoped-isolated");
    assert.equal(created.relativePath, "sub");
    assert.equal(created.projectRoot, f.source);
    assert.equal(created.baseHead, f.base);
    assert.equal(created.sourceBranch, f.sourceBranch);
    assert.equal(created.branch, "acp/child/scoped-success");
    assert.equal(created.worktreePath, path.join(rootDir, "worktrees", "scoped-success"));
    assert.ok(typeof created.subtreeOid === "string" && /^[0-9a-f]{40,64}$/.test(created.subtreeOid));
    assert.ok(typeof created.scopedHead === "string" && /^[0-9a-f]{40,64}$/.test(created.scopedHead));
    assert.equal(typeof created.fileCount, "number");
    assert.ok(created.fileCount >= 3);
    // Flat materialization: sub/* becomes scoped root/*
    assert.equal(await readFile(path.join(created.worktreePath, "file1.txt"), "utf8"), "sub1\n");
    assert.equal(await readFile(path.join(created.worktreePath, "nested", "file2.txt"), "utf8"), "nested\n");
    // Executable bit preserved.
    assert.ok(((await lstat(path.join(created.worktreePath, "run.sh"))).mode & 0o111) !== 0);
    // No sibling, no parent, no ignored files.
    await assert.rejects(readFile(path.join(created.worktreePath, "sibling.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(created.worktreePath, "sibling-deep.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(created.worktreePath, "outside", "secret.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(created.worktreePath, "ignored.log")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(created.worktreePath, "sub", "file1.txt")), { code: "ENOENT" });
    // ls-tree shows only subtree.
    const scopedNames = (await git(created.worktreePath, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n").filter(Boolean).sort();
    assert.deepEqual(scopedNames, [".gitignore", "file1.txt", "nested/file2.txt", "run.sh"]);
    // Fresh object store: no alternates, no shared, HEAD tree equals subtreeOid.
    await assert.rejects(readFile(path.join(created.objectDirectory, "info", "alternates")), { code: "ENOENT" });
    assert.equal(await git(created.worktreePath, ["config", "--get", "core.sharedRepository"]).catch(() => ""), "");
    assert.equal(await git(created.worktreePath, ["rev-parse", "HEAD^{tree}"]).then((v) => v.trim()), created.subtreeOid.trim());
    // No remotes, single root commit.
    assert.equal(await git(created.worktreePath, ["remote"]), "");
    assert.equal(await git(created.worktreePath, ["rev-list", "--count", "HEAD"]), "1");
    // Scoped repository does not resolve sibling or parent objects.
    const siblingOid = await git(f.source, ["rev-parse", `${f.base}^{tree}`]).then((v) => v.trim());
    // sibling tracked files are not present in scoped history (tree mismatch already proves it,
    // but also ensure the scoped repo does not have any commit from the source history).
    await assert.rejects(execFile("git", ["-C", created.worktreePath, "cat-file", "-e", `${f.base}^{commit}`]).catch(() => { throw { code: "notfound" }; }), /.*/);
    // Verify that the scoped clone's Git directory is not shared with source.
    const sourceObjects = await git(f.source, ["rev-parse", "--git-path", "objects"]).then((p) => path.join(f.source, p));
    assert.notEqual(created.objectDirectory, sourceObjects);
    // Same-session verify passes.
    const verified = await verifyRecordedScopedIsolatedWorktree({
      rootDir, childId: "scoped-success", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
      baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
      projectFolder: created.projectFolder, expectedScopedHead: created.scopedHead, expectedSubtreeOid: created.subtreeOid,
      expectedRootIdentity: created.rootIdentity, expectedGitIdentity: created.gitIdentity, expectedObjectsIdentity: created.objectsIdentity,
    });
    assert.equal(verified.path, created.worktreePath);
    assert.equal(verified.head, created.scopedHead);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a recorded scoped snapshot still verifies after its live source folder is replaced", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-replaced");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "scoped-replaced", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/scoped-replaced", projectFolder: f.projectFolder,
    });
    const live = path.join(created.sourcePath, created.projectFolder.relativePath);
    await rename(live, `${live}.moved`);
    await mkdir(live);
    await writeFile(path.join(live, ".git"), "gitdir: elsewhere\n");
    const verified = await verifyRecordedScopedIsolatedWorktree({
      rootDir, childId: "scoped-replaced", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
      baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
      projectFolder: created.projectFolder, expectedScopedHead: created.scopedHead,
      expectedSubtreeOid: created.subtreeOid,
    });
    assert.equal(verified.path, created.worktreePath);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("scoped verification ignores the live source folder identity but still binds the source checkout root", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-verify");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "scoped-verify", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/scoped-verify", projectFolder: f.projectFolder,
    });
    // Recorded verification is anchored to the snapshot, not the live source
    // folder, whose identity is provenance. The source checkout root still
    // gates a follow-up: its history anchors the recorded base.
    const recorded = {
      rootDir, childId: "scoped-verify", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
      baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
      expectedScopedHead: created.scopedHead,
    };
    const staleLive = await verifyRecordedScopedIsolatedWorktree({
      ...recorded, projectFolder: { ...created.projectFolder, identity: "0:0" } });
    assert.equal(staleLive.path, created.worktreePath);
    const rootReplaced = { code: "SOURCE_IDENTITY", message: /source checkout root was replaced/ };
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({
        ...recorded, projectFolder: { ...created.projectFolder, rootIdentity: "0:0" } }),
      rootReplaced,
    );
    // An identical copy at the same path is a different checkout.
    const original = `${f.source}.original`;
    await rename(f.source, original);
    await execFile("cp", ["-a", original, f.source]);
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({ ...recorded, projectFolder: created.projectFolder }), rootReplaced);
    await rm(f.source, { recursive: true });
    await rename(original, f.source);
    await verifyRecordedScopedIsolatedWorktree({ ...recorded, projectFolder: created.projectFolder });
    // A binding for a different project root is still refused.
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({
        ...recorded, projectFolder: { ...created.projectFolder, projectRoot: path.join(f.source, "other") } }),
      { code: "SOURCE_IDENTITY" },
    );
    // Missing binding fails closed.
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({
        rootDir, childId: "scoped-verify", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
        baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
        expectedScopedHead: created.scopedHead,
      }),
      { code: "INVALID_SCOPE" },
    );
    // Stale scoped head fails closed.
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({
        rootDir, childId: "scoped-verify", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
        baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
        projectFolder: created.projectFolder, expectedScopedHead: "0".repeat(40),
      }),
      /HEAD differs/,
    );
    // Stale subtree OID fails closed (recorded OID does not match pinned parent subtree).
    const staleOid = "0".repeat(created.subtreeOid.length);
    await assert.rejects(
      verifyRecordedScopedIsolatedWorktree({
        rootDir, childId: "scoped-verify", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
        baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
        projectFolder: created.projectFolder, expectedSubtreeOid: staleOid,
      }),
      /TREE_MISMATCH|subtree OID/,
    );
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("scoped creation rejects .git alias and hostile relative paths fail-closed", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "alias");
    // .git as relativePath
    const rootInfo = await lstat(f.source, { bigint: true });
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "alias-git", sourcePath: f.source, baseHead: f.base, branch: "acp/child/alias-git",
        projectFolder: { relativePath: ".git", projectRoot: f.source, rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: "0:0" },
      }),
      /relativePath/,
    );
    // nested .git component
    const subInfo = await lstat(path.join(f.source, "sub"), { bigint: true });
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "alias-nested", sourcePath: f.source, baseHead: f.base, branch: "acp/child/alias-nested",
        projectFolder: { relativePath: "sub/.git", projectRoot: f.source, rootIdentity: `${(await lstat(f.source, { bigint: true })).dev}:${(await lstat(f.source, { bigint: true })).ino}`, identity: `${subInfo.dev}:${subInfo.ino}` },
      }),
      /relativePath/,
    );
    // escape attempts
    for (const evil of ["../outside", "sub/../../outside", "/etc", "sub\\file", "sub/", "", ".", "sub/../sub", ".git/objects", "SUB/.GIT"]) {
      const rel = evil === "." ? "." : evil;
      // "." is valid (root) but we treat as allowed for empty case? For this test we check "." separately below.
      // For evil list we expect INVALID_SCOPE except "." which creates from root and would be valid but we test other hostiles.
      if (rel === ".") continue;
      await assert.rejects(
        createScopedIsolatedWorktree({
          rootDir, childId: `evil-${rel.replace(/[^a-zA-Z0-9]/g, "x").slice(0, 8)}`, sourcePath: f.source, baseHead: f.base, branch: `acp/child/evil-${Math.random().toString(36).slice(2, 6)}`,
          projectFolder: { relativePath: rel, projectRoot: f.source, rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: `${subInfo.dev}:${subInfo.ino}` },
        }),
        /relativePath|INVALID_SCOPE|SCOPE_NOT_DIRECTORY|scoped project folder/,
      );
    }
    // Ensure partial directories were cleaned: each failed child's worktree must not exist.
    const worktrees = path.join(rootDir, "worktrees");
    const entries = await lsWorktreesSafe(worktrees);
    assert.deepEqual(entries, []);
    async function lsWorktreesSafe(p) {
      try {
        const { readdir } = await import("node:fs/promises");
        return await readdir(p);
      } catch { return []; }
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("scoped creation rejects invalid HEAD, invalid subtree and cleans partial owned target", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "invalid");
    // Invalid HEAD
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "bad-head", sourcePath: f.source, baseHead: "0".repeat(40), branch: "acp/child/bad-head",
        projectFolder: f.projectFolder,
      }),
      /SOURCE_IDENTITY|HEAD no longer matches|does not match/,
    );
    // Invalid subtree: path not in HEAD tree (non-existent directory)
    const rootInfo = await lstat(f.source, { bigint: true });
    const subInfo = await lstat(path.join(f.source, "sub"), { bigint: true });
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "bad-subtree", sourcePath: f.source, baseHead: f.base, branch: "acp/child/bad-subtree",
        projectFolder: { relativePath: "notracked", projectRoot: f.source, rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: `${subInfo.dev}:${subInfo.ino}` },
      }),
      { code: "INVALID_SCOPE" },
    );
    // Subtree is a file, not a directory (use sibling.txt)
    const siblingInfo = await lstat(path.join(f.source, "sibling.txt"), { bigint: true });
    // Need a directory identity for projectRoot; we reuse rootInfo and fake identity that will be checked before git check.
    // The binding validator will reject early because scopedPath is not a directory.
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "file-scope", sourcePath: f.source, baseHead: f.base, branch: "acp/child/file-scope",
        projectFolder: { relativePath: "sibling.txt", projectRoot: f.source, rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: `${siblingInfo.dev}:${siblingInfo.ino}` },
      }),
      /must be a real directory/,
    );
    // Failed invalid branch cleans partial target (like ordinary worktree failed checkout)
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "partial-clean", sourcePath: f.source, baseHead: f.base,
        branch: "acp/child/bad..branch", projectFolder: f.projectFolder,
      }),
      { code: "GIT_INIT_FAILED" },
    );
    // The failed child's worktree directory must not remain.
    const { readdir } = await import("node:fs/promises");
    let entries = [];
    try { entries = await readdir(path.join(rootDir, "worktrees")); } catch { entries = []; }
    assert.ok(!entries.includes("partial-clean"), "partial scoped target was not cleaned");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("scoped creation rejects unsafe symlink escapes and enforces no host symlink copy", async () => {
  // Subtree with a symlink that escapes the scoped root (absolute or ../escape).
  for (const evilTarget of ["/etc/passwd", "../sibling.txt", "../../etc/passwd", "a/../../b", "nested/.GIT/config", ".git"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "acp-scoped-symlink-"));
    const source = path.join(root, "source");
    const sub = path.join(source, "sub");
    await mkdir(sub, { recursive: true });
    await git(source, ["init", "-q"]);
    await git(source, ["config", "user.name", "fixture"]);
    await git(source, ["config", "user.email", "fixture@example.invalid"]);
    await writeFile(path.join(sub, "good.txt"), "good\n");
    await symlink(evilTarget, path.join(sub, "evil-link"));
    await git(source, ["add", "."]);
    // symlink itself is tracked via mode 120000; we commit it.
    await git(source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "symlink fixture"]);
    const base = await git(source, ["rev-parse", "HEAD"]);
    const rootInfo = await lstat(source, { bigint: true });
    const subInfo = await lstat(sub, { bigint: true });
    const projectFolder = {
      relativePath: "sub",
      projectRoot: source,
      rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`,
      identity: `${subInfo.dev}:${subInfo.ino}`,
    };
    try {
      const evilShort = evilTarget.replace(/[^a-zA-Z0-9]/g, "x").slice(0, 8);
      await assert.rejects(
        createScopedIsolatedWorktree({
          rootDir: path.join(root, "state"), childId: `sym-${evilShort}`,
          sourcePath: source, baseHead: base, branch: `acp/child/sym-${evilShort}`, projectFolder,
        }),
        /UNSAFE_SYMLINK|escape/,
        `target ${evilTarget} must be rejected`,
      );
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  // Safe internal symlink is allowed.
  {
    const root = await mkdtemp(path.join(os.tmpdir(), "acp-scoped-safe-sym-"));
    const source = path.join(root, "source");
    const sub = path.join(source, "sub");
    await mkdir(sub, { recursive: true });
    await git(source, ["init", "-q"]);
    await git(source, ["config", "user.name", "fixture"]);
    await git(source, ["config", "user.email", "fixture@example.invalid"]);
    await writeFile(path.join(sub, "real.txt"), "real\n");
    await symlink("real.txt", path.join(sub, "link"));
    await git(source, ["add", "."]);
    await git(source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "safe symlink"]);
    const base = await git(source, ["rev-parse", "HEAD"]);
    const rootInfo = await lstat(source, { bigint: true });
    const subInfo = await lstat(sub, { bigint: true });
    const projectFolder = {
      relativePath: "sub",
      projectRoot: source,
      rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`,
      identity: `${subInfo.dev}:${subInfo.ino}`,
    };
    try {
      const created = await createScopedIsolatedWorktree({
        rootDir: path.join(root, "state"), childId: "sym-safe",
        sourcePath: source, baseHead: base, branch: "acp/child/sym-safe", projectFolder,
      });
      const linkInfo = await lstat(path.join(created.worktreePath, "link"));
      assert.ok(linkInfo.isSymbolicLink(), "safe internal symlink must be materialized as a symlink");
      // The scoped repository must not expose parent git but must contain the symlink blob.
      const ls = await git(created.worktreePath, ["ls-tree", "-r", "HEAD"]);
      assert.ok(ls.includes("120000"), "symlink mode must be preserved");
      // No parent history borrowed.
      assert.equal(await git(created.worktreePath, ["rev-list", "--count", "HEAD"]), "1");
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("scoped verification rejects parent-git exposure and refuses widened reuse/refresh", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "parent-git");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "parent-git", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/parent-git", projectFolder: f.projectFolder,
    });
    // The scoped .git does not contain alternates or a link to source objects.
    const { readFile } = await import("node:fs/promises");
    await assert.rejects(readFile(path.join(created.objectDirectory, "info", "alternates")), { code: "ENOENT" });
    // git remote is empty (no remote to source).
    assert.equal(await git(created.worktreePath, ["remote"]), "");
    const recorded = { rootDir, childId: "parent-git", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
      baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
      projectFolder: created.projectFolder, expectedScopedHead: created.scopedHead };
    // A writer may commit inside its own leaf: history still starts at the
    // synthetic scoped root, so the checkout stays valid.
    await writeFile(path.join(created.worktreePath, "sibling.txt"), "writer output\n");
    await git(created.worktreePath, ["-c", "user.name=writer", "-c", "user.email=writer@example.invalid", "add", "sibling.txt"]);
    await git(created.worktreePath, ["-c", "user.name=writer", "-c", "user.email=writer@example.invalid", "commit", "-qm", "writer commit"]);
    const afterCommit = await verifyRecordedScopedIsolatedWorktree(recorded);
    assert.notEqual(afterCommit.head, created.scopedHead);
    // Replacing the history with a different root (or borrowing parent history) is refused.
    await git(created.worktreePath, ["checkout", "-q", "--orphan", "foreign"]);
    await git(created.worktreePath, ["-c", "user.name=evil", "-c", "user.email=evil@example.invalid", "commit", "-qm", "foreign root"]);
    await git(created.worktreePath, ["branch", "-q", "-D", created.branch]);
    await git(created.worktreePath, ["branch", "-q", "-m", created.branch]);
    await assert.rejects(verifyRecordedScopedIsolatedWorktree(recorded), /HEAD_MISMATCH|HEAD differs|descend/);
    // Reuse/refresh via ordinary API must be explicitly unsupported (no widening, no fallback to full clone).
    await assert.rejects(
      reuseRecordedIsolatedWorktree({
        rootDir, childId: "parent-git", creatorChildId: "parent-git", reusedFromChildId: "parent-git",
        resumeSameChild: true, ownerEpoch: 2, sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
        baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
        rootIdentity: created.rootIdentity, gitIdentity: created.gitIdentity, objectsIdentity: created.objectsIdentity,
        scopeKind: "scoped-isolated", projectFolder: created.projectFolder,
      }),
      { code: "SCOPED_REUSE_UNSUPPORTED" },
    );
    await assert.rejects(
      refreshRecordedIsolatedWorktree({
        rootDir, childId: "parent-git", creatorChildId: "parent-git", sourcePath: created.sourcePath,
        sourceBranch: created.sourceBranch, baseHead: created.baseHead, branch: created.branch,
        worktreePath: created.worktreePath, rootIdentity: created.rootIdentity, gitIdentity: created.gitIdentity,
        objectsIdentity: created.objectsIdentity, targetHead: created.scopedHead,
        projectFolder: created.projectFolder,
      }),
      { code: "SCOPED_REFRESH_UNSUPPORTED" },
    );
    // Migration handoff for scoped records is unsupported.
    const unrelatedFresh = await createIsolatedWorktree({
      rootDir: path.join(f.root, "other-state"), childId: "fresh-parent", sourcePath: f.source, baseHead: f.base, branch: "acp/child/fresh-parent",
    }).catch(() => null);
    if (unrelatedFresh) {
      await assert.rejects(
        migrateIsolatedWorktreeChanges({
          rootDir: path.join(f.root, "state"),
          oldWorktree: { path: created.worktreePath, sourcePath: created.sourcePath, sourceBranch: created.sourceBranch, baseHead: created.baseHead, rootIdentity: created.rootIdentity, gitIdentity: created.gitIdentity, objectsIdentity: created.objectsIdentity, scopeKind: "scoped-isolated", projectFolder: created.projectFolder },
          freshWorktree: { path: unrelatedFresh.worktreePath, sourcePath: unrelatedFresh.sourcePath, sourceBranch: unrelatedFresh.sourceBranch, baseHead: unrelatedFresh.baseHead, branch: unrelatedFresh.branch, rootIdentity: unrelatedFresh.rootIdentity, gitIdentity: unrelatedFresh.gitIdentity, objectsIdentity: unrelatedFresh.objectsIdentity },
        }),
        { code: "SCOPED_MIGRATION_UNSUPPORTED" },
      );
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("scoped creation fails closed on missing binding and stale roots without fallback clone", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "binding-missing");
    // Missing projectFolder binding must not fall back to full clone.
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "missing-binding", sourcePath: f.source, baseHead: f.base,
        branch: "acp/child/missing-binding",
      }),
      /projectFolder binding is required/,
    );
    // No fallback: the child's worktree must not be created as a full clone.
    const { readdir } = await import("node:fs/promises");
    let entries = [];
    try { entries = await readdir(path.join(rootDir, "worktrees")); } catch { entries = []; }
    assert.deepEqual(entries, [], "missing binding must not create any worktree, especially not a full clone");
    // Mismatched projectRoot fails closed.
    const rootInfo = await lstat(f.source, { bigint: true });
    const subInfo = await lstat(path.join(f.source, "sub"), { bigint: true });
    await assert.rejects(
      createScopedIsolatedWorktree({
        rootDir, childId: "wrong-root", sourcePath: f.source, baseHead: f.base,
        branch: "acp/child/wrong-root",
        projectFolder: { relativePath: "sub", projectRoot: path.join(f.root, "not-source"), rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: `${subInfo.dev}:${subInfo.ino}` },
      }),
      /projectRoot|SOURCE_IDENTITY|INVALID_SCOPE/,
    );
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


test("a scoped isolated checkout is removed through the scoped verifier, including after a writer commit", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-remove");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "scoped-remove", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/scoped-remove", projectFolder: f.projectFolder,
    });
    await writeFile(path.join(created.worktreePath, "out.txt"), "result\n");
    await git(created.worktreePath, ["add", "out.txt"]);
    await git(created.worktreePath, ["-c", "user.name=writer", "-c", "user.email=writer@example.invalid", "commit", "-qm", "result"]);
    const { removeCreatedIsolatedWorktree } = await import("./host-isolated-worktree.mjs");
    await removeCreatedIsolatedWorktree(created, { rootDir });
    await assert.rejects(access(created.worktreePath), { code: "ENOENT" });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a scoped isolated checkout is still removed after its live source folder is replaced", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-remove-moved");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "scoped-remove-moved", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/scoped-remove-moved", projectFolder: f.projectFolder,
    });
    const live = path.join(created.sourcePath, created.projectFolder.relativePath);
    await rename(live, `${live}.moved`);
    await mkdir(live);
    const { removeCreatedIsolatedWorktree } = await import("./host-isolated-worktree.mjs");
    await removeCreatedIsolatedWorktree(created, { rootDir });
    await assert.rejects(access(created.worktreePath), { code: "ENOENT" });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("failed scoped creation removes the leaf it reserved and nothing else", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-failed");
    const worktrees = path.join(rootDir, "worktrees");
    // A tracked path the filesystem cannot create fails materialization after
    // the leaf was reserved, so cleanup runs on a leaf this call made.
    await writeFile(path.join(f.root, "blob.txt"), "x\n");
    const oid = await git(f.source, ["hash-object", "-w", path.join(f.root, "blob.txt")]);
    await git(f.source, ["update-index", "--add", "--cacheinfo", `100644,${oid},sub/${"x".repeat(300)}`]);
    const tree = await git(f.source, ["write-tree"]);
    const commit = await git(f.source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
      "commit-tree", tree, "-p", f.base, "-m", "long name"]);
    await git(f.source, ["update-ref", "HEAD", commit]);
    await assert.rejects(createScopedIsolatedWorktree({
      rootDir, childId: "scoped-failed", sourcePath: f.source, baseHead: commit,
      branch: "acp/child/scoped-failed", projectFolder: f.projectFolder,
    }));
    await assert.rejects(access(path.join(worktrees, "scoped-failed")), { code: "ENOENT" });
    // A pre-existing leaf is never touched by a colliding creation.
    await mkdir(path.join(worktrees, "scoped-kept"), { recursive: true });
    await writeFile(path.join(worktrees, "scoped-kept", "keep.txt"), "mine\n");
    await assert.rejects(createScopedIsolatedWorktree({
      rootDir, childId: "scoped-kept", sourcePath: f.source, baseHead: commit,
      branch: "acp/child/scoped-kept", projectFolder: f.projectFolder,
    }), { code: "PATH_COLLISION" });
    assert.equal(await readFile(path.join(worktrees, "scoped-kept", "keep.txt"), "utf8"), "mine\n");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("runtime custody checks route a scoped record to the scoped verifier and never the full-clone proof", async () => {
  const f = await scopedFixture();
  try {
    const rootDir = scopedRootDir(f, "scoped-runtime");
    const created = await createScopedIsolatedWorktree({
      rootDir, childId: "scoped-runtime", sourcePath: f.source, baseHead: f.base,
      branch: "acp/child/scoped-runtime", projectFolder: f.projectFolder,
    });
    await writeFile(path.join(created.worktreePath, "out.txt"), "result\n");
    await git(created.worktreePath, ["add", "out.txt"]);
    await git(created.worktreePath, ["-c", "user.name=writer", "-c", "user.email=writer@example.invalid", "commit", "-qm", "result"]);
    const { verifyRecordedCheckout, scopedCustodyFields } = await import("./host-isolated-worktree.mjs");
    const worktree = { ...created, path: created.worktreePath };
    const custody = { rootDir, childId: "scoped-runtime", sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
      baseHead: created.baseHead, branch: created.branch, worktreePath: created.worktreePath,
      expectedRootIdentity: created.rootIdentity, expectedGitIdentity: created.gitIdentity,
      expectedObjectsIdentity: created.objectsIdentity };
    assert.equal((await verifyRecordedCheckout({ ...custody, ...scopedCustodyFields(worktree) })).path, created.worktreePath);
    // The full-clone verifier refuses a scoped record outright, and a scoped
    // field without its marker is never silently treated as a full clone.
    await assert.rejects(verifyRecordedIsolatedWorktree({ ...custody, scopeKind: "scoped-isolated" }), { code: "SCOPED_VERIFIER_REQUIRED" });
    await assert.rejects(verifyRecordedCheckout({ ...custody, projectFolder: created.projectFolder }), { code: "INVALID_SCOPE" });
    await assert.rejects(verifyRecordedIsolatedWorktree(custody),
      "without scope fields the ordinary proof still rejects an independent-history snapshot");
    // The Pi writer gate accepts the exact scoped target through the same router.
    const { verifyPiWriterTarget } = await import("./host-pi-runtime.mjs");
    const loaded = { childId: "scoped-runtime", creatorChildId: "scoped-runtime", ...custody,
      rootIdentity: created.rootIdentity, gitIdentity: created.gitIdentity, objectsIdentity: created.objectsIdentity,
      ...scopedCustodyFields(worktree) };
    const verified = await verifyPiWriterTarget({ lifecycleState: "active", path: created.worktreePath, childId: "scoped-runtime" },
      created.worktreePath, async () => loaded);
    assert.equal(verified.path, created.worktreePath);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a tracked .gitattributes symlink is restored as a symlink, and a regular one stays a regular file", async () => {
  for (const kind of ["symlink", "regular"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "acp-scoped-attrs-"));
    const source = path.join(root, "source"), sub = path.join(source, "sub");
    await mkdir(sub, { recursive: true });
    await git(source, ["init", "-q"]);
    await writeFile(path.join(sub, "real-attributes"), "* -text\n");
    if (kind === "symlink") await symlink("real-attributes", path.join(sub, ".gitattributes"));
    else await writeFile(path.join(sub, ".gitattributes"), "* -text\n");
    await git(source, ["add", "-f", "."]);
    await git(source, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "attrs"]);
    const base = await git(source, ["rev-parse", "HEAD"]);
    const rootInfo = await lstat(source, { bigint: true });
    const subInfo = await lstat(sub, { bigint: true });
    const projectFolder = { relativePath: "sub", projectRoot: source,
      rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`, identity: `${subInfo.dev}:${subInfo.ino}` };
    try {
      const created = await createScopedIsolatedWorktree({ rootDir: path.join(root, "state"), childId: `attrs-${kind}`,
        sourcePath: source, baseHead: base, branch: `acp/child/attrs-${kind}`, projectFolder });
      const info = await lstat(path.join(created.worktreePath, ".gitattributes"));
      assert.equal(info.isSymbolicLink(), kind === "symlink", "the attributes entry keeps its tracked file type");
      const ls = await git(created.worktreePath, ["ls-tree", "HEAD", ".gitattributes"]);
      assert.ok(ls.startsWith(kind === "symlink" ? "120000" : "100644"), "the committed mode matches the source tree");
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});
