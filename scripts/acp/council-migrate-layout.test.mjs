import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { councilFilePath, initCouncilDirectory, loadCouncilDirectory, ROLE_NAMES } from "./council-config.mjs";
import { applyCouncilMigration, MIGRATION_MAP, planCouncilMigration } from "./council-migrate-layout.mjs";

const cli = fileURLToPath(new URL("./council-migrate-layout.mjs", import.meta.url));
const run = (root, ...args) => spawnSync(process.execPath, [cli, "--project-root", root, ...args], { encoding: "utf8" });

test("a stale Council migration conflict leaves every earlier file untouched", (t) => {
  const { root, council } = fixture(t);
  fs.mkdirSync(path.join(council, "config"));
  const destination = path.join(council, "config", "agents.json");
  fs.copyFileSync(path.join(council, "agents.json"), destination);
  const plan = planCouncilMigration(root);
  assert.equal(plan.conflicts.length, 0);
  fs.appendFileSync(destination, "\n ");
  const before = snapshot(council);
  assert.throws(() => applyCouncilMigration(plan), /config\/agents\.json/);
  assert.deepEqual(snapshot(council), before);
});

test("Council migration keeps the personal overlay ignored after negated rules", (t) => {
  const { root, council } = fixture(t);
  assert.equal(spawnSync("git", ["-C", root, "init", "--quiet"]).status, 0);
  fs.mkdirSync(path.join(council, "config"));
  fs.writeFileSync(path.join(council, "local.jsonc"), "{}\n");
  fs.appendFileSync(path.join(council, ".gitignore"), "\n/config/local.jsonc\n!/config/local.jsonc\n");
  fs.writeFileSync(path.join(council, "config", ".gitignore"), "!/local.jsonc\n");
  assert.equal(run(root, "--apply").status, 0);
  assert.equal(spawnSync("git", ["-C", root, "check-ignore", "--quiet", ".codex-council/config/local.jsonc"]).status, 0);
});

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "council-migrate-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const council = initCouncilDirectory(root).directory;
  // Build a legacy flat fixture now that the production initializer is grouped.
  // Flatten whatever it wrote, not only what MIGRATION_MAP lists, so a file the
  // map misses is reported by name as unmoved.
  for (const folder of ["roles", "setup", "config"]) {
    for (const name of Object.keys(snapshot(path.join(council, folder)))) {
      const legacy = path.join(council, name);
      assert.equal(fs.existsSync(legacy), false, `${name} is written twice`);
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.renameSync(path.join(council, folder, name), legacy);
    }
    fs.rmSync(path.join(council, folder), { recursive: true });
  }
  fs.writeFileSync(path.join(council, ".gitignore"), "/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc\n");
  return { root, council };
}

function snapshot(directory, prefix = "") {
  return Object.fromEntries(fs.readdirSync(path.join(directory, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return Object.entries(snapshot(directory, name));
    return [[name, entry.isSymbolicLink() ? "link" : fs.readFileSync(path.join(directory, name)).toString("base64")]];
  }));
}

test("preview changes nothing; apply keeps exact bytes and unrelated files; reruns are safe", (t) => {
  const { root, council } = fixture(t);
  const file = (name) => path.join(council, name);
  fs.appendFileSync(file("principles.md"), Buffer.from([0x0d, 0x0a, 0xff, 0x00]));
  fs.writeFileSync(file("local.jsonc"), '// Personal overlay\n{"version": 2, "roles": {}}\n');
  fs.writeFileSync(file("notes.md"), "mine\n");
  fs.writeFileSync(file("references/mine.md"), "also mine\n");
  const before = snapshot(council);

  const preview = run(root);
  assert.equal(preview.status, 0);
  assert.ok(preview.stdout.includes("move: .codex-council/local.jsonc -> .codex-council/config/local.jsonc"));
  assert.deepEqual(snapshot(council), before);

  assert.equal(run(root, "--apply").status, 0);
  const moved = new Map(MIGRATION_MAP);
  const expected = Object.fromEntries(Object.entries(before).map(([name, bytes]) => [moved.get(name) ?? name, bytes]));
  expected[".gitignore"] = Buffer.concat([Buffer.from(before[".gitignore"], "base64"),
    Buffer.from("/config/local.jsonc\n")]).toString("base64");
  const after = snapshot(council);
  assert.deepEqual(after, expected);
  assert.equal(loadCouncilDirectory(root).ok, true);

  // The map covers what initialization creates and agrees with the loader.
  const unmoved = Object.keys(before).filter((name) => !moved.has(name)).sort();
  assert.deepEqual(unmoved, [".gitignore", "README.md", "notes.md", "references/mine.md"]);
  for (const [from, to] of MIGRATION_MAP) assert.equal(councilFilePath(council, from), file(to), from);

  const again = run(root, "--apply");
  assert.equal(again.status, 0);
  assert.ok(again.stdout.includes("Nothing to migrate."));
  assert.deepEqual(snapshot(council), after);
});

test("an owner's role policy moves with exact bytes and keeps its effect", (t) => {
  const { root, council } = fixture(t);
  const flat = path.join(council, "role-policy.jsonc");
  const grouped = path.join(council, "config/role-policy.jsonc");
  const roles = Object.fromEntries(ROLE_NAMES.map((role) =>
    [role, { quorum: 1, width: role === "planner" ? 7 : 2, "parallel-agents": 1 }]));
  const bytes = Buffer.from(`// Owner limits \u2014 keep\r\n${JSON.stringify({ version: 1, roles })}\r\n\r\n`);
  fs.writeFileSync(flat, bytes);
  const loaded = loadCouncilDirectory(root);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.roles.planner.width, 7, "the policy is in effect before the move");
  const before = snapshot(council);

  const preview = run(root);
  assert.equal(preview.status, 0);
  assert.ok(preview.stdout.includes("move: .codex-council/role-policy.jsonc -> .codex-council/config/role-policy.jsonc"));
  assert.deepEqual(snapshot(council), before);

  assert.equal(run(root, "--apply").status, 0);
  assert.equal(fs.existsSync(flat), false);
  assert.ok(fs.readFileSync(grouped).equals(bytes));
  const moved = loadCouncilDirectory(root);
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.roles, loaded.roles);

  const after = snapshot(council);
  assert.ok(run(root, "--apply").stdout.includes("Nothing to migrate."));
  assert.deepEqual(snapshot(council), after);

  // A project an earlier migration left with only its policy at the top level.
  fs.renameSync(grouped, flat);
  assert.equal(run(root, "--apply").status, 0);
  assert.deepEqual(snapshot(council), after);
});

test("two role policies block the migration unless identical, and a linked one is refused", (t) => {
  const { root, council } = fixture(t);
  const flat = path.join(council, "role-policy.jsonc");
  const grouped = path.join(council, "config/role-policy.jsonc");
  fs.mkdirSync(path.dirname(grouped));
  fs.writeFileSync(grouped, '{"version": 1, "roles": {}}\n');
  const before = snapshot(council);
  for (const args of [[], ["--apply"]]) {
    const blocked = run(root, ...args);
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stderr.includes(".codex-council/role-policy.jsonc and .codex-council/config/role-policy.jsonc differ"));
    assert.deepEqual(snapshot(council), before);
  }

  const outside = path.join(root, "outside.jsonc");
  fs.writeFileSync(outside, "{}\n");
  for (const file of [flat, grouped]) {
    const saved = fs.readFileSync(file);
    fs.unlinkSync(file);
    fs.symlinkSync(outside, file);
    const linked = snapshot(council);
    assert.equal(run(root, "--apply").status, 1);
    assert.deepEqual(snapshot(council), linked);
    assert.equal(fs.readFileSync(outside, "utf8"), "{}\n");
    fs.unlinkSync(file);
    fs.writeFileSync(file, saved);
  }

  fs.copyFileSync(flat, grouped);
  const kept = fs.readFileSync(flat);
  assert.equal(run(root, "--apply").status, 0);
  assert.equal(fs.existsSync(flat), false);
  assert.ok(fs.readFileSync(grouped).equals(kept));
});

test("an earlier layout without a role policy migrates without gaining one", (t) => {
  const { root, council } = fixture(t);
  fs.unlinkSync(path.join(council, "role-policy.jsonc"));
  const loaded = loadCouncilDirectory(root);
  assert.equal(loaded.ok, true);
  const applied = run(root, "--apply");
  assert.equal(applied.status, 0);
  assert.equal(applied.stdout.includes("role-policy.jsonc"), false);
  assert.equal(Object.keys(snapshot(council)).some((name) => name.endsWith("role-policy.jsonc")), false);
  const moved = loadCouncilDirectory(root);
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.roles, loaded.roles);
});

test("one differing destination blocks every change; identical ones only remove the old copy", (t) => {
  const { root, council } = fixture(t);
  const file = (name) => path.join(council, name);
  fs.mkdirSync(file("roles"));
  fs.mkdirSync(file("config"));
  fs.copyFileSync(file("principles.md"), file("roles/principles.md"));
  fs.writeFileSync(file("config/agents.json"), "different\n");
  const before = snapshot(council);

  const blocked = run(root, "--apply");
  assert.equal(blocked.status, 1);
  assert.ok(blocked.stderr.includes(".codex-council/agents.json and .codex-council/config/agents.json differ"));
  assert.deepEqual(snapshot(council), before);

  fs.copyFileSync(file("agents.json"), file("config/agents.json"));
  assert.equal(run(root, "--apply").status, 0);
  for (const [from, to] of [["principles.md", "roles/principles.md"], ["agents.json", "config/agents.json"]]) {
    assert.equal(fs.existsSync(file(from)), false, from);
    assert.equal(fs.readFileSync(file(to)).toString("base64"), before[from], to);
  }
});

test("links and non-regular paths are refused before any change", (t) => {
  const { root, council } = fixture(t);
  const file = (name) => path.join(council, name);
  const refused = () => {
    const before = snapshot(council);
    assert.equal(run(root, "--apply").status, 1);
    assert.deepEqual(snapshot(council), before);
  };

  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, file("config"));
  refused();
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(file("config"));

  fs.mkdirSync(file("roles/critic.md"), { recursive: true });
  refused();
  fs.rmSync(file("roles"), { recursive: true });

  fs.unlinkSync(file("agents.json"));
  fs.symlinkSync(file("config.jsonc"), file("agents.json"));
  refused();
});
