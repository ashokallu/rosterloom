import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { councilFilePath, initCouncilDirectory, loadCouncilDirectory } from "./council-config.mjs";
import { MIGRATION_MAP } from "./council-migrate-layout.mjs";

const cli = fileURLToPath(new URL("./council-migrate-layout.mjs", import.meta.url));
const run = (root, ...args) => spawnSync(process.execPath, [cli, "--project-root", root, ...args], { encoding: "utf8" });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "council-migrate-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, council: initCouncilDirectory(root).directory };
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
