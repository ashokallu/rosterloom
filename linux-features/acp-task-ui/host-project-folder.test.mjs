// Focused checks for the project-subfolder authority. Fixtures are plain
// directories under TMPDIR; this module never touches Git, so no repositories
// are created. Main owns the test slot; cases are authored, not run here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PROJECT_FOLDER_SCHEMA,
  bindProjectFolder,
  normalizeProjectFolderPath,
  verifyProjectFolderForLaunch,
} from "./host-project-folder.mjs";

async function fixture(t) {
  const base = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "project-folder-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

async function makeProject(base, relativePath = "src/nested") {
  const root = path.join(base, "project");
  await mkdir(path.join(root, relativePath), { recursive: true });
  await writeFile(path.join(root, relativePath, "note.txt"), "synthetic\n");
  return { root, relativePath };
}

async function treeSnapshot(root) {
  const entries = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      const rel = path.relative(root, full);
      const stamp = `${info.mode}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      if (info.isDirectory()) {
        entries.push(`${rel}/ ${stamp}`);
        await walk(full);
      } else if (info.isSymbolicLink()) {
        entries.push(`${rel} link ${stamp}`);
      } else {
        const digest = createHash("sha256").update(await readFile(full)).digest("hex");
        entries.push(`${rel} ${stamp} ${digest}`);
      }
    }
  };
  await walk(root);
  return entries.sort();
}

test("path grammar accepts normalized descendants and refuses malformed relative paths", () => {
  assert.equal(normalizeProjectFolderPath("src"), "src");
  assert.equal(normalizeProjectFolderPath("src/nested/deep"), "src/nested/deep");
  const invalid = ["", ".", "..", "/abs", "/src", "src/", "src//nested", "src/./nested", "a/../b",
    ".git", "a/.git", ".git/a", "a\\b", "a\nb", "a\rb", "a\0b", "x".repeat(513),
    Array.from({ length: 33 }, () => "f").join("/"), 42, null, undefined];
  for (const value of invalid) {
    assert.throws(() => normalizeProjectFolderPath(value),
      { name: "ProjectFolderError", code: "PROJECT_FOLDER_PATH_INVALID" },
      `relative path ${JSON.stringify(value)} should be refused`);
  }
});

test("a canonical descendant binds its root and folder identities without writing", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const before = await treeSnapshot(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  assert.deepEqual(Object.keys(binding).sort(),
    ["identity", "projectRoot", "relativePath", "rootIdentity", "schema"]);
  assert.equal(binding.schema, PROJECT_FOLDER_SCHEMA);
  assert.equal(binding.projectRoot, root);
  assert.equal(binding.relativePath, relativePath);
  const rootInfo = await lstat(root, { bigint: true });
  const folderInfo = await lstat(path.join(root, relativePath), { bigint: true });
  assert.deepEqual(binding.rootIdentity, { dev: rootInfo.dev.toString(), ino: rootInfo.ino.toString() });
  assert.deepEqual(binding.identity, { dev: folderInfo.dev.toString(), ino: folderInfo.ino.toString() });
  assert.ok(Object.isFrozen(binding) && Object.isFrozen(binding.rootIdentity) && Object.isFrozen(binding.identity));
  assert.deepEqual(await treeSnapshot(base), before, "binding must not write, clone or create anything");
});

test("non-canonical roots, missing folders and extra request fields are refused", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const link = path.join(base, "alias");
  await symlink(root, link);
  await assert.rejects(bindProjectFolder({ projectRoot: link, relativePath }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_ALIAS" });
  await assert.rejects(bindProjectFolder({ projectRoot: "relative/project", relativePath }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_ROOT_INVALID" });
  await assert.rejects(bindProjectFolder({ projectRoot: "/tmp", relativePath }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_ROOT_INVALID" });
  await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath: "missing" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_NOT_FOUND" });
  await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath, targetMode: "read-only" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_INVALID" });
  await assert.rejects(bindProjectFolder(null),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_INVALID" });
});

test("a file in place of the folder is refused", async t => {
  const base = await fixture(t);
  const root = path.join(base, "project");
  await mkdir(root);
  await writeFile(path.join(root, "leaf"), "synthetic\n");
  await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath: "leaf" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_NOT_DIRECTORY" });
});

test("a symlinked component in any position is refused", async t => {
  const base = await fixture(t);
  const { root } = await makeProject(base);
  const outside = path.join(base, "outside");
  await mkdir(outside, { recursive: true });
  const via = path.join(base, "project", "via");
  await symlink(outside, via);
  await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath: "via" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_ALIAS" });
  const root2 = path.join(base, "project2");
  await mkdir(root2);
  await symlink(outside, path.join(root2, "link"));
  await assert.rejects(bindProjectFolder({ projectRoot: root2, relativePath: "link" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_ALIAS" });
});

test("a nested .git entry as directory, file or symlink is refused", async t => {
  const base = await fixture(t);
  const root = path.join(base, "project");
  await mkdir(root);
  await mkdir(path.join(root, "dir-git", ".git"), { recursive: true });
  await mkdir(path.join(root, "file-git"), { recursive: true });
  await writeFile(path.join(root, "file-git", ".git"), "gitdir: elsewhere\n");
  await mkdir(path.join(root, "link-git"), { recursive: true });
  await symlink(path.join(root, "dir-git", ".git"), path.join(root, "link-git", ".git"));
  for (const relativePath of ["dir-git", "file-git", "link-git"]) {
    await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath }),
      { name: "ProjectFolderError", code: "PROJECT_FOLDER_GIT_ENTRY_INVALID" },
      `folder ${relativePath} with a .git alias should be refused`);
  }
});

test("a folder inside a nested Git repository or submodule is refused at any depth", async t => {
  const base = await fixture(t);
  const root = path.join(base, "project");
  await mkdir(path.join(root, "vendor", "subrepo", "src"), { recursive: true });
  await writeFile(path.join(root, "vendor", "subrepo", ".git"), "gitdir: elsewhere\n");
  await assert.rejects(bindProjectFolder({ projectRoot: root, relativePath: "vendor/subrepo/src" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_GIT_ENTRY_INVALID" });
});

test("launch verification returns target evidence proving the original identities", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  const evidence = await verifyProjectFolderForLaunch(binding);
  assert.deepEqual(Object.keys(evidence).sort(),
    ["identity", "projectRoot", "relativePath", "rootIdentity", "targetPath"]);
  assert.equal(evidence.projectRoot, root);
  assert.equal(evidence.relativePath, relativePath);
  assert.equal(evidence.targetPath, path.join(root, relativePath));
  assert.deepEqual(evidence.rootIdentity, binding.rootIdentity);
  assert.deepEqual(evidence.identity, binding.identity);
  assert.ok(Object.isFrozen(evidence));
});

test("a folder replaced after binding is refused at launch", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  const folder = path.join(root, relativePath);
  // Keep the original directory open so its inode number cannot be reused.
  const pinned = await open(folder, "r");
  t.after(() => pinned.close());
  await rename(folder, path.join(base, "folder-old"));
  await mkdir(folder, { recursive: true });
  await assert.rejects(verifyProjectFolderForLaunch(binding),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_IDENTITY_CHANGED" });
});

test("a project root replaced after binding is refused at launch", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  const pinned = await open(root, "r");
  t.after(() => pinned.close());
  await rename(root, path.join(base, "root-old"));
  await mkdir(path.join(root, relativePath), { recursive: true });
  await assert.rejects(verifyProjectFolderForLaunch(binding),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_IDENTITY_CHANGED" });
});

test("a .git entry appearing after binding stays specific at launch", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  await mkdir(path.join(root, relativePath, ".git"), { recursive: true });
  await assert.rejects(verifyProjectFolderForLaunch(binding),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_GIT_ENTRY_INVALID" });
});

test("malformed bindings are refused before filesystem access", async t => {
  const base = await fixture(t);
  const { root, relativePath } = await makeProject(base);
  const binding = await bindProjectFolder({ projectRoot: root, relativePath });
  await assert.rejects(verifyProjectFolderForLaunch({ schema: "other" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_INVALID" });
  await assert.rejects(verifyProjectFolderForLaunch({ ...binding, extra: true }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_INVALID" });
  await assert.rejects(verifyProjectFolderForLaunch({ ...binding, identity: { dev: "1", ino: "x" } }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_INVALID" });
  await assert.rejects(verifyProjectFolderForLaunch({ ...binding, relativePath: "src/../src" }),
    { name: "ProjectFolderError", code: "PROJECT_FOLDER_PATH_INVALID" });
});
