"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { digestTemplate } = require("../../scripts/lib/stamp-plugin-cache-version.js");
const repo = path.resolve(__dirname, "../..");
const pluginPath = "plugins/openai-bundled/plugins/acp-client";
const skillPath = "skills/acp-client-orchestration";
const roles = ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"];
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-council-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marketplace = path.join(root, "resources/plugins/openai-bundled/.agents/plugins/marketplace.json");
  fs.mkdirSync(path.dirname(marketplace), { recursive: true });
  fs.writeFileSync(marketplace, '{"plugins":[]}\n');
  return { root, marketplace };
}
function stage(root, source = repo) {
  return spawnSync(process.execPath, [path.join(__dirname, "stage-plugin.js")], {
    env: { ...process.env, INSTALL_DIR: root, SCRIPT_DIR: source }, encoding: "utf8",
  });
}
test("staged ACP plugin exposes the workspace progress command", (t) => {
  const { root } = fixture(t);
  assert.equal(stage(root).status, 0);
  const command = path.join(root, "resources", pluginPath, skillPath, "scripts/workspace-progress.mjs");
  const help = spawnSync(process.execPath, [command, "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ABSOLUTE_CHECKOUT ASSIGNMENT_BASE_COMMIT/);
});

test("staged ACP plugin initializes and checks a council without a repository checkout", (t) => {
  const { root, marketplace } = fixture(t);
  const result = stage(root);
  assert.equal(result.status, 0, result.stderr);
  const installed = path.join(root, "resources", pluginPath);
  const manifest = JSON.parse(fs.readFileSync(path.join(installed, ".codex-plugin/plugin.json")));
  assert.ok(manifest.version.endsWith(`.c${digestTemplate(path.join(repo, pluginPath))}`));
  assert.equal(JSON.parse(fs.readFileSync(marketplace)).plugins[0].name, "acp-client");
  const skill = path.join(installed, skillPath);
  for (const name of ["references/council-routing.md", "references/installed-diagnostics.md", "references/acp-troubleshooting.md"]) {
    assert.ok(fs.statSync(path.join(skill, name)).isFile());
  }
  for (const name of ["council-setup", "council-loop"]) {
    assert.ok(fs.statSync(path.join(skill, `references/${name}.md`)).isFile());
  }
  const project = path.join(root, "unrelated-project");
  fs.mkdirSync(project);
  const cli = (script, ...args) => spawnSync(process.execPath,
    [path.join(skill, `scripts/${script}.mjs`), ...args], { cwd: project, encoding: "utf8" });
  assert.equal(cli("council-config", "--init", project).status, 0);
  assert.equal(fs.existsSync(path.join(project, "AGENTS.md")), false);
  assert.equal(fs.existsSync(path.join(project, "repo.md")), false);
  assert.equal(fs.existsSync(path.join(project, ".codex", "skills")), false);
  const initializedCouncil = path.join(project, ".codex-council");
  const readCouncilFile = (file) => fs.readFileSync(path.join(initializedCouncil, file), "utf8");
  for (const role of ["orchestrator", ...roles]) assert.ok(readCouncilFile(`roles/${role}.md`).trim());
  const reuseRule = "Reuse an open compatible session for another assignment to the same role and tuple.";
  assert.ok(readCouncilFile("roles/orchestrator.md").replace(/\s+/g, " ").includes(reuseRule));
  const pairedWorkflow = readCouncilFile("roles/references/paired-role-workflow.md").replace(/\s+/g, " ");
  assert.ok(pairedWorkflow.includes("get explicit owner authorization before replacing it"));
  assert.ok(readCouncilFile("config/config.jsonc").trim());
  assert.ok(readCouncilFile("config/agents.json").trim());
  assert.ok(readCouncilFile("README.md").includes("](roles/references/paired-role-workflow.md)"));
  assert.ok(readCouncilFile("setup/ACP-INSTALL.md").includes("](../config/config.jsonc.example)"));
  assert.equal(fs.existsSync(path.join(initializedCouncil, "orchestrator.md")), false);
  const migrator = path.join(skill, "scripts", "council-migrate-layout.mjs");
  const migration = spawnSync(process.execPath, [migrator, "--project-root", project], { encoding: "utf8" });
  assert.equal(migration.status, 0);
  assert.match(migration.stdout, /Nothing to migrate/);
  const checkPortable = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) checkPortable(file);
      else if (entry.name.endsWith('.md')) {
        const text = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(text, /\]\([^)]*(?:repo\.md|AGENTS\.md|\.codex\/skills|codex-desktop-linux)/u,
          `${file} must not link to development-checkout instructions`);
        assert.doesNotMatch(text, /\/home\/ubuntu\/work\/codex-desktop-linux/u);
        for (const match of text.matchAll(/\]\(([^)]+)\)/gu)) {
          const target = match[1].split('#', 1)[0];
          if (!target || /^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith('/') || target.includes('$')) continue;
          assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${file} has an unresolved packaged link: ${target}`);
        }
      }
    }
  };
  checkPortable(skill);
  checkPortable(path.join(project, '.codex-council'));
  // Independent inventory of the product-facing behavior formerly repeated
  // in development instructions. Test the staged bytes, not the source files.
  const instructionContracts = [
    // These statements moved out of SKILL.md into the reference file that
    // owns them. The contract is that the staged skill states them, not that
    // SKILL.md repeats them.
    ['SKILL.md', ['ACP council is optional']],
    ["references/workhorse-reuse-and-handoffs.md", ["the complete original review report unchanged", "Before starting a workhorse, check for a healthy, eligible open session"]],
    ["references/council-routing.md", ["Without a selected council, ordinary work does not require ACP dispatch"]],
    ['references/role-assigned-workflow.md', ['read the current turn grant once when the host exposes the ACP grant tool',
      'explicitly selected council loses its tools or grant', 'request login only after an actual authentication failure',
      'The owner\'s explicit structured approval of the final Planner proposal',
      'An enabled ACP role needs selected models']],
    ['references/orchestrator-contract.md', ['`<project-root>/.codex-council/roles/orchestrator.md`',
      'keep the change sealed unless the owner expressly asks Main to inspect it',
      'Treat unknown authorship as someone else\'s work',
      'Avoid duplicating delegated investigation, implementation, testing or review.',
      'Parent review is never an independent vote', 'substantive repairs/conflicts to an ACP author\'s submission go to the admitted author']],
    ['references/role-session-compatibility.md', ['before every next-role session selection',
      'A session lineage belongs to exactly one family', 'Judge actual contributions, not labels']],
    ['references/authority-and-targets.md', ['parent dirty/untracked files are not automatically visible',
      'before provider dispatch', 'An omitted `target_mode` on a follow-up infers the child\'s immutable retained mode',
      'Any authoring assignment needs the current write grant and a supported route',
      'workspace-to-host mapping', 'cleanup owner', 'Git tracking, references and live use',
      'Shared and pre-existing resources retain their own protections',
      'an inventory alone grants no deletion authority']],
    ['references/council-loop.md', ['Each required reviewer covers the whole target',
      'Retain complete verdicts and dissent', 'Patch-id alone never transfers approval',
      'Main must assume that role and read its brief']],
    ['references/outage-recovery.md', ['standing authority to cancel confirmed errored, unusable ACP sessions',
      'verify ownership and failure', 'verify terminal state and cleanup',
      'partial output as evidence only']],
    ['references/session-continuity.md', ['inspect the exact child\'s `automaticResume` state',
      'with `resume_child_id`', 'Never automatically resume an owner\'s deliberate cancellation',
      'replay a message with unknown delivery',
      'For a workflow-defined prompt budget, key accepted-prompt counts by native task',
      'For workflow-defined exclusions, retain the exact tuple',
      'Main records timing separately: each observed attempt interval']],
    ['references/dispatch-and-acceptance.md', ['use the host\'s `resume_child_id` route to reopen the same child',
      'An omitted `target_mode` on a follow-up infers the child\'s immutable retained mode',
      'Use the host\'s supported steering or queueing for a busy child']],
    ['briefs/orchestrator.md', ['Main owns access to shared browsers',
      reuseRule,
      'refresh each clean retained checkout to the new revision and dispatch those follow-ups in parallel',
      'Playwright checks when an ACP member lacks the required tools',
      'returns screenshots, console errors and observed results to the accountable author',
      'Assess reviewer coverage, misses, false positives and calibration as well',
      'mark small samples provisional and missing measurements unknown']],
  ];
  for (const [relative, fragments] of instructionContracts) {
    const body = fs.readFileSync(path.join(skill, relative), 'utf8').replace(/\s+/g, ' ');
    for (const fragment of fragments) assert.ok(body.replace(/\s+/g, " ").includes(fragment.replace(/\s+/g, " ")), `${relative}: missing ${fragment}`);
  }
  const check = cli("council-config", "--check", project);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(cli("council-config", "--init", project).status, 0);
  assert.equal(cli("council-config", "--check-catalog", project).status, 1);
  fs.writeFileSync(path.join(project, ".codex-council", "model-catalog.jsonc"), "// Generated local reference\n" + JSON.stringify({
    version: 1, generatedAt: "2026-09-22T00:00:00Z", agents: [],
  }));
  assert.equal(cli("council-config", "--check-catalog", project).status, 0);
  const packet = path.join(project, "round.json");
  fs.writeFileSync(packet, JSON.stringify({ version: 3, outcome:"investigate",threadId:"test-thread",turnId:"test-turn",
    complexity:"low",risk:"low",complexityReason:"one source boundary",riskReason:"read only",rationale:"bounded staging fixture",architectureRequired:false,
    verification:{present:true},demand:{investigator:1},assignments:[{id:"inspect",role:"investigator",purpose:"source inspection",scope:["src"],acceptance:"evidence",dependsOn:[],reviews:[]}],
    grant:{threadId:"test-thread",turnId:"test-turn",agents:[]} }));
  const round = cli("council-round", "--check", project, packet);
  assert.equal(round.status, 0, round.stderr);
  const report = JSON.parse(round.stdout);
  assert.equal(report.readyToClose, false);
  assert.equal(cli("council-round", "--check", project, packet, "--require-ready").status, 1);
  assert.equal(report.version,3);
  assert.deepEqual(report.nextActions.map(a=>a.assignmentId),["inspect"]);
});
test("missing council assets fail staging before target or marketplace mutation", (t) => {
  const { root, marketplace } = fixture(t);
  const source = path.join(root, "source");
  fs.cpSync(path.join(repo, pluginPath), path.join(source, pluginPath), { recursive: true });
  const original = fs.readFileSync(marketplace, "utf8");
  for (const missing of ["scripts/council-config.mjs", "scripts/council-handoff.mjs", "scripts/council-demand.mjs", "scripts/council-continuity.mjs", "scripts/workspace-progress.mjs", "references/council-setup.md", "briefs/code-reviewer.md", "briefs/orchestrator.md",
    "briefs/README.md", "briefs/ACP-INSTALL.md", "briefs/local.jsonc.example",
    "briefs/references/paired-role-workflow.md", "briefs/principles.md",
    "briefs/references/authority-and-targets.md", "references/dispatch-and-acceptance.md"]) {
    const file = path.join(source, pluginPath, skillPath, missing);
    const bytes = fs.readFileSync(file);
    fs.unlinkSync(file);
    const result = stage(root, source);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ACP plugin template is incomplete/);
    assert.equal(fs.readFileSync(marketplace, "utf8"), original);
    assert.equal(fs.existsSync(path.join(root, "resources", pluginPath)), false);
    fs.writeFileSync(file, bytes);
  }
});

test("installed ACP command detects agents for a project with no source checkout", (t) => {
  const { root } = fixture(t);
  assert.equal(stage(root).status, 0);
  const feature = path.join(root, ".codex-linux/features/acp-task-ui");
  const core = path.join(feature, "acp");
  fs.mkdirSync(core, { recursive: true });
  const files = fs.readFileSync(path.join(__dirname, "acp-core-files.txt"), "utf8")
    .split(/\r?\n/).filter(Boolean);
  for (const name of ["codex-desktop-acp", "codex-desktop-acp.mjs", "council-agents.mjs",
    "council-catalog.mjs", "tool-layout.mjs", "core.mjs"]) assert.ok(files.includes(name), name);
  for (const name of files) {
    const destination = path.join(core, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(repo, "scripts/acp", name), destination);
  }
  fs.chmodSync(path.join(core, "codex-desktop-acp"), 0o755);
  const descriptor = JSON.parse(fs.readFileSync(path.join(__dirname, "feature.json"), "utf8"));
  for (const name of ["host-agent-config.mjs", "host-system-runtime.mjs", "host-runtime.mjs"]) {
    const resource = descriptor.resources.find(item => item.source === name);
    assert.equal(resource?.target, `.codex-linux/features/acp-task-ui/${name}`);
    fs.copyFileSync(path.join(__dirname, name), path.join(feature, name));
  }
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const bin = path.join(home, ".local/bin");
  const appNode = path.join(root, "resources/cua_node/bin/node");
  fs.mkdirSync(project);
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(appNode), { recursive: true });
  fs.writeFileSync(appNode, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "muse"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const skill = path.join(root, "resources", pluginPath, skillPath);
  const init = spawnSync(appNode, [path.join(skill, "scripts/council-config.mjs"), "--init", project], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  // The staged tools ran the first catalog; every agent was disabled.
  assert.doesNotMatch(init.stderr, /council catalog not refreshed/);
  assert.match(init.stdout, /Enabled \(will check\): none/);
  assert.ok(fs.existsSync(path.join(project, ".codex-council/model-catalog.jsonc")));
  // New councils keep settings in config/; a second copy at the top level is an error.
  const configPath = path.join(project, ".codex-council/config/agents.json");
  const flatPath = path.join(project, ".codex-council/agents.json");
  const detect = (target = project, ...extra) => spawnSync(path.join(core, "codex-desktop-acp"), ["council-agents", "--project-root", target, ...extra], {
    cwd: target, env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, CODEX_DESKTOP_ACP_NODE: "/missing-node" }, encoding: "utf8",
  });
  const first = detect();
  assert.equal(first.status, 0, first.stderr);
  // Initialization records every agent as disabled. Detection keeps recorded
  // choices, so an installed agent turns on only when it is named.
  const initial = JSON.parse(fs.readFileSync(configPath));
  assert.ok(Object.values(initial.agents).every(state => state === "disabled"));
  const absent = detect(project, "--enable", "vibe");
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /vibe is not installed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)), initial);
  const enabled = detect(project, "--enable", "muse");
  assert.equal(enabled.status, 0, enabled.stderr);
  const config = JSON.parse(fs.readFileSync(configPath));
  assert.deepEqual(config.agents, { ...initial.agents, muse: "enabled" });
  config.agents.pi = "paused";
  fs.writeFileSync(configPath, JSON.stringify(config));
  const result = detect();
  assert.equal(result.status, 0, result.stderr);
  const updated = JSON.parse(fs.readFileSync(configPath));
  assert.equal(updated.agents.muse, "enabled");
  assert.equal(updated.agents.pi, "paused");
  assert.equal(fs.existsSync(flatPath), false);
  // Earlier councils keep their settings at the top level. Detection fills only
  // the agents they do not list.
  const earlier = path.join(root, "earlier-project");
  const earlierPath = path.join(earlier, ".codex-council/agents.json");
  fs.mkdirSync(path.dirname(earlierPath), { recursive: true });
  fs.writeFileSync(earlierPath, JSON.stringify({ schemaVersion: 1, agents: { pi: "paused" } }));
  const kept = detect(earlier);
  assert.equal(kept.status, 0, kept.stderr);
  const earlierConfig = JSON.parse(fs.readFileSync(earlierPath));
  assert.equal(earlierConfig.agents.muse, "enabled");
  assert.equal(earlierConfig.agents.pi, "paused");
  assert.equal(fs.existsSync(path.join(earlier, ".codex-council/config")), false);
  // Two copies are ambiguous, so neither is changed.
  fs.writeFileSync(flatPath, "{}");
  assert.notEqual(detect().status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)), updated);
  assert.equal(fs.readFileSync(flatPath, "utf8"), "{}");
  fs.unlinkSync(flatPath);
  fs.unlinkSync(appNode);
  const missingNode = spawnSync(path.join(core, "codex-desktop-acp"), ["council-agents", "--project-root", project], {
    cwd: project, env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8",
  });
  assert.notEqual(missingNode.status, 0);
  assert.match(missingNode.stderr, /app Node 24 or newer is unavailable/);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)), updated);
  assert.equal(fs.existsSync(path.join(project, "repo.md")), false);
  assert.equal(fs.existsSync(path.join(project, "AGENTS.md")), false);
});
