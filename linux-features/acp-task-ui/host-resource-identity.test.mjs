import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  canonicalize,
  compatible,
  identityChanged,
  isCanonicalResource,
  overlaps,
  providerKey,
} from "./host-resource-identity.mjs";

const root = await realpath(await mkdtemp(join(tmpdir(), "resource-identity-")));
after(() => rm(root, { recursive: true, force: true }));

const BASE = "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n";
const withMounts = (extra = "") => ({ readMountInfo: async () => BASE + extra });
const plain = withMounts();
const fs = (path, dependencies = plain) => canonicalize({ class: "fs", path }, dependencies);

await mkdir(join(root, "real"));
await symlink(join(root, "real"), join(root, "alias"));
await symlink(join(root, "gone", "x"), join(root, "dangle"));
await writeFile(join(root, "plain.txt"), "x");
await mkdir(join(root, "d"));
await mkdir(join(root, "e"));
await writeFile(join(root, "d", "inner"), "x");
await mkdir(join(root, "outside"));
await link(join(root, "d", "inner"), join(root, "outside", "linked"));
await writeFile(join(root, "outside", "solo"), "x");
await mkdir(join(root, "data"));
await mkdir(join(root, "view", "mnt"), { recursive: true });
await mkdir(join(root, "w", "sub"), { recursive: true });
await mkdir(join(root, "other"));
await mkdir(join(root, "repo", ".git"), { recursive: true });
await mkdir(join(root, "repo2", ".git"), { recursive: true });
await mkdir(join(root, "wt"));
await writeFile(join(root, "wt", "commondir"), "../repo/.git");
await symlink(join(root, "repo", ".git"), join(root, "repo-link"));

describe("canonicalize validation", () => {
  const invalid = { code: "resource-invalid" };
  test("rejects invalid declarations without echoing values", async () => {
    await assert.rejects(fs("relative/path"), invalid);
    await assert.rejects(fs(`${root}/a\0b`), invalid);
    await assert.rejects(fs(join(root, "plain.txt", "below")), invalid);
    await assert.rejects(fs(`${root}/gone/../x`), invalid);
    await assert.rejects(canonicalize({ class: "nope" }), invalid);
    await assert.rejects(canonicalize(null), invalid);
    await assert.rejects(canonicalize({ class: "provider", account: "a" }), invalid);
    await assert.rejects(canonicalize({ class: "provider", account: "a", group: "g", slot: -1 }), invalid);
    await assert.rejects(canonicalize({ class: "test", environment: "e", slot: { type: "port", value: 0 } }), invalid);
    await assert.rejects(canonicalize({ class: "test", environment: "e", slot: { type: "kind", value: "x" } }), invalid);
    await assert.rejects(canonicalize({ class: "output", producer: "p", artifact: "a", targets: [] }, plain), invalid);
    const good = await fs(join(root, "plain.txt"));
    await assert.rejects(canonicalize(good), invalid);
    const error = await fs(`${root}/a\0b`).catch((caught) => caught);
    assert.ok(!error.message.includes(root));
  });

  test("results are canonical, serializable and stable", async () => {
    const first = await fs(join(root, "d"));
    const second = await fs(join(root, "d"));
    assert.ok(isCanonicalResource(first));
    assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
    assert.equal(identityChanged(first, second), false);
  });
});

describe("filesystem identity", () => {
  test("symbolic links, dangling links and missing names resolve physically", async () => {
    const real = await fs(join(root, "real", "f"));
    assert.equal(overlaps(real, await fs(join(root, "alias", "f"))), true);
    assert.equal(overlaps(real, await fs(join(root, "alias", "g"))), false);
    assert.equal(overlaps(await fs(join(root, "dangle")), await fs(join(root, "gone", "x", "y"))), true);
    assert.equal(overlaps(await fs(join(root, "real")), await fs(join(root, "alias", "deep", "f"))), true);
  });

  test("a directory contains its files and not its siblings", async () => {
    const directory = await fs(join(root, "d"));
    assert.equal(overlaps(directory, await fs(join(root, "d", "inner"))), true);
    assert.equal(overlaps(await fs(join(root, "d", "inner")), directory), true);
    assert.equal(overlaps(directory, await fs(join(root, "d", "new", "file"))), true);
    assert.equal(overlaps(directory, await fs(join(root, "e"))), false);
    assert.equal(overlaps(await fs(join(root, "plain.txt")), directory), false);
  });

  test("unknown case and Unicode behaviour counts as overlap for missing names", async () => {
    assert.equal(overlaps(await fs(join(root, "Mixed")), await fs(join(root, "mixed"))), true);
    assert.equal(overlaps(await fs(join(root, "caf\u00e9")), await fs(join(root, "cafe\u0301"))), true);
    assert.equal(overlaps(await fs(join(root, "Mixed")), await fs(join(root, "other-name"))), false);
  });

  test("a bind mount of a subtree resolves to the same location (R4-2)", async () => {
    const mounts = withMounts(`2 1 8:1 ${join(root, "data")} ${join(root, "view", "mnt")} rw - ext4 /dev/sda1 rw\n`);
    const directory = await fs(join(root, "data"), mounts);
    assert.equal(overlaps(directory, await fs(join(root, "view", "mnt", "x"), mounts)), true);
    assert.equal(overlaps(directory, await fs(join(root, "view", "elsewhere"), mounts)), false);
  });

  test("a separately mounted child directory belongs to its parent's claim (R4-32)", async () => {
    const mounts = withMounts(
      `2 1 8:2 / ${join(root, "w", "sub")} rw - ext4 /dev/sdb rw\n3 1 8:2 / ${join(root, "other")} rw - ext4 /dev/sdb rw\n`,
    );
    const parent = await fs(join(root, "w"), mounts);
    assert.equal(overlaps(parent, await fs(join(root, "other", "file"), mounts)), true);
    assert.equal(overlaps(parent, await fs(join(root, "e", "file"), mounts)), false);
  });

  test("a shadowed mount does not decide the location", async () => {
    const mounts = withMounts(
      `2 1 8:2 / ${join(root, "w", "sub")} rw - ext4 /dev/sdb rw\n3 1 8:3 / ${join(root, "w")} rw - ext4 /dev/sdc rw\n`,
    );
    const identity = await fs(join(root, "w", "sub", "x"), mounts);
    assert.deepEqual(identity.locations.map((location) => location.device), ["8:3"]);
  });

  test("missing, ambiguous or untranslatable mount evidence conflicts", async () => {
    const overlay = await fs(join(root, "e"), { readMountInfo: async () => "1 0 0:30 / / rw - overlay overlay rw\n" });
    const down = await fs(join(root, "e"), { readMountInfo: async () => { throw new Error("denied"); } });
    const garbled = await fs(join(root, "e"), { readMountInfo: async () => "not a mount table\n" });
    const known = await fs(join(root, "d"));
    for (const unknown of [overlay, down, garbled]) {
      assert.equal(unknown.unknown, true);
      assert.equal(overlaps(unknown, known), true);
      assert.equal(overlaps(known, unknown), true);
    }
    const nested = await fs(join(root, "w"), withMounts(`2 1 0:40 / ${join(root, "w", "sub")} rw - fuse.x x rw\n`));
    assert.equal(nested.unknown, true);
  });

  test("hard links are claimed by object (R4-32)", async () => {
    const directory = await fs(join(root, "d"));
    const outside = await fs(join(root, "outside", "linked"));
    assert.equal(outside.multiplyLinked, true);
    assert.equal(overlaps(directory, outside), true);
    assert.equal(overlaps(outside, directory), true);
    assert.equal(overlaps(await fs(join(root, "e")), outside), false);
    assert.equal(overlaps(directory, await fs(join(root, "outside", "solo"))), false);
  });

  test("an incomplete link list overlaps every multiply linked file on the filesystem", async () => {
    const partial = await fs(join(root, "d"), { ...plain, maxEntries: 0 });
    assert.equal(partial.linksComplete, false);
    assert.equal(overlaps(partial, await fs(join(root, "outside", "linked"))), true);
    assert.equal(overlaps(partial, await fs(join(root, "outside", "solo"))), false);
    assert.equal(overlaps(partial, await fs(join(root, "e"))), false);
  });

  test("a changed object, mount or link set changes the fingerprint (S02.c:stale)", async () => {
    const path = join(root, "stale-target");
    const before = await fs(path);
    await mkdir(path);
    const created = await fs(path);
    assert.equal(identityChanged(before, created), true);
    assert.equal(identityChanged(created, await fs(path)), false);
    const mounted = await fs(path, withMounts(`2 1 8:1 /x ${path} rw - ext4 /dev/sda1 rw\n`));
    assert.equal(identityChanged(created, mounted), true);
    assert.equal(identityChanged(created, { class: "fs" }), true);
  });
});

describe("other resource classes", () => {
  test("git refs resolve the shared directory, ref collisions and repository-wide actions", async () => {
    const ref = (gitDir, name) => canonicalize({ class: "git-ref", gitDir, ref: name }, plain);
    const main = await ref(join(root, "repo", ".git"), "refs/heads/main");
    assert.equal(overlaps(main, await ref(join(root, "repo-link"), "refs/heads/main")), true);
    assert.equal(overlaps(main, await ref(join(root, "repo", ".git"), "refs/heads/dev")), false);
    assert.equal(overlaps(main, await ref(join(root, "repo", ".git"), "*")), true);
    assert.equal(overlaps(main, await ref(join(root, "repo", ".git"), "refs/heads/main/child")), true);
    assert.equal(overlaps(main, await ref(join(root, "repo2", ".git"), "refs/heads/main")), false);
    assert.equal(overlaps(main, await fs(join(root, "repo"))), true);
    assert.equal(overlaps(main, await fs(join(root, "e"))), false);
    await assert.rejects(ref(join(root, "wt"), "refs/heads/main"), { code: "resource-invalid" });
    await assert.rejects(ref(join(root, "repo", ".git"), "main"), { code: "resource-invalid" });
    await assert.rejects(ref(join(root, "repo", ".git"), "refs/heads/../x"), { code: "resource-invalid" });
    await assert.rejects(ref(join(root, "plain.txt"), "refs/heads/main"), { code: "resource-invalid" });
  });

  test("outputs overlap by shared file target or by producer and artifact", async () => {
    const output = (producer, artifact, ...targets) =>
      canonicalize({ class: "output", producer, artifact, targets }, plain);
    const manifest = await output("gen", "manifest", join(root, "manifest.json"));
    assert.equal(overlaps(manifest, await output("other", "copy", join(root, "other-manifest.json"))), false);
    await symlink(root, join(root, "self"));
    assert.equal(overlaps(manifest, await output("other", "copy", join(root, "self", "manifest.json"))), true);
    assert.equal(overlaps(manifest, await output("gen", "manifest", join(root, "elsewhere.json"))), true);
    assert.equal(overlaps(manifest, await output("gen", "report", join(root, "report.json"))), false);
    assert.equal(overlaps(manifest, await fs(join(root, "manifest.json"))), true);
    assert.equal(overlaps(await fs(join(root, "manifest.json")), manifest), true);
  });

  test("test slots collide on the slot, the environment or a shared profile", async () => {
    const test_ = (environment, slot, targets) => canonicalize({ class: "test", environment, slot, targets }, plain);
    const port = await test_("host", { type: "port", value: 8080 });
    assert.equal(overlaps(port, await test_("host", { type: "port", value: "8080" })), true);
    assert.equal(overlaps(port, await test_("host", { type: "port", value: 8081 })), false);
    assert.equal(overlaps(port, await test_("host")), true);
    assert.equal(overlaps(port, await test_("other", { type: "port", value: 8080 })), false);
    assert.equal(overlaps(port, await test_("host", { type: "database", value: "db" })), false);
    const display = await test_("host", { type: "display", value: ":0" });
    assert.equal(overlaps(display, await test_("host", { type: "display", value: "localhost:0.0" })), true);
    const profile = await test_("host", { type: "browser-profile", value: join(root, "real") });
    assert.equal(overlaps(profile, await test_("elsewhere", { type: "browser-profile", value: join(root, "alias") })), true);
    assert.equal(overlaps(profile, await fs(join(root, "real", "Cookies"))), true);
    assert.equal(overlaps(profile, await test_("host", { type: "browser-profile", value: join(root, "e") })), false);
  });

  test("external objects resolve by service object, unresolved names conflict (A07)", async () => {
    const resolveExternal = async ({ project }) => ({ objectId: project === "p3" ? "object-2" : "object-1" });
    const ext = (project, dependencies = { resolveExternal }, extra = {}) =>
      canonicalize({ class: "ext", service: "svc", account: "account-secret", project, resource: "slot", ...extra }, dependencies);
    const first = await ext("p1");
    assert.equal(overlaps(first, await ext("p2")), true);
    assert.equal(overlaps(first, await ext("p3")), false);
    const unresolved = await ext("p1", {});
    assert.equal(overlaps(unresolved, await ext("p3")), true);
    const refused = await ext("p1", { resolveExternal: async () => { throw new Error("offline"); } });
    assert.equal(refused.objectDigest, null);
    const other = await canonicalize({ class: "ext", service: "other", account: "a", resource: "slot" }, {});
    assert.equal(overlaps(unresolved, other), false);
    assert.equal(overlaps(first, await fs(join(root, "e"))), false);
    assert.equal(identityChanged(await ext("p1", undefined, { version: 8 }), await ext("p1", undefined, { version: 9 })), true);
    assert.ok(!JSON.stringify(first).includes("account-secret"));
  });

  test("provider groups divide into numbered slots", async () => {
    const provider = (slot, account = "acct", group = "serial") =>
      canonicalize({ class: "provider", account, group, slot });
    const one = await provider(1);
    assert.equal(overlaps(one, await provider(1)), true);
    assert.equal(overlaps(one, await provider(2)), false);
    assert.equal(overlaps(one, await provider(undefined)), true);
    assert.equal(overlaps(one, await provider(1, "another")), false);
    assert.equal(overlaps(one, await provider(1, "acct", "other")), false);
    assert.ok(!JSON.stringify(one).includes("acct"));
    assert.equal(providerKey(await provider(undefined)), providerKey(await provider(3)));
    assert.throws(() => providerKey({ class: "fs" }), { code: "resource-invalid" });
  });

  test("invalid or hand-built resources conflict", async () => {
    const good = await fs(join(root, "d"));
    for (const bad of [null, undefined, {}, { canonical: 1, class: "fs" }, { ...good, fingerprint: undefined }, { ...good, class: "mystery" }]) {
      assert.equal(overlaps(bad, good), true);
      assert.equal(overlaps(good, bad), true);
    }
  });
});

describe("access compatibility (C7.2)", () => {
  test("matches the held-versus-requested matrix", () => {
    const read = "ordinary-read";
    const stable = "stable-read";
    const write = "write";
    assert.deepEqual([read, stable, write].map((mode) => compatible(read, mode).allowed), [true, true, true]);
    assert.deepEqual([read, stable, write].map((mode) => compatible(stable, mode).allowed), [true, true, false]);
    assert.deepEqual([read, stable, write].map((mode) => compatible(write, mode).allowed), [true, false, false]);
    assert.equal(compatible(write, read).unstable, true);
    assert.equal(compatible(read, write).unstable, false);
    assert.equal(compatible("bogus", read).allowed, true);
    assert.equal(compatible("bogus", stable).allowed, false);
    assert.equal(compatible(read, "bogus").allowed, true);
    assert.equal(compatible(stable, "bogus").allowed, false);
  });
});
