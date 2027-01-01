#!/usr/bin/env node
// Portable council brief generator. Project standing authority is stripped.
// --check reports drift in shared workflow references. Role instructions are
// owner-customizable and are never compared with or copied from project files.
// --write updates only the selected shared references, never an installed cache.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const shipped = join(repo, "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs");

function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) {
    throw new Error("review the changed project policy before updating its portable template: " + before.slice(0, 70));
  }
  return text.replace(before, after);
}

// Project guidance may sit in .codex-council/roles/. Portable templates describe
// the top-level layout, so remove that folder level before transforming.
export function readProjectGuidance(repository, relative) {
  const flat = join(repository, ".codex-council", relative);
  const organized = join(repository, ".codex-council", "roles", relative);
  if (!existsSync(organized)) return readFileSync(flat, "utf8");
  if (existsSync(flat)) throw new Error(`both ${relative} and roles/${relative} exist; keep only one`);
  const up = relative.startsWith("references/") ? "../../../" : "../../";
  return readFileSync(organized, "utf8")
    .replaceAll(`](${up}`, `](${up.slice(3)}`)
    .replaceAll(".codex-council/roles/", ".codex-council/");
}

export function portablePrinciples(text) {
  const start=text.indexOf('## Guiding principle');
  if(start<0 || !text.includes('**Status:** Owner-approved principles.'))throw new Error('principles approval/provenance header changed; review transform');
  let body=text.slice(start);
  body=replaceOnce(body,"This draft does not select Architects or Critics, decide who chooses their\nlead or selected author, or activate the proposed comparison study. Those\nworkflow decisions are separate from the principles.","These principles alone select no agents or leads and activate no effects.\nAdopt workflow choices separately for this project.");
  return '# Council principles\n\n**Status:** Editable default principles; adopt and customize per project.\nSetup grants no effects, approval, admission or standing authority.\n\n'+body;
}

export function portableMain(text) {
  text = replaceOnce(text,
    "[workhorse reuse contract](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/workhorse-reuse-and-handoffs.md#workhorse-reuse-contract)",
    "workhorse reuse contract in the ACP orchestration skill");
  // These owner-specific project preferences remain in the local brief; do
  // not silently apply them to every project initialized from the template.
  text=replaceOnce(text,
    `Maintain the shared live task list under the
[work-orchestration contract](../.codex/skills/work-orchestration/references/live-task-list.md).
Reflect the latest observed state of each reviewer, investigator and workhorse;
an unreturned dispatch is not a completed task.

`, "");
  text=replaceOnce(text,
    `For another author's change, Main routes the parcel to the selected reviewers
without opening it. Unless the owner expressly asks otherwise, do not read the
diff, changed files, tests, or change-specific documents before or after review;
treat uncertain authorship as another author's work. Targeted searches, excerpts,
and symbol lookups in changed files are also prohibited, even for routing or
tool questions; use unchanged contracts or ask a reviewer. Use only the owner's
description and routing metadata such as repository, base and revision, paths,
status, diff statistics and digests. Main reads the complete reviewer findings,
coordinates repairs with the assigned Workhorse, and checks identities and
required evidence without substituting its own inspection for their judgment.
If a required decision needs content inspection, assign that inspection to an
eligible reviewer or report the missing evidence. Main may read its own changes
and the instructions it must follow.

When the owner explicitly directs Main to run a live acceptance test on an
in-progress change, Main may inspect only the changed interface or fixture
needed to execute and verify that test. This is not a review and does not
replace the selected independent review before integration.

When handing review to a Workhorse, relay each reviewer's complete original
report unchanged rather than a condensed interpretation, summary or excerpt.
Preserve all findings, severity, triggers, evidence, checks, dissent, accepted
risks, coverage and limits; add Main's relevant context separately and retain
the source identity. If the full report cannot fit, use a supported artifact
route or hold delivery with the exact reason; never silently discard reviewer
context.

`, "");
  text=replaceOnce(text,
    "Owner authority already covers effects expressly granted for the task; do not\nrepeat approval questions.",
    "This template grants no effect authority. Do not repeat approval questions\nfor effects expressly granted by the current human owner.");
  text=replaceOnce(text,
    "The project owner gives the orchestrator standing authority to cancel an exact,\ntask-owned ACP session that is confirmed errored and unable to continue. Do not\nask for per-session approval for that cancellation.",
    "This template grants no standing cancellation or closure authority. Require\nexplicit owner authorization for the exact closure or a separately adopted bounded\nstanding rule; otherwise hold that closure and disclose the missing authority.");
  // The recovery sequence is now prompt-free resume, not project-specific
  // authority to cancel and replace. Keep the guarded transform fail-closed
  // if that old instruction reappears or the new sequence is removed.
  if (text.includes("cancel under this standing\n  authority") ||
      !text.includes("session's automatic-resume state first"))
    throw new Error("review the changed confirmed-failure recovery policy");
  // Cold-session guidance is now reuse-first and portable as written. Hold
  // generation if it stops asking for owner authority to replace or close.
  const prose = text.replace(/\s+/g, " ");
  if (!prose.includes("requesting explicit owner authorization for a replacement") ||
      !prose.includes("Close the retained session only on the owner's separate closure instruction"))
    throw new Error("review the changed cold-session policy");
  text=replaceOnce(text,"../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/parallel-dispatch.md","references/parallel-dispatch.md");
  text=replaceOnce(text,"../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/workhorse-recovery.md","references/workhorse-recovery.md");
  text=replaceOnce(text,"../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/authority-and-targets.md#existing-file-handoffs-and-route-selection","references/authority-and-targets.md#existing-file-handoffs-and-route-selection");
  text=replaceOnce(text,"This standing instruction\ncovers ACP error cleanup only","Any separately adopted standing instruction\ncovers only its exact authorized ACP error cleanup");
  text=replaceOnce(text,"[approved principles](principles.md)","[editable principles](principles.md)");
  text="These are editable workflow defaults for this project. Setup alone grants no effects.\n\n"+text;
  return text.trimEnd()+"\n\n## Human-readable messages\n\nEvery ACP prompt is also shown to the human owner. Write readable Markdown:\nshort assignment, scope and acceptance headings; constraint bullets; and backticks\nor fenced blocks for paths, commands and exact payloads. Preserve byte-exact\nprotocol payloads and all authority boundaries.\n";
}

export function portableWorkflow(text) {
  text=replaceOnce(text,"[approved principles](../principles.md)","[editable principles](../principles.md)");
  // Exact guarded transforms fail when project authority changes. Never infer
  // permissions from prose or import the source project's standing authorizations.
  text=replaceOnce(text,
    "No coaching or re-roll. Close that session with readback, record the exclusion per",
    "No coaching or re-roll. Close only with explicit owner authority; otherwise retire/do-not-resume. Record the exclusion per");
  text=replaceOnce(text,
    "- **Authority.** The owner has instructed that a confirmed improper reviewer be\n  closed, excluded and replaced. Main uses that instruction for this case only,\n  closes the exact session, and reads back the closure. Standing error authority is\n  not the basis for this closure.",
    "- **Authority.** This template authorizes no closure. Require explicit owner\n  authority or a separately adopted bounded standing rule for the exact closure,\n  then read back the terminal state; otherwise retire/do-not-resume and disclose\n  the missing authority.");
  text=replaceOnce(text,"It uses standing error authority, which is separate from the",
    "It requires explicit owner closure authority, separate from the");
  text=replaceOnce(text,"Cancel the exact task-owned session under the standing error authority in",
    "Only with explicit owner authority, cancel the exact task-owned session; see");
  text=replaceOnce(text,"Under this project's explicit adoption of the Fable v3\n  workflow",
    "Subject to this project's current human authority");
  text=replaceOnce(text,"This is a project preference from the adopted Fable v3 workflow. It\n  does not change other projects' defaults.",
    "These are editable project workflow preferences, not global permissions.");
  return text;
}

export function portableRecovery(text){
 return replaceOnce(text,"A cancellation needs the owner's standing exact\nunusable-session authority","A cancellation needs explicit owner authority for the exact closure or a\nseparately adopted bounded standing rule");
}

export function portableTroubleshooting(text){
 return replaceOnce(text,
   "agent commands, see the [Ubuntu ACP setup guide](acp-host-checklist-ubuntu-24.md).",
   "agent commands, see [council setup](council-setup.md) and\n[installed diagnostics](installed-diagnostics.md). A product source checkout\nalso contains `linux-features/acp-task-ui/README.md`.");
}

export function renderPortableTroubleshooting({ repository = repo } = {}) {
  return portableTroubleshooting(readFileSync(join(repository, "docs/agents/acp-troubleshooting.md"), "utf8"));
}

export function checkPortableTroubleshooting({ repository = repo } = {}) {
  const skillRoot = join(repository, "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration");
  try {
    const rendered = renderPortableTroubleshooting({ repository });
    const current = readFileSync(join(skillRoot, "references/acp-troubleshooting.md"), "utf8");
    return current === rendered ? { ok: true, drift: [] } : { ok: false, drift: ["references/acp-troubleshooting.md"] };
  } catch (error) { return { ok: false, drift: [`transform: ${error.message}`] }; }
}

export function writePortableTroubleshooting({ repository = repo, destination = shipped } = {}) {
  const rendered = renderPortableTroubleshooting({ repository });
  writeFileSync(join(destination, "../references/acp-troubleshooting.md"), rendered);
  return rendered;
}

export function renderPortableBriefs({ repository = repo } = {}) {
  const briefs = {
    "references/parallel-dispatch.md": readFileSync(join(repository,"plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/parallel-dispatch.md"),"utf8")
      .replace("[the skill entry](../SKILL.md#direct-acp-calls)", "the ACP orchestration skill's Direct ACP calls section")
      .replace("[Choose reasoning effort for the task](../SKILL.md#choose-reasoning-effort-for-the-task)", "the ACP orchestration skill's Choose reasoning effort for the task section")
      .replace("(outage-recovery.md)","(../orchestrator.md#standing-acp-error-recovery)"),
    "references/workhorse-recovery.md": portableRecovery(readFileSync(join(repository,"plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/workhorse-recovery.md"),"utf8"))
      .replace("(outage-recovery.md)","(../orchestrator.md#standing-acp-error-recovery)")
      .replace("(orchestrator-contract.md#interruption-reconciliation)","(paired-role-workflow.md#custody-and-retries)"),
    "references/authority-and-targets.md": readFileSync(join(repository,"plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/authority-and-targets.md"),"utf8"),
    "principles.md": portablePrinciples(readProjectGuidance(repository, "principles.md")),
    "orchestrator.md": portableMain(readProjectGuidance(repository, "orchestrator.md")),
    "references/paired-role-workflow.md": portableWorkflow(readProjectGuidance(repository, "references/paired-role-workflow.md")),
  };
  return briefs;
}

export function checkPortableBriefs({ repository = repo, destination = shipped } = {}) {
  let rendered;
  try { rendered = renderPortableBriefs({ repository }); }
  catch (error) { return { ok: false, drift: [`transform: ${error.message}`] }; }
  const drift = [];
  for (const [relative, text] of Object.entries(rendered)) {
    const current = readFileSync(join(destination, relative), "utf8");
    if (current !== text) drift.push(relative);
    if (/\/home\/|## Repository application|Owner authority covers the effects|Fable v3/.test(text)) {
      drift.push(`authority:${relative}`);
    }
  }
  return { ok: drift.length === 0, drift };
}

function writeBriefs() {
  const rendered = renderPortableBriefs();
  for (const [relative, text] of Object.entries(rendered)) writeFileSync(join(shipped, relative), text);
  writePortableTroubleshooting();
  return rendered;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const mode = process.argv[2];
  if (mode === "--check") {
    const result = checkPortableBriefs();
    const troubleshooting = checkPortableTroubleshooting();
    const drift = [...result.drift, ...troubleshooting.drift];
    if (drift.length > 0) {
      console.error(`portable brief drift: ${drift.join(", ")}`);
      process.exit(1);
    }
    console.log("portable briefs match");
  } else if (mode === "--write") {
    writeBriefs();
    console.log("portable briefs and troubleshooting reference written");
  } else {
    console.error("usage: council-template-gen.mjs --check|--write");
    process.exit(2);
  }
}
