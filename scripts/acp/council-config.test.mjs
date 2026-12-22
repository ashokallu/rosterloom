import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  AGENT_KINDS, ROLES, ROLE_NAMES, MIGRATION_HINT, checkCouncilCatalog,
  parseCouncilConfig, parseCouncilRolePolicy, renderTemplate, stripJsonComments, loadCouncilDirectory, initCouncilDirectory, loadOrchestratorPolicy, councilFilePath,
  installedCatalogCommand, localizeInstallPrefix, INSTALLED_APP_ROOT, INSTALLED_INIT_COMMAND,
} from "./council-config.mjs";
import { createCouncilPolicyGuard, loadProjectCouncilDefaults } from "../../linux-features/acp-task-ui/host-council-defaults.mjs";

const seat = { agent: "claude-code", model: "fixture-model", "reasoning-effort": "high" };
const block = (seats = [seat]) => ({ quorum: 1, width: 2, seats });
const config = () => ({ version: 2, roles: Object.fromEntries(ROLE_NAMES.map((name) => [name, block()])) });
const parse = (value, options) => parseCouncilConfig(JSON.stringify(value), options);
function project(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "council-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function write(root, name, value) {
  fs.writeFileSync(councilFilePath(path.join(root, ".codex-council"), name), typeof value === "string" ? value : JSON.stringify(value));
}
const cliPath = fileURLToPath(new URL("./council-config.mjs", import.meta.url));
const cli = (cwd, ...args) => spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8" });

test("six fixed contracts distinguish producers from judges", () => {
  assert.deepEqual(ROLE_NAMES, ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"]);
  assert.ok(ROLE_NAMES.every(name => ROLES[name].access === "read-only"));
  assert.deepEqual(ROLES.critic.takes, ["investigation", "plan", "architecture"]);
  assert.deepEqual(ROLES.critic.verdicts, ["accept", "revise", "reject"]);
  assert.deepEqual(ROLES["code-reviewer"].verdicts, ["approve", "changes-requested", "blocking"]);
  assert.deepEqual(ROLES["code-reviewer"].takes, ["diff", "branch", "commit", "files", "candidate"]);
  assert.ok(ROLE_NAMES.every(name => ROLES[name].mayWriteOwnWorktree));
});

test("JSONC preserves strings, escapes, positions and token boundaries", () => {
  const text = '{/* note */ "url": "https://example.test//a\\\"b", // line\n"n": 1 }';
  const stripped = stripJsonComments(text);
  assert.equal(stripped.length, text.length);
  assert.equal(stripped.split("\n").length, text.split("\n").length);
  assert.equal(JSON.parse(stripped).url, 'https://example.test//a"b');
  for (const bad of ['{"a": 1/*x*/2}', '{"a": tr/*x*/ue}', '{} /* unterminated', '{}/*/']) {
    assert.equal(parseCouncilConfig(bad).ok, false, bad);
  }
  assert.deepEqual(JSON.parse(stripJsonComments('{} // end')), {});
});

test("duplicate JSON fields including escaped spellings fail closed", () => {
  for (const text of [
    '{"version":1,"version":1,"roles":{}}',
    '{"version":1,"roles":{"critic":{},"critic":{}}}',
    '{"version":1,"roles":{"critic":{"width":1,"width":2}}}',
    '{"version":1,"roles":{},"\\u0076ersion":1}',
  ]) {
    const result = parseCouncilConfig(text);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /duplicate field/);
    assert.deepEqual(result.roles, {});
  }
});

test("complete config preserves exact tuples including empty effort", () => {
  const source = config();
  source.roles.critic.seats = AGENT_KINDS.map((agent) => ({ ...seat, agent, "reasoning-effort": "" }));
  const result = parse(source);
  assert.equal(result.ok, true);
  assert.deepEqual(Object.fromEntries(ROLE_NAMES.map((role) => [role, result.roles[role].seats])),
    Object.fromEntries(ROLE_NAMES.map((role) => [role, source.roles[role].seats])));
  assert.equal(result.roles.critic.seats[0]["reasoning-effort"], "");
});

test("invalid config never exposes partially valid roles", () => {
  const changes = [
    (c) => { c.version = 1; },
    (c) => { c.extra = true; },
    (c) => { delete c.roles.planner; },
    (c) => { c.roles.extra = block(); },
    (c) => { c.roles.critic.access = "write"; },
    (c) => { c.roles.critic.seats[0].optional = true; },
    (c) => { c.roles.critic.seats[0].agent = "Claude"; },
    (c) => { c.roles.critic.seats[0].model = " "; },
    (c) => { delete c.roles.critic.seats[0]["reasoning-effort"]; },
    (c) => { c.roles.critic.seats = [null]; },
    (c) => { c.roles.critic.seats = {}; },
    (c) => { c.roles.critic.seats = [seat, seat]; },
    (c) => { c.roles.critic = null; },
  ];
  for (const mutate of changes) {
    const source = structuredClone(config()); mutate(source);
    const result = parse(source);
    assert.equal(result.ok, false, JSON.stringify(source));
    assert.deepEqual(result.roles, {});
    assert.ok(result.errors.length);
  }
  for (const source of [null, [], 42, {}]) assert.equal(parse(source).ok, false);
});

test("quorum and width bounds reject fractions, negative values and unsafe integers", () => {
  const source = { version: 1, roles: structuredClone(parseCouncilRolePolicy(null).roles) };
  for (const [quorum, width] of [[-1, 1], [2, 1], [0.5, 2], [0, 0], [1, 1.5], [1, 2 ** 54]]) {
    source.roles.planner = { quorum, width, "parallel-agents": 1 };
    assert.equal(parseCouncilRolePolicy(JSON.stringify(source)).ok, false);
  }
  source.roles.planner = { quorum: 0, width: 1, "parallel-agents": 1 };
  assert.equal(parseCouncilRolePolicy(JSON.stringify(source)).ok, true);
});

test("overlay permits partial role selection but requires complete replacement blocks", () => {
  const source = { version: 2, roles: { critic: block([]) } };
  assert.equal(parse(source).ok, false);
  assert.equal(parse(source, { overlay: true }).ok, true);
  delete source.roles.critic.seats;
  assert.equal(parse(source, { overlay: true }).ok, false);
});

test("templates remain valid and unavailable; catalog entries are comments only", () => {
  for (const catalog of [{}, { "claude-code": [{ id: "fixture", efforts: ["high", ""] }] }]) {
    const text = renderTemplate(catalog);
    const result = parseCouncilConfig(text);
    assert.equal(result.ok, true, result.errors.join("; "));
    for (const name of ROLE_NAMES) assert.deepEqual(result.roles[name].seats, []);
    for (const heading of ["HOW TO EDIT", "BASE VS LOCAL", "ROLE FIELDS", "SEAT FIELDS",
      "MULTIPLE MODELS AND SESSIONS", "SAFETY AND DEPENDENCIES"]) {
      assert.match(text, new RegExp(`// ${heading}`));
    }
    assert.match(text, /<council-skill-dir>\/scripts\/council-config\.mjs --check/);
    assert.doesNotMatch(text, /node scripts\/acp\/council-config\.mjs/);
    assert.match(text, /replaces the seats and reuse settings/);
    assert.match(text, /Set quorum, width, parallel-agents and auto-writes\s+\/\/ only in \.codex-council\/config\/role-policy\.jsonc/);
    assert.match(text, /reuse-from: optional other read-only producer roles/);
    assert.match(text, /reasoning-effort: exact offered effort ID/);
    assert.match(text, /These preferences do not authorize provider use/);
    assert.match(text, new RegExp(AGENT_KINDS.slice(0, 4).join(", ") + ","));
    assert.match(text, new RegExp(AGENT_KINDS.slice(4).join(", ") + "\\. This identifies the harness"));
  }
});

test("fresh CLI init writes the canonical project config and example", (t) => {
  const root = project(t);
  assert.equal(cli(root, "--init", "--no-catalog").status, 0);

  const council = path.join(root, ".codex-council");
  assert.deepEqual(fs.readdirSync(council).sort(), [".gitignore", "README.md", "config", "roles", "setup"]);
  const example = fs.readFileSync(path.join(council, "config/config.jsonc.example"), "utf8");
  assert.equal(example, renderTemplate());
  assert.equal(fs.readFileSync(path.join(council, "config/config.jsonc"), "utf8"), example);
  const policyText = fs.readFileSync(path.join(council, "config/role-policy.jsonc"), "utf8");
  const policy = parseCouncilRolePolicy(policyText);
  assert.equal(policy.ok, true);
  assert.match(policyText, /preselect supported isolated-worktree\s*\/\/ edits/);
  assert.ok(!Object.hasOwn(JSON.parse(stripJsonComments(example)).roles.workhorse, "auto-writes"));
  const config = parseCouncilConfig(example, { rolePolicy: policy.roles });
  assert.equal(config.ok, true);
  assert.deepEqual(Object.fromEntries(ROLE_NAMES.map(role => [role, config.roles[role]["parallel-agents"]])), {
    investigator: 4, planner: 4, critic: 2, architect: 4, workhorse: 4, "code-reviewer": 4,
  });
  assert.equal(config.roles.workhorse["auto-writes"], false);
  assert.equal(fs.existsSync(path.join(council, "model-catalog.jsonc")), false);
});

test("fresh CLI init preserves a project favourite saved before setup", (t) => {
  const root = project(t);
  const config = path.join(root, ".codex-council", "config");
  fs.mkdirSync(config, { recursive: true });
  const favourite = path.join(config, "favourite-council-config.jsonc");
  const content = '// Saved before Council setup.\n{}\n';
  fs.writeFileSync(favourite, content);
  assert.equal(cli(root, "--init", "--no-catalog").status, 0);
  assert.equal(fs.readFileSync(favourite, "utf8"), content);
  assert.ok(fs.existsSync(path.join(config, "config.jsonc")));
  assert.ok(fs.existsSync(path.join(root, ".codex-council", "roles", "workhorse.md")));
});

test("project declaration checks ignore the example and model catalog", (t) => {
  const root = project(t);
  assert.equal(initCouncilDirectory(root).ok, true);
  write(root, "config.jsonc.example", "// Example being edited\n");
  write(root, "model-catalog.jsonc", "// Catalog being regenerated\n");

  assert.equal(cli(root, "--check").status, 0);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", "config/config.jsonc"), "utf8"), renderTemplate());
});

test("docs refresh adds a missing config example and role policy and preserves project edits", (t) => {
  const root = project(t);
  const initialized = initCouncilDirectory(root);
  assert.equal(initialized.ok, true);
  const council = initialized.directory;
  const examplePath = path.join(council, "config/config.jsonc.example");
  const policyPath = path.join(council, "config/role-policy.jsonc");
  const defaultPolicy = fs.readFileSync(policyPath, "utf8");
  fs.unlinkSync(examplePath);
  fs.unlinkSync(policyPath);
  const projectFiles = {
    "config.jsonc": `// Shared project preferences\n${initialized.configText}`,
    "local.jsonc": '// Personal overlay\n{"version": 2, "roles": {}}\n',
    "model-catalog.jsonc": '// Local inventory\n{"version": 1, "agents": []}\n',
  };
  for (const [name, content] of Object.entries(projectFiles)) write(root, name, content);

  assert.equal(cli(root, "--init", "--refresh-docs").status, 0);
  assert.equal(fs.readFileSync(examplePath, "utf8"), renderTemplate());
  assert.equal(fs.readFileSync(policyPath, "utf8"), defaultPolicy);

  const editedExample = "// Project notes for this example\n";
  fs.writeFileSync(examplePath, editedExample);
  const editedPolicy = "// Project role limits\n" + defaultPolicy;
  fs.writeFileSync(policyPath, editedPolicy);
  assert.equal(cli(root, "--init", "--refresh-docs").status, 0);
  assert.equal(fs.readFileSync(examplePath, "utf8"), editedExample);
  assert.equal(fs.readFileSync(policyPath, "utf8"), editedPolicy);
  for (const [name, content] of Object.entries(projectFiles)) {
    assert.equal(fs.readFileSync(councilFilePath(council, name), "utf8"), content);
  }
});

test("init writes complete briefs and base once without overwriting project choices", (t) => {
  const root = project(t);
  const result = initCouncilDirectory(root);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.deepEqual(Object.keys(result.briefs), ROLE_NAMES);
  assert.deepEqual(result.warnings, []);
  const council = path.join(root, ".codex-council");
  const read = (name) => fs.readFileSync(path.join(council, name), "utf8");
  const mainPolicy = read("roles/orchestrator.md");
  assert.equal(loadOrchestratorPolicy(root).text, mainPolicy);
  assert.doesNotMatch(mainPolicy, /^role:/m);
  assert.ok(read("README.md").includes("](setup/ACP-INSTALL.md)"));
  assert.ok(read("README.md").includes("](roles/references/paired-role-workflow.md)"));
  assert.ok(read("setup/ACP-INSTALL.md").includes("](../config/config.jsonc.example)"));
  assert.ok(read("roles/references/authority-and-targets.md").trim());
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", ".gitignore"), "utf8"),
    "/config/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc\n");
  assert.equal(fs.existsSync(path.join(root, ".codex-council", "config/local.jsonc")), false);
  const configPath = path.join(root, ".codex-council", "config/config.jsonc");
  const ownerConfig = '// owner choices\n' + JSON.stringify(config());
  const ownerLocal = '// private choices\n' + JSON.stringify({ version: 2, roles: { critic: block([]) } });
  fs.writeFileSync(configPath, ownerConfig);
  write(root, "local.jsonc", ownerLocal);
  write(root, "planner.md", "owner text");
  write(root, "orchestrator.md", "owner Main policy");
  assert.throws(() => initCouncilDirectory(root), /refusing to overwrite/);
  assert.equal(fs.readFileSync(configPath, "utf8"), ownerConfig);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", "config/local.jsonc"), "utf8"), ownerLocal);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", "roles/planner.md"), "utf8"), "owner text");
  assert.equal(loadOrchestratorPolicy(root).text, "owner Main policy");
  fs.unlinkSync(path.join(root, ".codex-council", "roles/planner.md"));
  assert.throws(() => initCouncilDirectory(root), /refusing to overwrite/);
  assert.equal(fs.existsSync(path.join(root, ".codex-council", "roles/planner.md")), false);
  assert.equal(fs.readFileSync(configPath, "utf8"), ownerConfig);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", "config/local.jsonc"), "utf8"), ownerLocal);
});

test("documented existing-project copy reads before writing and refuses overwrite", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const sourceSkill = fileURLToPath(new URL(
    "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration", import.meta.url));
  const guide = fs.readFileSync(path.join(sourceSkill, "references", "council-setup.md"), "utf8");
  const snippet = [...guide.matchAll(/```bash\n([\s\S]*?)\n```/g)]
    .map((match) => match[1]).find((block) => block.includes("/briefs/orchestrator.md"));
  assert.ok(snippet, "the published copy command is exercised directly");
  assert.match(guide, /distribution source checkout or a separate Node installation is not needed/);
  const destination = path.join(root, ".codex-council", "roles/orchestrator.md");
  const template = fs.readFileSync(path.join(sourceSkill, "briefs", "orchestrator.md"));
  const env = { ...process.env, project_root: root, council_node: process.execPath };
  delete env.council_skill_dir;
  fs.unlinkSync(destination);
  const run = (command = snippet, extraEnv = {}) => spawnSync("bash", ["-ec", command], {
    cwd: os.tmpdir(), env: { ...env, ...extraEnv }, encoding: "utf8",
  });
  assert.notEqual(run().status, 0, "unset skill path fails before any destination write");
  assert.equal(fs.existsSync(destination), false);
  assert.notEqual(run(snippet, { council_skill_dir: path.join(root, "missing skill") }).status, 0);
  assert.equal(fs.existsSync(destination), false, "failed source read leaves destination absent");
  const emptySkill = path.join(root, "blank skill");
  fs.mkdirSync(path.join(emptySkill, "briefs"), { recursive: true });
  fs.writeFileSync(path.join(emptySkill, "briefs", "orchestrator.md"), " \n");
  assert.notEqual(run(snippet, { council_skill_dir: emptySkill }).status, 0);
  assert.equal(fs.existsSync(destination), false, "blank source leaves destination absent");
  fs.writeFileSync(path.join(emptySkill, "briefs", "orchestrator.md"), template);
  assert.notEqual(run(snippet, { council_skill_dir: emptySkill }).status, 0);
  assert.equal(fs.existsSync(destination), false, "missing workflow source leaves destination absent");
  const reference = path.join(root, ".codex-council", "roles", "references", "paired-role-workflow.md");
  const workflow = fs.readFileSync(reference);
  fs.writeFileSync(reference, "owner workflow");
  assert.notEqual(run(snippet, { council_skill_dir: sourceSkill }).status, 0);
  assert.equal(fs.readFileSync(reference, "utf8"), "owner workflow", "custom workflow is never overwritten");
  assert.equal(fs.existsSync(destination), false);
  fs.unlinkSync(reference);
  // Other independently generated references remain intact.

  assert.equal(run(snippet, { council_skill_dir: sourceSkill }).status, 0, "loaded skill works from another cwd");
  assert.deepEqual(fs.readFileSync(destination), template);
  assert.deepEqual(fs.readFileSync(reference), fs.readFileSync(path.join(sourceSkill, "briefs/references/paired-role-workflow.md")));
  fs.writeFileSync(destination, "owner policy");
  assert.notEqual(run(snippet, { council_skill_dir: sourceSkill }).status, 0);
  assert.equal(fs.readFileSync(destination, "utf8"), "owner policy");
  fs.unlinkSync(destination);
  assert.equal(run(snippet, { council_skill_dir: sourceSkill }).status, 0, "loaded-skill route works too");
  assert.deepEqual(fs.readFileSync(destination), template);
});

test("Main policy loading is separate from backward-compatible declaration checks", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const file = path.join(root, ".codex-council", "roles/orchestrator.md");
  fs.unlinkSync(file);
  const legacy = loadCouncilDirectory(root);
  assert.equal(legacy.ok, true);
  assert.deepEqual(Object.keys(legacy.briefs), ROLE_NAMES);
  assert.match(legacy.warnings.join("\n"), /orchestrator.md is missing/);
  assert.match(cli(root, "--check", root).stdout, /advisory: orchestrator.md is missing/);
  assert.throws(() => loadOrchestratorPolicy(root), /ENOENT/);
  fs.writeFileSync(file, " \n");
  assert.equal(loadCouncilDirectory(root).ok, true);
  assert.throws(() => loadOrchestratorPolicy(root), /must be nonempty/);
  fs.unlinkSync(file);
  const elsewhere = path.join(root, "outside-policy.md");
  fs.writeFileSync(elsewhere, "outside policy");
  fs.symlinkSync(elsewhere, file);
  assert.equal(loadCouncilDirectory(root).ok, false);
  assert.throws(() => loadOrchestratorPolicy(root), /symbolic links/);
});

test("an invalid Main template fails initialization before creating project files", (t) => {
  const root = project(t);
  const sourceSkill = fileURLToPath(new URL(
    "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration", import.meta.url));
  const copy = path.join(root, "skill");
  fs.cpSync(sourceSkill, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "briefs", "orchestrator.md"), " \n");
  const result = spawnSync(process.execPath,
    [path.join(copy, "scripts", "council-config.mjs"), "--init", root], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Main policy must be nonempty/);
  assert.equal(fs.existsSync(path.join(root, ".codex-council")), false);
});

for (const appRoot of ["/opt/codex-desktop", "/opt/rosterloom"]) {
  test(`template mode preserves every byte except the install prefix for ${appRoot}`, (t) => {
    const source = new URL("../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/config.jsonc.example", import.meta.url);
    const result = spawnSync(process.execPath, [cliPath, "--template"], {
      cwd: project(t), encoding: "utf8", env: { ...process.env, CODEX_LINUX_APP_DIR: appRoot },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, fs.readFileSync(source, "utf8").replaceAll("/opt/rosterloom", appRoot));
  });
}

test("directory load preserves comments and replaces whole roles from local overlay", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const base = '// owner note\n' + JSON.stringify(config());
  const seats = [{ agent: "claude-code", model: "opus", "reasoning-effort": "high" }];
  const overlay = '// local preference\n' + JSON.stringify({ version: 2, roles: { critic: { quorum: "unused", width: 0, seats } } });
  write(root, "config.jsonc", base); write(root, "local.jsonc", overlay);
  const result = loadCouncilDirectory(path.join(root, ".codex-council"));
  assert.equal(result.ok, true);
  assert.equal(result.configText, base); assert.equal(result.localText, overlay);
  assert.deepEqual(result.roles.critic, { quorum: 1, width: 2, "parallel-agents": 2, seats });
  assert.deepEqual(result.roles.workhorse, { quorum: 1, width: 4, "parallel-agents": 4, "auto-writes": false, seats: [seat] });
});

test("invalid overlay and base cannot be repaired by merging", (t) => {
  const root = project(t); initCouncilDirectory(root);
  write(root, "local.jsonc", { version: 2, roles: { critic: { width: 4 } } });
  let result = loadCouncilDirectory(root);
  assert.equal(result.ok, false); assert.deepEqual(result.roles, {});
  write(root, "local.jsonc", config());
  write(root, "config.jsonc", { version: 2, roles: {} });
  result = loadCouncilDirectory(root);
  assert.equal(result.ok, false); assert.deepEqual(result.roles, {});
});

test("project role instructions accept arbitrary owner edits without template comparisons", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const texts = ["My own instructions without frontmatter.\n",
    "---\nrole: something-else\ncustom: anything\n---\nProject-specific rules.\n", ""];
  for (const [index, role] of ROLE_NAMES.entries()) write(root, `${role}.md`, texts[index % texts.length]);
  const result = loadCouncilDirectory(root);
  assert.equal(result.ok, true, result.errors.join('; '));
  for (const [index, role] of ROLE_NAMES.entries()) {
    assert.equal(result.briefs[role].text, texts[index % texts.length]);
    assert.equal(result.briefs[role].role, role);
  }
  assert.deepEqual(result.briefs.critic.verdicts, ['accept', 'revise', 'reject']);
  assert.equal(cli(root, "--check", root).status, 0);
});

test("legacy file is rejected with explicit mapping even beside valid directory", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const legacy = path.join(root, ".codex-council.jsonc");
  fs.writeFileSync(legacy, "{}");
  for (const target of [root, path.join(root, ".codex-council"), legacy]) {
    assert.ok(loadCouncilDirectory(target).errors.includes(MIGRATION_HINT));
  }
  assert.throws(() => initCouncilDirectory(root), /copy architect to both planner and architect/);
});

test("init rejects missing roots, symlink roots, symlink target and existing file without partial writes", (t) => {
  const root = project(t);
  assert.throws(() => initCouncilDirectory(path.join(root, "missing")));
  assert.deepEqual(fs.readdirSync(root), []);
  const outside = project(t);
  const link = path.join(root, "link"); fs.symlinkSync(outside, link);
  assert.throws(() => initCouncilDirectory(link), /symbolic links/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.symlinkSync(outside, path.join(root, ".codex-council"));
  assert.throws(() => initCouncilDirectory(root), /refusing to overwrite/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("loader rejects directory, config, overlay and brief symlink escapes", (t) => {
  for (const name of ["config.jsonc", "local.jsonc", "planner.md"]) {
    const root = project(t); initCouncilDirectory(root);
    const target = councilFilePath(path.join(root, ".codex-council"), name);
    fs.rmSync(target, { force: true }); fs.symlinkSync("/etc/hosts", target);
    const result = loadCouncilDirectory(root);
    assert.equal(result.ok, false); assert.deepEqual(result.roles, {});
    assert.ok(result.errors.some((error) => error.includes("symbolic links")));
  }
  const root = project(t); const other = project(t); initCouncilDirectory(other);
  fs.symlinkSync(path.join(other, ".codex-council"), path.join(root, ".codex-council"));
  assert.equal(loadCouncilDirectory(root).ok, false);
});

test("CLI supports init/check defaults, exact directory paths and useful failures", (t) => {
  const root = project(t);
  assert.equal(cli(root, "--check").status, 1);
  let result = cli(root, "--init", "--no-catalog"); assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /runtime eligibility not checked/);
  assert.equal(cli(root, "--check", path.join(root, ".codex-council")).status, 0);
  assert.equal(cli(root, "--init", root).status, 0);
  assert.equal(cli(root, "--unknown").status, 2);
  assert.equal(cli(root, "--check", root, "extra").status, 1);
  assert.equal(parseCouncilConfig(cli(root, "--template").stdout).ok, true);
});

// An app-shaped copy of the skill resolves the catalog command inside the same
// tree, so these cases never run the machine's installed package.
function appFixture(t, exitCode) {
  const app = project(t);
  const skill = path.join(app, "resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration");
  fs.cpSync(fileURLToPath(new URL(
    "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration", import.meta.url)), skill, { recursive: true });
  const trace = path.join(app, "catalog-trace");
  const command = path.join(app, ".codex-linux/features/acp-task-ui/acp/codex-desktop-acp");
  if (exitCode !== null) {
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${trace}'\nexit ${exitCode}\n`, { mode: 0o755 });
  }
  const root = path.join(app, "project with space");
  fs.mkdirSync(root);
  const run = (...args) => spawnSync(process.execPath, [path.join(skill, "scripts/council-config.mjs"), ...args],
    { cwd: root, encoding: "utf8" });
  return { root, trace, command, run, briefs: path.join(skill, "briefs") };
}

test("first successful CLI init runs the installed catalog once for the exact project", (t) => {
  const { root, trace, run } = appFixture(t, 0);
  const first = run("--init");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, "");
  const calls = `council-catalog\n--project-root\n${fs.realpathSync(root)}\n`;
  assert.equal(fs.readFileSync(trace, "utf8"), calls);
  const council = path.join(root, ".codex-council");
  const guide = path.join(council, "setup/ACP-INSTALL.md");
  const role = path.join(council, "roles/workhorse.md");
  const agents = path.join(council, "config/agents.json");
  const expectedGuide = fs.readFileSync(guide, "utf8");
  const expectedRole = fs.readFileSync(role, "utf8");
  const customRole = expectedRole + "\nProject-specific guidance.\n";
  const agentChoices = fs.readFileSync(agents, "utf8").replace('"disabled"', '"enabled"');
  fs.writeFileSync(agents, agentChoices);
  fs.writeFileSync(role, customRole);
  fs.writeFileSync(guide, "Earlier install guide.\n");
  assert.equal(run("--init", root).status, 0);
  assert.equal(fs.readFileSync(guide, "utf8"), "Earlier install guide.\n");
  assert.equal(run("--init", "--refresh-docs", root).status, 0);
  assert.equal(fs.readFileSync(guide, "utf8"), expectedGuide);
  assert.equal(fs.readFileSync(role, "utf8"), customRole);
  fs.writeFileSync(guide, "Earlier install guide.\n");
  assert.equal(run("--init", "--refresh-docs", "--refresh-briefs", root).status, 0);
  assert.equal(fs.readFileSync(guide, "utf8"), expectedGuide);
  assert.equal(fs.readFileSync(role, "utf8"), customRole);
  assert.equal(fs.readFileSync(agents, "utf8"), agentChoices);
  assert.equal(run("--check", root).status, 0);
  assert.equal(fs.readFileSync(trace, "utf8"), calls, "existing council operations never refresh the catalog");

  fs.unlinkSync(guide);
  fs.symlinkSync(role, guide);
  assert.equal(run("--init", "--refresh-docs", root).status, 1);
  assert.equal(fs.readFileSync(role, "utf8"), customRole);
});

test("brief refresh updates pristine files and reports conflicting project edits", (t) => {
  const { root, briefs, run } = appFixture(t, 0);
  assert.equal(run("--init", "--no-catalog", root).status, 0);
  const council = path.join(root, ".codex-council");
  const role = path.join(council, "roles/workhorse.md");
  const referenceName = "references/workhorse-recovery.md";
  const reference = path.join(council, "roles", referenceName);
  const savedRole = fs.readFileSync(role, "utf8") + "\nProject-specific guidance.\n";
  fs.writeFileSync(role, savedRole);
  fs.appendFileSync(path.join(briefs, "workhorse.md"), "\nNew packaged guidance.\n");
  fs.appendFileSync(path.join(briefs, referenceName), "\nNew packaged reference.\n");

  const result = run("--init", "--refresh-briefs", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Council brief conflict: workhorse\.md \(project and packaged copies both changed\)/);
  assert.equal(fs.readFileSync(role, "utf8"), savedRole);
  assert.match(fs.readFileSync(reference, "utf8"), /New packaged reference\./);

  fs.writeFileSync(role, fs.readFileSync(path.join(briefs, "workhorse.md"), "utf8"));
  assert.equal(run("--init", "--refresh-briefs", root).status, 0);
  fs.appendFileSync(path.join(briefs, "workhorse.md"), "\nAnother packaged update.\n");
  assert.equal(run("--init", "--refresh-briefs", root).status, 0);
  assert.match(fs.readFileSync(role, "utf8"), /Another packaged update\./);
});

test("brief refresh preserves legacy files with no matching baseline", (t) => {
  const { root, briefs, run } = appFixture(t, 0);
  assert.equal(run("--init", "--no-catalog", root).status, 0);
  const council = path.join(root, ".codex-council");
  fs.unlinkSync(path.join(council, "config/.brief-baselines.json"));
  const role = path.join(council, "roles/workhorse.md");
  const savedRole = fs.readFileSync(role, "utf8") + "\nOlder project guidance.\n";
  fs.writeFileSync(role, savedRole);
  const missingReference = "references/workhorse-recovery.md";
  fs.unlinkSync(path.join(council, "roles", missingReference));

  const result = run("--init", "--refresh-briefs", root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Council brief conflict: workhorse\.md \(no matching packaged baseline\)/);
  assert.equal(fs.readFileSync(role, "utf8"), savedRole);
  assert.equal(fs.readFileSync(path.join(council, "roles", missingReference), "utf8"),
    fs.readFileSync(path.join(briefs, missingReference), "utf8"));
});

test("CLI init can skip the catalog, and library init never runs it", (t) => {
  const { root, trace, run } = appFixture(t, 0);
  assert.equal(run("--init", root, "--no-catalog").status, 0);
  assert.equal(fs.existsSync(trace), false);
  assert.equal(run("--check", "--no-catalog").status, 1);
});

for (const [label, exitCode, reason] of [["failing", 3, /exit code 3/], ["missing", null, /installed command not found/]]) {
  test(`${label} initial catalog keeps the new council and prints a retry command`, (t) => {
    const { root, command, run } = appFixture(t, exitCode);
    const result = run("--init", root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, reason);
    assert.match(result.stderr, /The council was created/);
    assert.ok(result.stderr.includes(`Retry: ${command} council-catalog --project-root '${root}'`));
    assert.equal(loadCouncilDirectory(root).ok, true);
  });
}

test("catalog command resolves inside the app tree, otherwise from the installed package", () => {
  const tool = ".codex-linux/features/acp-task-ui/acp/codex-desktop-acp";
  const scripts = "resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts";
  assert.equal(installedCatalogCommand(`/srv/app/${scripts}`), `/srv/app/${tool}`);
  assert.equal(installedCatalogCommand("/home/u/.codex/plugins/cache/x/scripts"), `/opt/rosterloom/${tool}`);
});

test("templates written for the generic root name the installed package", () => {
  const text = "/opt/rosterloom/start.sh";
  assert.equal(localizeInstallPrefix(text, "/opt/rosterloom-beta"), "/opt/rosterloom-beta/start.sh");
  assert.equal(localizeInstallPrefix(text, "/tmp/.mount_x/opt/rosterloom"), "/opt/rosterloom/start.sh");
  // Neither a build directory nor the launcher's own path reaches project files.
  assert.equal(localizeInstallPrefix(text, "/home/u/build/rosterloom-app"), `${INSTALLED_APP_ROOT}/start.sh`);
});

test("config header documents the exact installed init command", () => {
  const text = renderTemplate().replace(/^\/\/ {3}/gm, "");
  assert.ok(text.includes(INSTALLED_INIT_COMMAND));
  assert.equal(INSTALLED_INIT_COMMAND.replace(/ \\\n {2}/g, " "),
    `${INSTALLED_APP_ROOT}/resources/cua_node/bin/node ${INSTALLED_APP_ROOT}/resources/plugins/openai-bundled/plugins/`
    + "acp-client/skills/acp-client-orchestration/scripts/council-config.mjs --init \"$PWD\"");
  assert.match(renderTemplate(), /only when the project has no \.codex-council\//);
});

function catalog() {
  return { version: 1, generatedAt: "2026-09-22T00:00:00Z", agents: [{ agent: seat.agent,
    discovery: "refreshed", freshness: "freshly-discovered", eligible: true,
    models: [{ slug: seat.model, reasoningEfforts: [{ id: "high" }, { id: "" }],
      selectable: true, verificationStatus: "live-verified" }] }] };
}

test("catalog diagnostics compare exact tuples, including empty effort, without changing preferences", () => {
  const declaration = parse(config());
  declaration.roles.critic.seats[0]["reasoning-effort"] = "";
  const before = JSON.stringify(declaration);
  const result = checkCouncilCatalog(declaration, catalog());
  assert.equal(result.ok, true);
  assert.equal(result.seats.length, 6);
  assert.deepEqual(result.warnings, []);
  assert.equal(JSON.stringify(declaration), before);
  assert.match(result.authority, /runtime eligibility not checked/);
});

test("catalog diagnostics reject unknown tuples, unknown efforts, failed discovery and ambiguity", () => {
  for (const mutate of [
    (c) => { c.agents = []; },
    (c) => { c.agents[0].models[0].slug = "another-model"; },
    (c) => { c.agents[0].models[0].reasoningEfforts = [{ id: "HIGH" }]; },
    (c) => { c.agents[0].models[0].reasoningEfforts = null; },
    (c) => { c.agents[0].discovery = "failed"; },
    (c) => { c.agents[0].freshness = "cached-or-unverified"; },
    (c) => { c.agents.push(structuredClone(c.agents[0])); },
    (c) => { c.agents[0].models.push(structuredClone(c.agents[0].models[0])); },
    (c) => { c.agents[0].models[0].reasoningEfforts = [{ id: "high" }, { id: "high" }]; },
    (c) => { c.generatedAt = "not-a-date"; },
  ]) {
    const c = catalog(); mutate(c);
    const result = checkCouncilCatalog(parse(config()), c);
    assert.equal(result.ok, false, JSON.stringify(c));
    assert.ok(result.errors.length);
  }
});

test("known but unavailable or experimental catalog choices remain valid preferences with warnings", () => {
  const c = catalog(); c.agents[0].eligible = false;
  c.agents[0].models[0].selectable = false;
  c.agents[0].models[0].verificationStatus = "experimental";
  const result = checkCouncilCatalog(parse(config()), c);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => warning.includes("selection unavailable")));
  assert.ok(result.warnings.some((warning) => warning.includes("not individually verified")));
});

test("catalog CLI consumes effective overlay, refuses missing or symlink snapshots and preserves declaration check", (t) => {
  const root = project(t); initCouncilDirectory(root); write(root, "config.jsonc", config());
  const run = () => cli(root, "--check-catalog", root);
  assert.equal(run().status, 1);
  assert.equal(cli(root, "--check", root).status, 0);
  write(root, "model-catalog.json", catalog());
  assert.equal(run().status, 0);
  write(root, "local.jsonc", { version: 2, roles: { critic: block([{ ...seat, model: "unknown-model" }]) } });
  assert.equal(run().status, 1);
  assert.equal(cli(root, "--check", root).status, 0);
  fs.unlinkSync(path.join(root, ".codex-council", "model-catalog.json"));
  fs.symlinkSync(path.join(root, ".codex-council", "config.jsonc"), path.join(root, ".codex-council", "model-catalog.json"));
  const unsafe = run(); assert.equal(unsafe.status, 1); assert.match(unsafe.stderr, /symbolic links/);
});


test("catalog CLI prefers commented JSONC and never falls back from malformed or unsafe JSONC", (t) => {
  const root = project(t); initCouncilDirectory(root); write(root, "config.jsonc", config());
  const run = () => cli(root, "--check-catalog", root);
  const snapshot = '// refresh using council-catalog\n' + JSON.stringify(catalog());
  write(root, "model-catalog.json", "invalid legacy snapshot");
  write(root, "model-catalog.jsonc", snapshot);
  assert.equal(run().status, 0);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council", "model-catalog.jsonc"), "utf8"), snapshot);
  write(root, "model-catalog.json", catalog());
  write(root, "model-catalog.jsonc", "// invalid JSONC\n{");
  assert.equal(run().status, 1);
  const file = path.join(root, ".codex-council", "model-catalog.jsonc");
  fs.unlinkSync(file);
  for (const target of ["model-catalog.json", "missing.json"]) {
    fs.symlinkSync(target, file);
    const unsafe = run(); assert.equal(unsafe.status, 1); assert.match(unsafe.stderr, /symbolic links/);
    fs.unlinkSync(file);
  }
  assert.equal(run().status, 0);
});

test("version 1 is rejected with an explicit non-mutating migration and investigator stays unselected", (t) => {
  const root = project(t); initCouncilDirectory(root);
  const legacy = config(); legacy.version = 1; delete legacy.roles.investigator;
  const source = '// owner comment\n' + JSON.stringify(legacy);
  write(root, "config.jsonc", source);
  const result = loadCouncilDirectory(root);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /preserve existing role seats and custom brief bodies/);
  assert.equal(fs.readFileSync(path.join(root, ".codex-council/config/config.jsonc"), "utf8"), source);
  const template = parseCouncilConfig(renderTemplate());
  const { quorum, width, seats } = template.roles.investigator;
  assert.deepEqual({ quorum, width, seats }, { quorum: 1, width: 6, seats: [] });
});


test("organized councils load in the skill and host, and overlays keep precedence in either place", async (t) => {
  const root = fs.realpathSync(project(t));
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
  const council = initCouncilDirectory(root).directory;
  assert.equal(loadCouncilDirectory(root).ok, true);
  assert.equal(loadOrchestratorPolicy(root).path, path.join(council, "roles/orchestrator.md"));

  // A personal overlay left at the top level by the move still applies.
  const overlay = { version: 2, roles: { critic: block() } };
  fs.writeFileSync(path.join(council, "local.jsonc"), JSON.stringify(overlay));
  assert.equal(loadCouncilDirectory(root).roles.critic.seats[0].model, seat.model);
  const host = await loadProjectCouncilDefaults({ projectRoot: root });
  assert.equal(host.roles.critic.seats[0].model, seat.model);
  const guard = createCouncilPolicyGuard(root, host.turnPolicy.revision);
  guard.assertCurrent();

  write(root, "config/local.jsonc", overlay);
  const duplicated = loadCouncilDirectory(root);
  assert.equal(duplicated.ok, false);
  assert.deepEqual(duplicated.roles, {});
  await assert.rejects(loadProjectCouncilDefaults({ projectRoot: root }), /keep only one/);
  assert.throws(() => guard.assertCurrent(), /keep only one/);
});

test("organized councils refuse linked folders and refresh in place", (t) => {
  const root = project(t);
  const council = initCouncilDirectory(root).directory;
  for (const name of ["setup/ACP-INSTALL.md", "config/config.jsonc.example", "roles/references/parallel-dispatch.md"]) {
    fs.unlinkSync(path.join(council, name));
  }
  assert.equal(cli(root, "--init", "--refresh-docs", "--refresh-briefs").status, 0);
  for (const name of ["ACP-INSTALL.md", "config.jsonc.example", "references", "orchestrator.md", ".brief-baselines.json"]) {
    assert.equal(fs.existsSync(path.join(council, name)), false, name);
  }
  const read = (name) => fs.readFileSync(path.join(council, name), "utf8");
  assert.ok(read("setup/ACP-INSTALL.md").includes("](../config/config.jsonc.example)"));
  assert.ok(read("roles/orchestrator.md").includes(".codex-council/roles/<role>.md"));
  assert.ok(fs.existsSync(path.join(council, "roles/references/parallel-dispatch.md")));

  const elsewhere = path.join(root, "elsewhere");
  fs.renameSync(path.join(council, "config"), elsewhere);
  fs.symlinkSync(elsewhere, path.join(council, "config"));
  assert.equal(loadCouncilDirectory(root).ok, false);
});

test("organized councils refresh customized briefs and the model catalog", (t) => {
  const root = fs.realpathSync(project(t));
  const council = initCouncilDirectory(root).directory;
  // The recorded baseline predates the move; a project edit is not a conflict.
  const main = path.join(council, "roles/orchestrator.md");
  const edited = `${fs.readFileSync(main, "utf8")}\nProject rule.\n`;
  fs.writeFileSync(main, edited);
  assert.equal(cli(root, "--init", "--refresh-briefs").status, 0);
  assert.equal(fs.readFileSync(main, "utf8"), edited);

  // Every agent starts disabled, so no host or provider adapter is loaded.
  const catalog = fileURLToPath(new URL("./council-catalog.mjs", import.meta.url));
  const featureDir = fileURLToPath(new URL("../../linux-features/acp-task-ui", import.meta.url));
  const run = spawnSync(process.execPath, [catalog, "--feature-dir", featureDir, "--project-root", root],
    { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.ok(run.stdout.includes(path.join(council, "config/agents.json")));
  assert.ok(fs.readFileSync(path.join(council, ".gitignore"), "utf8").split("\n").includes("/config/local.jsonc"));
});

test("seats accept an optional portable access preference and reject anything else", () => {
  const withAccess = (access) => {
    const value = config();
    value.roles.workhorse = block([{ ...seat, access }]);
    return parse(value);
  };
  for (const mode of ["sandboxed", "trusted-full-host"]) {
    for (const target of ["read-only", "isolated-worktree", "current-branch"]) {
      const result = withAccess({ mode, target });
      assert.equal(result.ok, true, result.errors.join("; "));
      assert.deepEqual(result.roles.workhorse.seats[0].access, { mode, target });
    }
  }
  assert.equal(Object.hasOwn(parse(config()).roles.workhorse.seats[0], "access"), false);
  for (const access of [null, "sandboxed", { mode: "sandboxed" }, { target: "read-only" },
    { mode: "sandboxed", target: "folder" }, { mode: "sandboxed", target: "read-only", path: "/absolute" }]) {
    assert.match(withAccess(access).errors.join("; "), /workhorse\.seats\[0\]: access must contain only mode/);
  }
});

test("automatic write selection is an independent opt-in for every role", () => {
  for (const role of ROLE_NAMES) {
    const roles = structuredClone(parseCouncilRolePolicy(null).roles);
    roles[role]["auto-writes"] = true;
    const parsed = parseCouncilRolePolicy(JSON.stringify({ version: 1, roles }));
    assert.equal(parsed.ok, true);
    assert.deepEqual(ROLE_NAMES.filter(name => parsed.roles[name]["auto-writes"]), [role]);
    roles[role]["auto-writes"] = "true";
    assert.equal(parseCouncilRolePolicy(JSON.stringify({ version: 1, roles })).ok, false);
  }
});
