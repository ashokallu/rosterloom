#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { parseCouncilConfig, renderTemplate, repositoryDocumentPath } from "./acp/council-config.mjs";
import { checkCouncilRound } from "./acp/council-round.mjs";
import { RUBRIC as planRubric, WEIGHTS as planWeights } from "./compare-plan-evaluations.mjs";

const repository = resolve(dirname(new URL(import.meta.url).pathname), "..");

// Keep this inventory independent from validate-agent-workflows.mjs. If a
// document and its validator registry entry disappear together, this test must
// still fail.
const requiredDocuments = {
  ".codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md": [
    "AGENTS.md", "repo.md",
  ],
  "docs/agents/acp-cross-harness-architecture.md": [
    ".codex/skills/codex-desktop-custom-build/references/feature-request-roadmap.md",
  ],
  "docs/agents/codex-review-output-contract.md": [
    "scripts/harness/agent-call-codex.sh",
    ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
  ],
  "docs/agents/independent-plan-evaluation.md": [
    ".codex/skills/reviewer/SKILL.md",
    ".claude/skills/reviewer/SKILL.md",
    ".agents/skills/reviewer/SKILL.md",
  ],
  "docs/agents/collaborative-lane-workflow-example.md": [
    ".codex/skills/work-orchestration/references/bootstrap-state-and-conflict.md",
  ],
  "docs/agents/workhorse-harness-capability-ledger.md": [
    ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
    ".codex/skills/cross-harness-workflow/references/muse-work-orchestration.md",
  ],
  "AGENTS.md": [
    "repo.md",
  ],
  "repo.md": [
    "AGENTS.md",
  ],
};

function read(relativePath) {
  return readFileSync(repositoryDocumentPath(repository, relativePath), "utf8");
}

test("evidence guidance preserves its mirrored reconciliation contract", () => {
  const file = "skills/work-orchestration/references/source-and-privacy.md";
  for (const root of [".codex", ".claude", ".agents"]) {
    const evidence = read(`${root}/${file}`).replace(/\s+/g, " ");
    assert.equal(read(`${root}/${file}`), read(`.codex/${file}`));
    for (const phrase of ["A later failure for the same claim and scope must be reconciled",
      "Do not discard either result", "different scopes contradict each other",
      "a timestamp or changed metadata alone does not prove which bytes changed",
      "an older green audit does not override that failure"])
      assert.ok(evidence.includes(phrase), `missing evidence contract: ${phrase}`);
  }
});

test("diagnostic workflow collects independent failures without weakening safety or admission", () => {
  for (const root of [".codex", ".claude", ".agents"]) {
    const recovery = read(`${root}/skills/work-orchestration/references/bounded-execution-recovery.md`);
    assert.match(recovery, /## Independent Diagnostic Cases/);
    assert.match(recovery, /one bounded\npass across all independently safe cases/);
    assert.match(recovery, /one-error-per-round workflow/);
    assert.match(recovery, /repeated small-budget approvals/);
    assert.match(recovery, /pending operations/);
    assert.match(recovery, /cleanup\/accounting/);
    assert.match(recovery, /failure still blocks\nadmission/);
    assert.match(recovery, /not-attempted\/blocked cases/);
    for (const skill of ["work-orchestration", "cross-harness-workflow"]) {
      assert.match(read(`${root}/skills/${skill}/SKILL.md`), /bounded-execution-recovery\.md#execution-recovery-and-tool-failures/);
    }
    const muse = read(`${root}/skills/cross-harness-workflow/references/muse-work-orchestration.md`);
    assert.match(muse, /bounded-execution-recovery\.md#execution-recovery-and-tool-failures/);
    assert.match(muse, /any required failure still blocks\nworkhorse admission/);
  }
});

test("standing ACP error cleanup avoids repeat approval while preserving recovery boundaries", () => {
  const authority = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  assert.match(authority, /standing authority to cancel an exact, task-owned ACP session/);
  assert.match(authority, /confirmed errored and unable to continue/);
  assert.match(authority, /Do not ask for per-session approval/);
  assert.match(authority, /native tasks and app restart are separate actions/);
  for (const root of [".codex", ".claude", ".agents"]) {
    const recovery = read(`${root}/skills/work-orchestration/references/bounded-execution-recovery.md`);
    assert.equal(recovery, read(".codex/skills/work-orchestration/references/bounded-execution-recovery.md"));
    assert.doesNotMatch(recovery, /acp-client-orchestration\/SKILL\.md/);
    assert.match(recovery, /native task creation/i);
  }
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  assert.match(read(`${base}/SKILL.md`), /outage-recovery\.md#owner-authorized-failed-session-cleanup/);
  const acp = read(`${base}/references/outage-recovery.md`).replace(/\s+/g, " ");
  for (const contract of ["standing authority", "without asking for per-session approval",
    "verify ownership and failure", "uncertain writer's reservation held", "partial output as evidence only",
    "named, eligible successor", "Main remains responsible", "Stop mutations and reconcile the exact attempt"])
    assert.ok(acp.includes(contract), contract);
});

test("Main council policy is explicit while common instructions and peer roles stay separate", () => {
  const common = read("AGENTS.md");
  assert.doesNotMatch(common, /ACP orchestration skill/);
  assert.doesNotMatch(common, /Before substantive investigation[^]*?read `acp_get_turn_grant`/);
  for (const heading of ["Standing ACP error recovery", "Council document authorship and resource inventory",
    "ACP write target selection before session creation", "Council review and ranking evidence"]) {
    assert.ok(!common.includes(`## ${heading}`), `Main policy duplicated in AGENTS: ${heading}`);
    assert.equal(read(".codex-council/orchestrator.md").split(`## ${heading}\n`).length, 2);
  }
  const policy = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  assert.match(policy, /No-grant ordinary work with no council action and non-orchestrator roles skip/);
  assert.match(policy, /Zero discretionary reviewers may suffice/);
  assert.match(policy, /preserve explicit full-scope requirements/);
  assert.match(policy, /Do not add a universal count/);
  assert.match(policy, /owner explicitly directs Main to run a live acceptance test[^]*?may inspect only the changed interface or fixture/);
  assert.match(policy, /does not replace the selected independent review before integration/);
  const template = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/orchestrator.md");
  assert.doesNotMatch(template, /^role:|The project owner gives the orchestrator standing authority/m);
  assert.match(template, /These are editable workflow defaults for this project/);
  assert.match(template, /Zero discretionary reviewers may suffice/);
  assert.match(template, /preserve explicit full-scope requirements/);
  assert.match(template, /template grants no standing cancellation or closure authority/);
  const skill = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md");
  assert.match(skill.replace(/\s+/g, " "), /For selected council roles, Main Codex checks the project's `\.codex-council\/(?:roles\/)?orchestrator\.md`/);
  assert.match(skill.replace(/\s+/g, " "), /No-project and unassigned work use the granted routes and the same plan approval policy without project council files/);
  assert.match(skill.replace(/\s+/g, " "), /Read the sections applicable to the current task/);
  assert.match(skill.replace(/\s+/g, " "), /Do not search Desktop's implementation to learn how to call its tools/);
  assert.match(skill.replace(/\s+/g, " "), /explicit owner instruction to fan out independent sessions takes precedence/);
  assert.match(skill, /orchestrator-contract\.md#project-main-policy/);
  const loader = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/orchestrator-contract.md");
  assert.match(loader.replace(/\s+/g, " "), /For role-assigned council coordination, Main Codex must check `<project-root>\/\.codex-council\/(?:roles\/)?orchestrator\.md`/);
  assert.match(loader.replace(/\s+/g, " "), /Unassigned direct ACP work does not require a project or council files/);
  assert.match(loader, /Other roles receive their brief and relevant constraints/);
});

test("code reviews accept branch and commit inputs with reproducible whole-submission scope", () => {
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  for (const file of [`${base}/briefs/code-reviewer.md`]) {
    const brief = read(file).replace(/\s+/g, " ");
    for (const contract of ["takes: [diff, branch, commit]", "exact commit IDs",
      "merge commit requires an explicit parent", "tracked and untracked file contents",
      "Both reviewers assess the same fixed target", "a moving branch needs a refreshed verdict"])
      assert.ok(brief.includes(contract), `${file}: ${contract}`);
  }
  assert.match(read(`${base}/references/council-loop.md`).replace(/\s+/g, " "), /not required frontmatter/);
});

test("review briefs preserve the reusable evidence and verdict contract", () => {
  const prompt = read("docs/agents/reusable-reviewer-prompt.md").replace(/\s+/g, " ");
  for (const fragment of [
    "Review target:", "Decision requested:", "Allowed actions:",
    "read credentials unless explicitly authorized", "Verify exact revisions, ancestry, changed-file inventory",
    "Identify uncommitted content separately from HEAD", "Search finds candidates; it does not by itself establish behavior",
    "uncertain work is not replayed", "deliberately cancelled work is not automatically revived",
    "A hold is a defect when it is silent", "cleanup or delivery cannot be proven",
    "disabled, paused, dormant, malformed, unavailable, and bounded-resource",
    "Record meaningful counter-evidence", "self-check is not independent review",
    "exact commands, filters, and pass, fail, and skip counts",
    "Separate independent runs from author-reported results", "unexplained intermittent failure",
    "built artifacts, installed behavior, live service behavior, and inference",
    "smallest resolving probe", "Distinguish introduced defects from pre-existing concerns",
    "Do not invent findings", "PASS WITH FOLLOW-UP", "missing proof is not a demonstrated defect",
    "Lead with the verdict, then findings, verification, and remaining gaps",
    "do not emit multiple council verdict tokens",
  ]) assert.ok(prompt.includes(fragment), `missing reusable review contract: ${fragment}`);
  const reviewer = read(".codex/skills/reviewer/SKILL.md");
  const handoff = read(".codex/skills/work-orchestration/references/review-routing-and-coordination.md");
  assert.match(reviewer, /docs\/agents\/reusable-reviewer-prompt\.md/);
  assert.match(handoff, /docs\/agents\/reusable-reviewer-prompt\.md/);
  assert.match(handoff.replace(/\s+/g, " "), /review target, decision requested, and allowed actions/);
});

test("review workflows classify live impact and preserve the owner's edge-risk decision", () => {
  const normalize = file => read(file).replace(/\s+/g, " ");
  const entry = normalize(".codex/skills/reviewer/SKILL.md");
  const closeout = normalize(".codex/skills/reviewer/references/findings-closeout.md");
  const shared = normalize("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/code-reviewer.md");
  for (const text of [entry, closeout, shared]) {
    assert.match(text, /live path/);
    assert.match(text, /security/);
    assert.match(text, /material.performance/);
    assert.match(text, /edge-only/);
    assert.match(text, /trigger.*consequence/);
  }
  for (const text of [entry, closeout])
    assert.match(text, /owner accepts edge-only risks as non-blocking/);
  assert.match(shared, /owner's explicit acceptance of an edge risk/);
  assert.doesNotMatch(shared, /owner accepts edge-only risks as non-blocking/);
  assert.match(closeout, /not edge-only merely because it is rare/);
  assert.match(closeout, /missing evidence into a pass/);
  assert.match(closeout, /irreversible loss when applicable/);
  assert.match(entry, /Do not downgrade severity/);
  assert.match(entry, /Report documented owner-accepted edge-only risks without requiring a fix/);
  assert.match(entry, /report each reachable case in the verdict/);
  assert.match(closeout, /report every reachable edge-only case in the delivered verdict/);
  for (const text of [shared]) {
    assert.match(text, /Report each reachable accepted edge risk in the verdict/);
    assert.match(text, /rare security or material-performance impact is not edge-only/);
    assert.match(text, /Acceptance does not prove a fix or supply missing evidence/);
    assert.match(text, /does not reduce the severity/);
  }
});

test("direct plan evaluation stays discoverable, evidence-bound and consistent with its scorer", () => {
  const entry = read(".codex/skills/reviewer/SKILL.md");
  const contract = read("docs/agents/independent-plan-evaluation.md");
  const normalized = contract.replace(/\s+/g, " ");
  for (const root of [".claude", ".agents"]) {
    assert.equal(read(`${root}/skills/reviewer/SKILL.md`), entry, `reviewer mirror drift: ${root}`);
  }
  assert.match(entry, /explicitly judge or compare architecture plans/);
  assert.match(entry, /for an explicit request to judge or compare plan artifacts/);
  assert.match(entry, /do not add judges without a reason/);
  assert.match(normalized, /three candidates and three judges, require nine candidate reviews and three comparative dossiers/);
  for (const fragment of [
    "A missing or incomplete judge is a partial round",
    "no access to another judge's work before their independent pass is complete",
    "Unknown independence is `Pending Verification`",
    "Do not alter plan bytes to hide attribution",
    "parent follows the repository's sealed-review rule",
    "A low-confidence hypothesis remains `Pending Verification`",
    "source, deterministic tests, package, installation, qualification, and live behavior as separate evidence layers",
    "do not turn the unknown into zero",
    "a high score can purchase",
    "a high average cannot override a defect",
    "Do not convert plan scores into persistent model ratings",
    "does not read the plans or reports",
  ]) assert.ok(normalized.includes(fragment), `missing plan evaluation contract: ${fragment}`);
  const expected = { coverage: 15, evidence: 15, security: 15, lifecycle: 10, implementation: 15,
    verification: 10, delivery: 5, simplicity: 5, decisions: 5, clarity: 5 };
  assert.equal(planRubric, "plan-evaluation-v1");
  assert.deepEqual(planWeights, expected);
  assert.equal(Object.values(planWeights).reduce((a, b) => a + b, 0), 100);
  for (const [id, weight] of Object.entries(expected)) {
    assert.match(contract, new RegExp(`\\| ${id} \\| [^|]+ \\| ${weight} \\|`));
  }
});

test("ACP harness upgrades retain the rapid-alpha upstream pin unless its scope changes", () => {
  const policy = read(".codex/skills/codex-desktop-custom-build/references/build-policy.md").replace(/\s+/g, " ");
  assert.match(policy, /Refreshing an ACP harness does not by itself request an upstream Desktop package refresh/);
  assert.match(policy, /If a newer signed package is observed during a local alpha, report the distinction/);
  assert.match(policy, /retain the alpha pin unless the owner requests an upstream refresh or the work enters strict final/);
  assert.match(policy, /Never call the pinned package the current stable release without fresh proof/);
});

test("council document authorship requires selected write access and resource custody", () => {
  const authority = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  for (const contract of ["Every role has the same permission options", "current grant, provider capabilities, workspace and owned paths",
    "Read-only sessions can return findings in chat", "Any role with an authorized writable target may implement scoped repository changes",
    "Require separate authorization for Git effects", "Authors cannot independently approve their own changes",
    "created files and directories", "workspace-to-host path mapping", "cleanup owner",
    "neither deletion authority nor proof"]) assert.ok(authority.includes(contract), contract);
  for (const role of ["planner", "architect"]) {
    const prompt = read(`plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/${role}.md`).replace(/\s+/g, " ");
    assert.match(prompt, /document authorship contract.*#council-document-authorship-and-resource-inventory/);
    assert.match(prompt, /read-only assignment/);
    assert.match(prompt, /use a supported writable target.*granted paths/);
    assert.match(prompt, /created resources and cleanup ownership/i);
    assert.match(prompt, /Report missing access before making changes/);
  }
  const critic = read('plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/critic.md').replace(/\s+/g, ' ');
  assert.match(critic, /Critic has the same access options as every other role/);
  assert.match(critic, /current write grant and owned paths/);
  assert.match(critic, /cannot count as independent approval of those changes/);
  assert.match(critic, /Commit only with explicit authorization/);
  for (const root of [".codex", ".claude", ".agents"]) {
    const handoff = read(`${root}/skills/work-orchestration/references/handoffs.md`);
    assert.equal(handoff, read(".codex/skills/work-orchestration/references/handoffs.md"));
    assert.doesNotMatch(handoff, /acp-client-orchestration\/SKILL\.md/);
    assert.match(handoff, /resource inventory neither authorizes deletion nor proves staleness/);
  }
  const acp = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/authority-and-targets.md");
  assert.match(acp, /permitted role\/target combination/);
  assert.match(acp, /Instructions do not change the role schema or grant writes/);
});

test("ACP writers bind isolated or current-branch targets and inputs before creation", () => {
  const authority = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  for (const contract of ["Choose the intended run target before creating any write-enabled ACP session",
    "Isolated worktree", "Current branch", "parent dirty/untracked files are not automatically present",
    "before provider dispatch", "prepared-target contract", "A UI option alone",
    "omitted `target_mode` on a follow-up", "an explicitly supplied mode must match",
    "Keep the session's target immutable", "input-packaging error belongs to the orchestrator"])
    assert.ok(authority.includes(contract), contract);
  for (const contract of ["Determine required inputs from the actual consumer",
    "If the committed revision already contains it, verify that copy; do not stage a second one",
    "A complete supported prompt or artifact handoff can carry task evidence",
    "The host loads the selected project council configuration itself",
    "do not require another copy inside the child's checkout merely because that host input is ignored",
    "A genuinely child-consumed configuration or uncommitted document still needs a supported, verified route",
    "An isolated target does not confine a trusted full-host writer",
    "surface the limitation before starting the writer",
    "Do not apply this checkout requirement to work whose complete deliverable is a supported prompt or artifact",
    "task-specific Cargo target under the repository's existing `target/` outside the child checkout",
    "do not skip inventory or discard a cache",
    "not as a model, login or ordinary ACP session failure"])
    assert.ok(authority.includes(contract), contract);
  for (const role of ["planner", "architect", "workhorse"])
    assert.match(read(`plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/${role}.md`), /orchestrator\.md#acp-write-target-selection-before-session-creation/);
  for (const root of [".codex", ".claude", ".agents"])
    assert.doesNotMatch(read(`${root}/skills/work-orchestration/references/handoffs.md`), /acp-client-orchestration\/SKILL\.md/);
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  assert.match(read(`${base}/SKILL.md`), /authority-and-targets\.md#write-target-preflight-before-session-creation/);
  for (const contract of ["Current branch means direct edits", "An atomic clone-and-prompt API without staging support",
    "Targets are immutable", "not a paid missing-file probe", "Determine required inputs from their actual consumer",
    "A configuration the host loads itself", "verify an existing committed copy",
    "genuinely required unstaged files", "not as a model, login or ordinary ACP session failure",
    "An isolated target does not confine a trusted full-host writer",
    "surface the limitation before dispatch",
    "does not apply when the complete deliverable is a supported prompt or artifact",
    "task-specific Cargo target under the repository's existing `target/` outside its child checkout",
    "never skip inventory or discard a cache"])
    assert.ok(read(`${base}/references/authority-and-targets.md`).replace(/\s+/g, " ").includes(contract), contract);
});

test("council reviews preserve full-scope requirements", () => {
  const authority = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  for (const contract of ["explicitly required full-scope reviewer", "review the entire assigned submission",
    "never split the files", "same revision and artifact/diff hashes", "Do not add a universal count"])
    assert.ok(authority.includes(contract), contract);
  assert.match(read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/critic.md"), /required full-scope obligations/);
  for (const role of ["code-reviewer", "workhorse"])
    assert.match(read(`plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/${role}.md`), /orchestrator\.md#council-review-and-ranking-evidence/);
  const loop = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-loop.md");
  assert.match(loop, /two independent reviewers who each/);
  assert.match(loop, /authority-and-targets\.md#document-authorship-and-resource-handoffs/);
});

test("failure-first validation retains passes and requires two final acceptance rounds", () => {
  const mirrored = [
    "work-orchestration/SKILL.md",
    "work-orchestration/references/validation-and-completion.md",
    "work-orchestration/references/bounded-execution-recovery.md",
    "cross-harness-workflow/SKILL.md",
    "cross-harness-workflow/references/muse-work-orchestration.md",
    "code-authoring/references/debugging-tests-and-resilience.md",
    "code-authoring/references/validation-review-handoff.md",
  ];
  for (const root of [".codex", ".claude", ".agents"]) {
    for (const relative of mirrored) {
      assert.equal(read(`${root}/skills/${relative}`), read(`.codex/skills/${relative}`),
        `failure-first contract mirror drift: ${root}/${relative}`);
    }
    const validation = read(`${root}/skills/work-orchestration/references/validation-and-completion.md`)
      .replace(/\s+/g, " ");
    for (const contract of [
      "Focus on failures first", "case ledger", "input/dependency identity",
      "failed, blocked and invalidated cases", "passed once is retained and is not rerun",
      "new commit hash alone does not invalidate unrelated passes",
      "Explain each invalidation before rerunning", "Rerun the failed and invalidated cases only",
      "helper supports only a full matrix", "Never invent a filter",
      "freeze the target", "two consecutive full rounds", "Both rounds must independently finish",
      "skipped, zero-test, blocked or partial coverage does not count",
      "Only then mark the scope passed", "return to failure-first repair",
      "restart the two final rounds after repairs", "Never refund failed attempts",
      "Authority, confinement, cleanup, accounting and ambiguous-delivery holds",
      "Required live, installed and signed evidence remains distinct",
    ]) assert.ok(validation.includes(contract), `missing validation contract: ${contract}`);
    for (const relative of mirrored.filter(p => !p.endsWith("validation-and-completion.md"))) {
      assert.match(read(`${root}/skills/${relative}`), /validation-and-completion\.md#validation/,
        `failure-first owner is not routed: ${relative}`);
    }
  }
});

test("app UI authoring routes to a mirrored executable preview and layout approval lane", () => {
  const lane = "work-orchestration/references/ui-playwright-preview.md";
  const files = ["code-authoring/SKILL.md", "work-orchestration/SKILL.md",
    "work-orchestration/references/design-authoring.md", lane];
  for (const root of [".codex", ".claude", ".agents"]) {
    for (const file of files)
      assert.equal(read(`${root}/skills/${file}`), read(`.codex/skills/${file}`), `UI lane mirror drift: ${root}/${file}`);
    assert.match(read(`${root}/skills/code-authoring/SKILL.md`), /ui-playwright-preview\.md/);
    assert.match(read(`${root}/skills/work-orchestration/references/design-authoring.md`), /ui-playwright-preview\.md/);
  }
  const text = read(`.codex/skills/${lane}`).replace(/\s+/g, " ");
  for (const contract of ["actual owning renderer/CSS", "synthetic", "window.setPreviewState(name)",
    "scripts/ui-preview.mjs", "fresh profile", "HTTP/WebSocket", "original resolution",
    "request_user_decision", "approval", "exact trimmed UTF-8", "Feedback means revise",
    "Existing user approval", "Missing", "provider-call authority", "installed", "authorship"])
    assert.ok(text.toLowerCase().includes(contract.toLowerCase()), `missing preview obligation: ${contract}`);
  assert.match(read("scripts/ui-preview.mjs"), /chromiumSandbox: true/);
  assert.match(read("scripts/ui-preview.mjs"), /Source changed during UI preview/);
});

test("the ACP guide links each detailed session and Council topic to its heading", () => {
  const guide = read("linux-features/acp-task-ui/README.md");
  const reference = read("linux-features/acp-task-ui/session-and-council-reference.md");
  assert.ok(reference.includes("](README.md)"));
  for (const heading of ["Working with sessions", "Production Council Mode", "Production Council Capture",
    "Production Council Rollout (optional offline tooling)", "Automatic compaction eligibility"]) {
    const anchor = heading.toLowerCase().replace(/[()]/g, "").replaceAll(" ", "-");
    assert.ok(guide.includes(`](session-and-council-reference.md#${anchor})`), heading);
    assert.ok(reference.split("\n").includes(`## ${heading}`), heading);
  }
});

test("ACP feature README is bounded current guidance with working operating links", () => {
  const relative = "linux-features/acp-task-ui/README.md";
  const text = read(relative);
  assert.ok(Buffer.byteLength(text) <= 16 * 1024, "feature README must remain a bounded operating guide");
  for (const heading of ["Selection And Grants", "Council And Ownership", "Visible UI Contract",
    "Host Bridge And Evidence", "Project Context And Confinement", "Diagnostics And Tools",
    "Lifecycle And Recovery", "Validation", "Source Map"]) {
    assert.ok(text.includes(`# ${heading}`), `missing current operating contract: ${heading}`);
  }
  assert.match(text, /renderer has no credentials or shell execution/);
  assert.match(text, /read-only selection does not\nbecome writable/);
  assert.match(text, /source test does not establish package, installed or live-provider/);
  assert.match(text, /No provider calls are implicit in a test command/);
  assert.match(text, /validation-and-completion\.md#validation/);
  assert.doesNotMatch(text, /##[^\n]*(?:Historical|retired|September|20\d\d-\d\d-\d\d)/);
  assert.doesNotMatch(text, /\]\([^)]*(?:legacy|\d{4}-\d{2}-\d{2})[^)]*\)/,
    "active guide must not route readers to campaign history");
  const directory = dirname(resolve(repository, relative));
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const [target] = match[1].split("#");
    assert.ok(existsSync(resolve(directory, target)), `broken ACP operating link: ${match[1]}`);
  }
});

test("packaged council instructions and documented offline packet use the current contract", () => {
  const root = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  const skill = read(`${root}/SKILL.md`);
  const reference = read(`${root}/references/council-loop.md`);
  const packet = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(reference)[1]);
  const plan = checkCouncilRound(parseCouncilConfig(renderTemplate()), packet);
  assert.equal(plan.ok, true, plan.errors.join("; "));
  assert.equal(plan.version, 3);
  assert.equal(plan.readyToClose, false);
  assert.equal(plan.council.state,"empty");
  assert.equal(plan.dispatchBlocked,false);
  assert.deepEqual(plan.nextActions.map(a=>a.assignmentId),["diagnose"]);
  const setup = read(`${root}/references/council-setup.md`);
  assert.match(setup, /Leave seats empty until those choices are supplied/);
  assert.match(setup, /council-catalog --project-root/);
  assert.match(skill, /references\/round-execution\.md#dispatch-observe-and-join/);
  assert.match(read(`${root}/references/round-execution.md`), /When separately authorized, commit/);
  assert.doesNotMatch(skill, /Keep only `local\.jsonc`/);
  const receipt = /(?:^|\n)Classification receipt:\n((?:\n?- [^\n]+\n?)+)/;
  const repositoryReceipt = receipt.exec(read(".codex/skills/work-orchestration/SKILL.md"));
  const packagedReceipt = receipt.exec(reference);
  assert.ok(repositoryReceipt && packagedReceipt, "both runtime surfaces require a phase receipt");
  const labels = value => [...value.matchAll(/^- ([^:]+):/gm)].map(match => match[1]);
  const requiredLabels = ["Phase", "Work type/outcome", "Owner", "Allowed effects", "Excluded",
    "Risk", "Exit proof", "Next owner"];
  assert.deepEqual(labels(repositoryReceipt[1]), requiredLabels, "repository receipt retains all fields");
  assert.deepEqual(labels(packagedReceipt[1]), requiredLabels, "packaged receipt retains all fields");
  assert.match(skill, /council-loop\.md#phase-classification-receipts/);
  assert.match(skill, /references\/council-loop\.md/);
  assert.match(reference, /\$council_skill_dir\/scripts\/council-round\.mjs" --check/);
  assert.match(skill, /## Required Council Checkpoints/);
  assert.match(read(`${root}/references/round-execution.md`), /before dependent work/);
  assert.match(skill, /--require-ready/);
  assert.match(reference, /### Required Checkpoints/);
  assert.match(setup, /--check-catalog/);
  assert.match(reference, /no host tool is intercepted/);
  for (const relative of ["scripts/council-config.mjs", "scripts/council-round.mjs", "scripts/council-handoff.mjs"]) {
    assert.ok(existsSync(resolve(repository, root, relative)), `packaged command is absent: ${relative}`);
  }
  assert.match(reference, /A read-only native grant cannot authorize ACP writes/);
  assert.match(reference, /completion\.grant/);
  assert.match(reference, /owner-selected writable target and a runtime that supports that access mode/);
  assert.match(reference.replace(/\s+/g, " "), /project files only if the selected project is actually available/);
  assert.match(read(`${root}/references/round-execution.md`).replace(/\s+/g, " "),
    /its `\.git` directory does not establish a project mount/);
});

test("ACP stays optional in Desktop, CLI stays ordinary, and populated unavailable council holds", () => {
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  const activationSurfaces = [`${base}/SKILL.md`,
    `${base}/references/orchestrator-contract.md`];
  for (const path of activationSurfaces) {
    const text = read(path).replace(/\s+/g, " ");
    assert.match(text, /ACP council is optional and specific to (?:the )?Codex Desktop/, path);
    assert.match(text, /Codex CLI.*ordinary workflows/, path);
    assert.match(text, /zero-seat|zero seats|no seats in any role/, path);
    assert.doesNotMatch(text, /Main Codex fills every missing role/, path);
  }
  const consumingSurfaces = [
    ".codex/skills/code-authoring/SKILL.md", ".codex/skills/reviewer/SKILL.md",
    ".codex/skills/cross-harness-workflow/SKILL.md", ".codex-council/README.md",
    ...["diagnosis-and-discovery", "execution-routing", "objective-and-plan",
      "repository-editing", "review-routing-and-coordination", "routing-policy",
      "scope-delegation-slicing", "validation-and-completion", "waiting-and-recovery"]
      .map(name => `.codex/skills/work-orchestration/references/${name}.md`),
    ...["council-loop", "council-setup", "orchestrator-contract", "outage-recovery",
      "role-routing", "role-session-compatibility", "session-continuity"]
      .map(name => `${base}/references/${name}.md`),
  ];
  for (const path of [...activationSurfaces, ...consumingSurfaces]) {
    const text = read(path).replace(/\s+/g, " ");
    assert.doesNotMatch(text, /activates orchestration automatically|only for an? (?:\*\*)?empty council|nonempty council (?:cannot fall back|blocks execution)/i, path);
  }
  const repositoryPolicy = read("AGENTS.md").replace(/\s+/g, " ");
  assert.match(repositoryPolicy, /when ACP grant tools are available, load the packaged .*acp-client:acp-client-orchestration/i);
  assert.match(repositoryPolicy, /packaged skill's exact `ACP round plan:` template/);
  assert.doesNotMatch(repositoryPolicy, /Ordinary repository work does not require ACP or an ACP tool/);
  const skill = read(`${base}/SKILL.md`).replace(/\s+/g, " ");
  const routed = (name) => {
    const file = `references/${name}.md`;
    assert.ok(skill.includes(file), file);
    return read(`${base}/${file}`).replace(/\s+/g, " ");
  };
  const before = routed("before-delegation");
  assert.match(before, /On each new user prompt, read `acp_get_turn_grant` and `acp_get_grant_changes` when available before assigning work, inspecting source, reproducing a bug, rendering a preview or editing/);
  assert.match(before, /Refresh on selection changes, restart or a refusal that calls for it/);
  assert.match(skill, /role-assigned workflow.*role routing, plan approval and selected project instructions/);
  const routing = routed("request-routing");
  assert.match(routing, /product implementation requires an eligible Workhorse/);
  assert.match(routing, /host-confirmed startup and assignment delivery/);
  assert.match(routing, /Main monitors, verifies and integrates the Workhorse handoff and routes any required review/);
  assert.match(routing, /Pending approval does not assign the Workhorse's work to Main/);
  const dispatch = routed("dispatch-and-acceptance");
  assert.match(dispatch, /Keep Main's model and session routing in the task record/);
  assert.match(dispatch, /Mention another assignment only when its file boundary, dependency, or handoff affects the recipient's work/);
  assert.match(skill, /send the actual images to each ACP session that needs them/);
  assert.match(dispatch, /Include each relevant owner-supplied image with the first assignment/);
  assert.match(dispatch, /Confirm the assignment was delivered and the session opened the relevant images/);
  assert.match(skill, /`Decline` explicitly assigns the scoped work to Main without dispatching ACP/);
  assert.match(skill, /`Give feedback` is \*\*Revise\*\*, where the owner supplies the requested changes/);
  const contract = read(`${base}/references/orchestrator-contract.md`).replace(/\s+/g, " ");
  assert.match(contract, /When the current grant explicitly assigns a role to Main in `mainExecutionRoles`, Main must assume that role and mandatorily read the matching brief in `\.codex-council\/roles\/`, or at the top level in a flat council/);
  assert.match(contract, /without needing to fit into a council role persona or read role briefs \(optional\), and uses the enabled ACP role agents/);
  assert.match(contract, /populated unavailable|populated council/);
  assert.match(contract, /Parent review is never an independent vote/);
  assert.match(contract, /uncertain writer|unreconciled writer/);
});

test("agent document inventory and consumers are independently complete", () => {
  const validator = read("scripts/validate-agent-workflows.mjs");
  assert.doesNotMatch(validator, /^\s*"CLAUDE\.md",$/m,
    "validator must not require the intentionally retired Claude-specific root instructions");
  for (const [document, consumers] of Object.entries(requiredDocuments)) {
    assert.ok(existsSync(resolve(repository, document)), `missing required document: ${document}`);
    assert.ok(validator.includes(JSON.stringify(document)), `validator omitted document: ${document}`);
    for (const consumer of consumers) {
      assert.ok(existsSync(resolve(repository, consumer)), `missing consumer: ${consumer}`);
      assert.ok(read(consumer).includes(document), `consumer omitted ${document}: ${consumer}`);
      assert.ok(validator.includes(JSON.stringify(consumer)), `validator omitted consumer: ${consumer}`);
    }
  }
});

test("custom-build runtimes share the no-build failure-triage gate", () => {
  const relativeReference =
    "skills/codex-desktop-custom-build/references/live-test-prerequisites.md";
  const codexReference = read(`.codex/${relativeReference}`);
  assert.equal(read(`.claude/${relativeReference}`), codexReference);
  assert.equal(read(`.agents/${relativeReference}`), codexReference);

  const prose = codexReference.replace(/\s+/g, " ");
  assert.match(codexReference, /^## No-Build Failure Triage$/m);
  assert.match(prose, /Never use a package build to discover an API signature/);
  assert.match(prose, /caller-contract-error/);
  assert.match(prose, /expected-stale-transport/);
  assert.match(prose, /correct-fail-closed/);
  assert.match(prose, /surface-contract-mismatch/);
  assert.match(prose, /product-defect/);
  assert.match(prose, /maps the complete path from task call through client, host bridge, backend, and UI/);
  assert.match(prose, /adds a focused regression test plus the nearest useful integration test/);
  assert.match(prose, /coalesces related fixes into one candidate/);
  assert.match(prose, /A build is acceptance evidence for a ready source change, not an interactive debugging loop/);
});

test("agent document contracts reject representative wrong-green fixtures", () => {
  const result = spawnSync(
    process.execPath,
    [resolve(repository, "scripts/validate-agent-workflows.mjs"), "--self-test-agent-doc-contracts"],
    { cwd: repository, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /agent document contract self-test passed: 1 complete and 5 wrong-green fixtures/,
  );
});

test("headed test fixtures isolate clipboard and profile data", () => {
  const rules = read("AGENTS.md").replace(/\s+/g, " ");
  const policy = "plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/headed-ui.md";
  assert.ok(read("AGENTS.md").includes(policy + "#test-isolation-and-clipboard-privacy"));
  const privacy = read(policy).replace(/\s+/g, " ");
  assert.match(privacy, /## Test Isolation And Clipboard Privacy/);
  for (const rule of ["disposable isolated session/profile", "test-owned sentinel",
    "never probe, dump, quote, or inspect the user's live desktop clipboard",
    "leave a concurrent user clipboard change intact", "Preserve takeover state",
    "stop that test instead of falling back to shared desktop state"]) assert.ok(privacy.includes(rule), rule);
});

test("ACP status output filters session metadata", () => {
  const rules = read("AGENTS.md").replace(/\s+/g, " ");
  assert.match(rules, /Filter tool status and search results to the fields needed before displaying them/);
  assert.match(rules, /raw ACP reports, session metadata, and worktree paths can contain session identifiers/);
  assert.match(rules, /current-turn ACP grant; do not print its full report/);
  assert.match(rules, /Exclude unrelated worktree paths from searches/);
});

test("socket instructions cover production paths and runnable validation", () => {
  const rules = read("AGENTS.md").replace(/\s+/g, " ");
  assert.match(rules, /For Unix-domain sockets, validate the full production pathname in UTF-8 bytes before binding/);
  assert.match(rules, /realistic home and XDG paths, the platform boundary, and any short-path fallback in an automatically run test/);
  assert.match(rules, /surface an actionable diagnostic when no safe path fits/);
});


test("delegation entrypoints preserve native child-task identity and bound review teams", () => {
  const surfaces = [
    "plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md",
    "plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/native-tasks.md",
    "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md",
    ...[".codex/skills", ".claude/skills", ".agents/skills"].flatMap((root) => [
      `${root}/work-orchestration/SKILL.md`,
      `${root}/work-orchestration/references/scope-delegation-slicing.md`,
      `${root}/work-orchestration/references/execution-surface-selection.md`,
      `${root}/cross-harness-workflow/SKILL.md`,
    ]),
  ];
  for (const file of surfaces) {
    const prose = read(file).replace(/\s+/g, " ");
    assert.match(prose, /substantial review/i, file);
    assert.match(prose, /(?:active runtime permits|when permitted)/i, file);
    assert.match(prose, /(?:token cost|weigh token cost)/i, file);
    assert.match(prose, /(?:child tasks?|child threads?)/i, file);
    assert.match(prose, /native/i, file);
    assert.doesNotMatch(prose, /use native subagents for internal delegation when that is the available and appropriate mechanism/, file);
  }
  const router = read(surfaces[0]).replace(/\s+/g, " ");
  // Pin the contrasting requests and the negative cases at the first router,
  // before a later reference or an available spawn tool can change the object.
  assert.match(router, /"Create two child tasks" means `create_thread`/);
  assert.match(router, /"Use two subagents"/);
  assert.match(router, /A quotation, prohibition, or discussion of subagents is not a request to use them/);
  assert.match(router, /never substitute internal subagents or ACP sessions/);
  assert.match(router, /"create a child task to inspect a harness adapter" is a native task request/);
  assert.match(router, /Do not infer subagent permission from "delegate", "parallelize"/);
  const metadata = read("plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/agents/openai.yaml");
  assert.doesNotMatch(metadata, /ACP child tasks/);
});


test("chat orientation preserves helper opt-in, native identity and concurrent owners", () => {
  const entry = read(".codex/skills/work-orchestration/SKILL.md");
  const policy = read(".codex/skills/work-orchestration/references/routing-policy.md").replace(/\s+/g, " ");
  const native = read("plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/native-tasks.md").replace(/\s+/g, " ");
  assert.match(entry, /routing-policy\.md#chat-reader-and-concurrent-edits/);
  for (const contract of [policy, native]) {
    assert.match(contract, /explicit user opt-in/);
    assert.match(contract, /`gpt-6-luna` or `gpt-6\.1-sol`.*low reasoning/);
    assert.match(contract, /without forking the main history/);
    assert.match(contract, /Reuse (?:the same|that) compatible helper/);
    assert.match(contract, /chat\/turn IDs, cursor, history limits/);
    assert.match(contract, /both your edits and concurrent owners' edits/);
    assert.match(contract, /direct human authorization/);
  }
  assert.match(policy, /Read-only gists cannot replace mandatory full evidence/);
  assert.match(native, /owner still consumes mandatory results and complete verified artifact\/history pages/);
});

test("native creation uncertainty stops writes and cannot be retried through another route", () => {
  const base = "plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination";
  const router = read(`${base}/SKILL.md`).replace(/\s+/g, " ");
  const native = read(`${base}/references/native-tasks.md`).replace(/\s+/g, " ");
  const legacy = read(`${base}/references/legacy-tasks.md`).replace(/\s+/g, " ");
  assert.match(router, /Create native tasks one at a time/);
  assert.match(router, /Never issue `create_thread` or `fork_thread` concurrently/);
  assert.match(router, /A failed response is not proof of a failed operation/);
  assert.match(router, /including creation of the remaining requested children/);
  assert.match(native, /An unresolved attempt reserves its slot/);
  assert.match(native, /Never overlap creation calls through `Promise.all`/);
  assert.match(native, /read back the canonical child's identity and required environment before issuing the next create/);
  assert.match(native, /does not require the first child's work to finish/);
  // A response exception can follow a successful side effect. Unknown and
  // authoritative no-effect rejection must retain different recovery rules.
  assert.match(native, /Explicit authoritative rejection before effects, confirming no task was created/);
  assert.match(native, /`Pl is not a function` may occur after creation/);
  assert.match(native, /Do not retry, fork, replace, rename, send a prompt, cancel, archive/);
  assert.match(native, /A fork creates another task/);
  assert.match(native, /otherwise read the calling parent's public durable relationships without inventing a handle/);
  assert.match(native, /absent listing cannot establish which attempt created a task or prove that no task exists/);
  assert.match(native, /If resolution fails or returns `relationship_unresolved`, report the unknown outcome and stop/);
  assert.match(native, /Do not poll unchanged state/);
  assert.match(native, /An explicit owner stop-on-ambiguity instruction remains binding after reconciliation/);
  assert.match(native, /which requested children were never attempted/);
  assert.match(legacy, /A native creation error does not unlock legacy fallback/);
  for (const runtime of [".codex/skills", ".claude/skills", ".agents/skills"]) {
    const recovery = read(`${runtime}/work-orchestration/references/bounded-execution-recovery.md`).replace(/\s+/g, " ");
    const surface = read(`${runtime}/work-orchestration/references/execution-surface-selection.md`).replace(/\s+/g, " ");
    const acceptance = read(`${runtime}/codex-desktop-custom-build/references/acceptance-coordination.md`).replace(/\s+/g, " ");
    assert.match(recovery, /A failed response is not proof of a failed operation/);
    assert.match(recovery, /general allowance above for authorized cancellation or idempotent recovery does not permit these mutations/);
    assert.match(recovery, /An explicit owner stop-on-ambiguity instruction remains binding/);
    assert.match(surface, /Do not choose another route while the earlier effect may already have occurred/);
    assert.match(acceptance, /Create coordinators and feature probes sequentially/);
    assert.match(acceptance, /Never retry, fork, replace, rename, cancel, or archive/);
    assert.match(acceptance, /explicit owner stop remains binding/);
  }
});

// The reuse document once carried two statuses at once: an introduction that
// still described the mount-time hold as open, and a later section describing
// the guard that closed it. A commit replaced the hold section and left the
// introduction behind. Tie the document to the code so the pair cannot drift
// again without failing here.
test("the worktree-reuse status matches the mount guard the source ships", () => {
  const transport = read("scripts/acp/stdio-transport.mjs");
  const service = read("linux-features/acp-task-ui/host-child-task-service.mjs");
  const document = read("docs/acp-session-terminal-resume.md");

  // Anchor on call sites, not the bare name: the transport also defines the
  // guard, so each anchor must occur exactly once for the order check to mean
  // anything.
  const guardCall = /^[ \t]*assertReusedMountBeforeSpawn\(/gm;
  const spawnCall = /^[ \t]*this\.#child = spawn\(spawnOptions\.command/gm;
  assert.equal(transport.match(guardCall)?.length, 1, "the transport must call the reused-mount guard exactly once");
  assert.equal(transport.match(spawnCall)?.length, 1, "the transport must spawn the child exactly once");
  const guardAt = transport.search(guardCall);
  const spawnAt = transport.search(spawnCall);
  assert.ok(guardAt >= 0, "the shared transport must carry the reused-mount guard");
  assert.ok(spawnAt >= 0, "the shared transport must spawn the child");
  assert.ok(guardAt < spawnAt, "the guard must run before the child is spawned");
  assert.match(service, /launchWithReusedMountAuthority\(/,
    "every reused handoff must route through the guarded launch");

  // The guard exists, so the document may not still report the hold as open.
  assert.doesNotMatch(document, /not yet proven across the supported adapters/,
    "the document still describes the closed mount-time hold as open");
  assert.match(document, /observed at the final send boundary/,
    "the document must state where revocation is now observed");
  // A source guard is never installed proof; the document has to keep saying so.
  assert.match(document, /Package and installed behavior require independent verification/);
  assert.match(document, /Pending Verification/);
});

test('review delegation keeps lead ownership and a bounded exception', () => {
  const agents = read('AGENTS.md').replace(/\s+/g, ' ');
  const policy = read('.codex/skills/work-orchestration/references/routing-policy.md').replace(/\s+/g, ' ');
  const brief = read('plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/code-reviewer.md').replace(/\s+/g, ' ');
  assert.match(agents, /named files assigns the review and its verdict to the current agent/);
  assert.match(policy, /Outside a substantial review where the active runtime permits a small team, an explicit user request is required for internal subagents/);
  assert.match(brief, /For a substantial review, you may use a small team of internal subagents/);
  assert.match(brief, /Retain the final verdict; only the coordinator expands an ACP council/);
  assert.match(brief, /outside the assigned write scope, report that need to the coordinator instead of editing it/);
  assert.match(brief, /Copying or restoring a baseline into a file is an edit too/);
});

test("bounded evidence guidance names the helpers that enforce it, and CI runs their tests", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /node --test scripts\/read-bounded\.test\.mjs scripts\/search-bounded\.test\.mjs/);
  for (const root of [".codex", ".claude", ".agents"]) {
    const evidence = read(`${root}/skills/work-orchestration/references/source-and-privacy.md`).replace(/\s+/g, " ");
    assert.match(evidence, /scripts\/read-bounded\.mjs/, `${root} bounded evidence must name read-bounded`);
    assert.match(evidence, /scripts\/search-bounded\.mjs/, `${root} bounded evidence must name search-bounded`);
  }
});

// The existing-file handoff rules: a role reads a report or document only through a
// route chosen before the first send, and a refused preparation never proves that a
// file was read. The phrases are the workhorse's final text for these places.
test("existing-file handoff guidance states its route rules where it must appear", () => {
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  const authority = read(`${base}/references/authority-and-targets.md`).replace(/\s+/g, " ");
  assert.match(authority, /## Existing-file handoffs and route selection/,
    "the authority reference has the existing-file handoff section");
  for (const phrase of [
    "Choose the handoff route before the first send, not after a preparation refusal.",
    "Task evidence the role only has to read: carry it in the prompt or a supported artifact handoff.",
    "Prepared inputs require an isolated-worktree target.",
    "select the trusted full-host access when the owner granted it",
    "Sealed evidence: no prepared-input route serves it.",
    "a writable copy is not sealed evidence.",
    "none of them proves the file's content, readability or existence",
    "`source-absolute`",
    "`source-escape`",
    "`sealed-evidence-unsupported`",
    "`inputs-need-isolated-target`",
    "do not report a file as read, readable or staged when its preparation was refused.",
    "Verify the chosen route's own result before claiming access.",
  ]) {
    assert.ok(authority.includes(phrase), `existing-file handoff rule missing from the authority reference: ${phrase}`);
  }
  const skill = read(`${base}/SKILL.md`).replace(/\s+/g, " ");
  assert.match(skill,
    /Before a role reads an existing report or document, choose a supported handoff route with \[existing-file handoffs\]\(references\/authority-and-targets\.md#existing-file-handoffs-and-route-selection\)\./,
    "the ACP skill routes existing-file reads to the authority section");
  const handoff = read(`${base}/references/workhorse-reuse-and-handoffs.md`).replace(/\s+/g, " ");
  assert.match(handoff, /Keep a reviewed checkout stable; pass the complete original review report unchanged to the repair owner\./,
    'ACP handoffs must preserve the reviewed checkout and the complete original report.');
  // The project policy carries the same rule for the project's own council, so
  // the two places that must state it are checked the same way.
  const projectPolicy = read(".codex-council/orchestrator.md").replace(/\s+/g, " ");
  for (const phrase of [
    "Choose the handoff route before the first send when a role must read an existing report, document or file.",
    "Task evidence the role only has to read travels in the prompt or a supported artifact handoff.",
    "uses the prepared-input route on an isolated-worktree target",
    "uses the trusted full-host access when the owner granted it",
    "Sealed evidence keeps its hold and travels in the prompt or an artifact handoff.",
    "`source-absolute`",
    "`source-escape`",
    "`sealed-evidence-unsupported`",
    "`inputs-need-isolated-target`",
    "do not report an unread or unstaged file as accessible.",
  ]) {
    assert.ok(projectPolicy.includes(phrase), `existing-file handoff rule missing from the project policy: ${phrase}`);
  }
  assert.match(projectPolicy,
    /Load \[existing-file handoffs\]\((?:\.\.\/){1,2}plugins\/openai-bundled\/plugins\/acp-client\/skills\/acp-client-orchestration\/references\/authority-and-targets\.md#existing-file-handoffs-and-route-selection\) before a role reads an existing report or document\./,
    "the project policy routes existing-file reads to the authority section");
});

// The ACP skill links its dispatch and review-handoff details to round-execution.md;
// those anchors must stay present for the links to resolve.
test("the round-execution anchors that the ACP skill links for dispatch and review handoffs exist", () => {
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  const headings = read(`${base}/references/round-execution.md`).split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.slice(3).toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ +/g, "-"));
  for (const anchor of ["review-handoffs-and-dispatch-details", "dispatch-observe-and-join"]) {
    assert.ok(headings.includes(anchor), `round-execution.md lacks the anchor that the ACP skill links: ${anchor}`);
  }
});

test("ACP routing and complete report handoffs belong to the packaged skill", () => {
  const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
  const entry = read(`${base}/SKILL.md`).replace(/\s+/g, " ");
  const handoff = read(`${base}/references/workhorse-reuse-and-handoffs.md`).replace(/\s+/g, " ");
  assert.match(entry, /references\/workhorse-reuse-and-handoffs[.]md/);
  const routing = read(`${base}/references/council-routing.md`).replace(/\s+/g, " ");
  const diagnostics = read(`${base}/references/installed-diagnostics.md`).replace(/\s+/g, " ");
  for (const root of [".codex", ".claude", ".agents"]) {
    for (const relative of [
      "work-orchestration/SKILL.md",
      "work-orchestration/references/routing-policy.md",
      "cross-harness-workflow/SKILL.md",
      "code-authoring/SKILL.md",
      "reviewer/SKILL.md",
    ]) {
      assert.doesNotMatch(read(`${root}/skills/${relative}`), /acp-client-orchestration|For owner-selected ACP|ACP round plan/i);
    }
  }
  assert.match(handoff, /complete original unchanged/);
  assert.match(handoff, /must not replace it with a summary, excerpt, or filtered findings/);
  assert.match(handoff, /continue within its granted scope until the assignment is complete or a concrete blocker/);
  assert.match(handoff, /statement of intent alone is not a completion handoff/);
  assert.match(routing, /only the current grant authorizes dispatch/i);
  assert.match(routing, /autoApprovePlans: true/);
  assert.match(routing, /Unassigned direct ACP work/);
  assert.match(diagnostics, /independent of the current project/);
  assert.match(diagnostics, /does not authorize a provider prompt/);
});
