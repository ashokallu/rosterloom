import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("Desktop routing names the packaged ACP skill when grant tools are available", () => {
  const instructions = readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
  const routing = instructions.split(/\r?\n\s*\r?\n/)
    .map(paragraph => paragraph.replace(/\s+/g, " "))
    .find(paragraph => paragraph.includes("current-turn routing check before choosing a delegation surface"));
  assert.ok(routing, "AGENTS.md must route Desktop delegation through the current turn's grant");
  assert.match(routing, /when ACP grant tools are available, load the packaged `acp-client:acp-client-orchestration` skill/);
});

test("Critic reassignment preserves write boundaries and independent judgment", () => {
  const root = new URL("../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/", import.meta.url);
  const readGuide = path => readFileSync(new URL(path, root), "utf8").replace(/\s+/g, " ");
  const role = readGuide("references/role-routing.md");
  const dispatch = readGuide("references/dispatch-and-acceptance.md");
  const brief = readGuide("briefs/critic.md");
  assert.match(brief, /may edit repository code.*current write grant and owned paths/);
  assert.match(role, /Critic can edit assigned files.*writer reassignment/);
  assert.match(role, /cannot independently judge its own edits/);
  assert.match(dispatch, /Critic originally assigned just a report.*live writer is idle.*fits the grant/);
  assert.match(dispatch, /exact old scope as `replace_write_scope` and the disjoint new scope as `write_scope`/);
  for (const guide of [role, dispatch, brief]) {
    assert.doesNotMatch(guide, /critic (?:writes only|may only write|can only write) (?:its own |a )?report/i);
  }
});
import { repositoryDocumentPath } from "./council-config.mjs";
const root = new URL("../../", import.meta.url);

// Exercise the actual entry links as well as the instructions they route to.
function routedInstructions(raw = false) {
  const load = name => readFileSync(new URL(base + name, root), "utf8");
  const entry = load("SKILL.md");
  const routes = ["request-plane", "before-delegation", "default-reminders", "request-routing", "child-lifecycle"];
  const sections = routes.map(name => {
    const path = `references/${name}.md`;
    assert.ok(entry.includes(`](${path})`), `Missing ACP route: ${path}`);
    return load(path);
  });
  const text = [...sections, entry].join("\n");
  return raw ? text : text.replace(/\s+/g, " ");
}

test("Desktop task list discovery precedes the checklist fallback in every instruction surface", () => {
  const mirrors = ["codex", "claude", "agents"].map(runtime =>
    `.${runtime}/skills/work-orchestration/references/live-task-list.md`);
  const source = file => readFileSync(new URL(file, root), "utf8");
  const tools = source("linux-features/live-task-list/native-tools.js");
  for (const file of ["AGENTS.md", ...mirrors]) {
    const text = source(file).replace(/\s+/g, " ");
    const fallback = text.indexOf("user-visible checklist");
    for (const name of ["desktop_task_list_read", "desktop_task_list_update"]) {
      assert.ok(tools.includes(name), `Desktop no longer exposes ${name}`);
      const index = text.indexOf(name);
      assert.ok(index >= 0 && index < fallback, `${file} must check ${name} before fallback`);
    }
    assert.doesNotMatch(text, /\bTODO (?:list|tool)\b/i);
    assert.match(text, /discover both tools by exact name/i);
  }
  for (const file of mirrors.slice(1)) assert.equal(source(file), source(mirrors[0]));
});
const base = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/";

test("all three Planner routes require the current roster and a bounded allocation", () => {
  const routing = read(base + "references/request-routing.md");
  assert.match(routing, /\]\(role-assigned-workflow\.md#planner-allocation\)/);
  const workflow = readFileSync(new URL(base + "references/role-assigned-workflow.md", root), "utf8");
  const allocation = workflow.split("## Planner Allocation\n")[1]?.split("\n## ")[0].replace(/\s+/g, " ");
  assert.ok(allocation);
  assert.match(allocation, /reads the current ACP grant before allocating work in all three cases/);
  assert.match(allocation, /ACP Planner enabled\..*Always pass the current roster/);
  assert.match(allocation, /Main selected as Planner\..*reads the Planner brief.*using the current roster/);
  assert.match(allocation, /ACP council granted with Planner off\..*as orchestrator.*enabled ACP roles/);
  assert.match(allocation, /With an unassigned grant, use its exact choices without a council role/);
  assert.match(allocation, /every work slice one accountable owner/);
  assert.match(allocation, /Before opening any new session.*session reuse check/);
  assert.match(allocation, /Consider context occupancy when the host reports it/);
  assert.match(allocation, /Optimize \*\*time to a verified result\*\*/);
  assert.match(allocation, /startup and context transfer, and integration and review time/);
  assert.match(allocation, /Exclude tokens per second from scheduling/);
  assert.match(allocation, /every parallel session, name its distinct deliverable.*independently.*overlap shortens completion/);
  assert.match(allocation, /explicit structured approval of the final Planner proposal is required even when automatic ACP plan approval is enabled/);
});

test("project and packaged briefs keep the same Planner allocation instructions", () => {
  const plannerAllocation = file => readFileSync(repositoryDocumentPath(fileURLToPath(root), file), "utf8")
    .split("## Allocate work\n")[1]?.split("\n## ")[0];
  const shippedPlanner = plannerAllocation(base + "briefs/planner.md");
  assert.ok(shippedPlanner);
  assert.equal(plannerAllocation(".codex-council/planner.md"), shippedPlanner);
  const planner = shippedPlanner.replace(/\s+/g, " ");
  assert.match(planner, /current ACP roster supplied by Main/);
  assert.match(planner, /one accountable owner for each work slice/);
  assert.match(planner, /compatible session to reuse, or the reason a new session is needed after checking reuse/);
  assert.match(planner, /Justify every parallel session/);
  for (const file of [".codex-council/orchestrator.md", base + "briefs/orchestrator.md"]) {
    const main = read(file).replace(/\s+/g, " ");
    assert.match(main, /assigns Planner to Main, read the Planner brief/);
    assert.match(main, /council with Planner off, plan as orchestrator/);
    assert.match(main, /Before an ACP Planner starts, Main always supplies.*host-granted roster/);
    assert.match(main, /Check compatible sessions and useful retained context before every new session/);
  }
});

test("ACP requires a Desktop task row before Main or delegated work", () => {
  const skill = routedInstructions(true);
  const requestPlane = skill.split("## First: Request Plane\n")[1].split("\n### ACP routing")[0].replace(/\s+/g, " ");
  assert.match(requestPlane, /before starting task work or delegating, read the Desktop task list and create or refresh the matching row/);
  assert.match(requestPlane, /Main-owned work as Active before the first work action, including focused fixes and investigations/);
  assert.match(requestPlane, /delegated work as Pending before dispatch and move it to Active as soon as its start is verified/);
  const taskList = skill.split("### Keep the Desktop task list current\n")[1].split("\n### ")[0].replace(/\s+/g, " ");
  assert.match(taskList, /Reconcile the board before the final response/);
  assert.match(taskList, /correct it immediately and verify the readback before continuing/);
});

test("ACP requires a reminder acknowledgment before task actions", () => {
  const skill = routedInstructions(true);
  const requestPlane = skill.split("## First: Request Plane\n")[1].split("\n## ")[0];
  const instructions = requestPlane.replace(/\s+/g, " ");
  const acknowledgment = readFileSync(new URL(base + "references/reminder-acknowledgment.md", root), "utf8")
    .replace(/\s+/g, " ");
  assert.match(instructions, /Before routing, dispatching, or taking the next task action on each user message, state how many active reminders you read/);
  assert.match(instructions, /\*\*Eligible\*\* and \*\*Ineligible\*\* in user-facing commentary\. List every active reminder, including every pin, exactly once/);
  assert.match(acknowledgment, /State that coverage is incomplete, give the known count, and identify any known unread pins/);
  assert.match(acknowledgment, /If the tool is unavailable or the read fails, state the limitation and the next action/);
  assert.match(instructions, /When the owner assigns you as orchestrator, say that you are the orchestrator in the same acknowledgment/);
  assert.match(instructions, /Check the current ACP grant and briefly name the selected council or state that the council is absent or cannot be verified/);
  assert.match(instructions, /State who owns the next action and why\./);
  assert.match(instructions, /Main alone reads, classifies, and acknowledges the Desktop reminders/);
  assert.match(acknowledgment, /Do not ask delegates to read, classify, or report Desktop reminders/);
  assert.doesNotMatch(acknowledgment, /supplies the complete current reminder snapshot/);
  const dispatch = readFileSync(new URL(base + "references/dispatch-and-acceptance.md", root), "utf8")
    .replace(/\s+/g, " ");
  assert.match(dispatch, /Give the agent the concrete constraints that affect its assignment/);
  assert.doesNotMatch(dispatch, /reminder acknowledgment packet/);
  assert.match(instructions, /orchestration assignment gives product implementation to the Council/);
  assert.match(instructions, /An idle seat, delay, ACP being off, and a verified Workhorse start do not authorize Main to take over/);
});

test("the packaged reminder preset matches the host's startup defaults", () => {
  const skill = routedInstructions(true);
  const preset = skill.split("### Load default Desktop reminders\n")[1].split("\n### ")[0];
  const readList = (section, pinned) =>
    Array.from(section.matchAll(/^ {0,2}\d+\. (.+(?:\n {3,}\S.*)*)/gm),
      ([, entry]) => ({ text: entry.replace(/\n +/g, " "), pinned }));
  const pins = preset.split("The five initial pins are:\n")[1].split("\nThe owner can")[0];
  const remaining = preset.split("The remaining defaults are:\n")[1].split("\nThe 10–15 minute")[0];
  const reminders = [...readList(pins, true), ...readList(remaining, false)];
  const hostDefaults = JSON.parse(readFileSync(new URL("linux-features/live-task-list/default-reminders.json", root)))
    .map(entry => typeof entry === "string"
      ? { text: entry, pinned: false }
      : { text: entry.text, pinned: entry.pinned === true });
  assert.deepEqual(reminders, hostDefaults);
  assert.equal(reminders.filter(entry => entry.pinned).length, 5);
  assert.ok(reminders.every(entry => Buffer.byteLength(entry.text) <= 512));
  assert.match(preset, /Use Desktop's default loader for missing entries/);
});

test("ACP delegation prefers healthy grants and permits native fallback when unavailable", () => {
  const skill = routedInstructions();
  assert.match(skill, /selected Workhorse model and effort may run multiple ACP sessions/);
  assert.match(skill, /same\s+granted tuple to more than one session/);
  const routing = skill.slice(skill.indexOf("### ACP routing before delegation"), skill.indexOf("### Load default Desktop reminders"));
  assert.match(routing, /read `acp_get_turn_grant` and\s+`acp_get_grant_changes`/);
  assert.match(routing, /With a healthy current-turn ACP grant, \*\*delegate only through the selected\s+ACP agents\*\*/);
  assert.match(routing, /nonempty `agents` list\s+with `roleIntent\.mode: unassigned` is a direct ACP selection in either a\s+project or a projectless chat/);
  assert.match(skill, /`mainMayExecute: true`\s+does not make a grant with selected agent tuples empty/);
  assert.match(routing, /Do not use `spawn_agent`/);
  assert.match(routing, /eligible selected role fits the assignment, that role owns it in\s+either approval mode/);
  assert.ok(routing.indexOf("`acp_list_child_tasks`") > 0);
  assert.ok(routing.indexOf("`acp_list_child_tasks`") < routing.indexOf("If it is `true`"));
  assert.match(routing, /Check `orchestrationPolicy\.autoApprovePlans` in the\s+current turn's grant before posting a plan or asking for a decision/);
  assert.match(routing, /If it is `true`, dispatch within the grant without posting an approval\s+plan or requesting a decision/);
  assert.match(routing, /If it is `false`, scope the assignment, post the standalone\s+`ACP round plan`, and request the owner's decision/);
  assert.match(routing, /Only an explicit Decline\s+or owner direction to Main transfers the assignment to Main/);
  assert.match(routing, /When the runtime has no ACP capability, keep any explicit ACP requirement in force and follow the task's native-tool permissions/);
  assert.match(routing, /If the grant state is unknown, resolve it before delegating/);
  assert.match(routing, /Pending or\s+refused ACP approval does not authorize substituting native subagents/);
  assert.match(read(base + "briefs/orchestrator.md"), /enabled ACP roles .*are executed by their selected ACP agents/);
  assert.match(read(".codex/skills/work-orchestration/SKILL.md"), /current-turn routing check before applying this skill's subagent guidance/);
  assert.match(read("AGENTS.md"), /complete its current-turn\s+routing check before choosing a delegation surface/);
  assert.match(skill, /Native child tasks stay native\. Main may use a small subagent team for a substantial review when permitted/);
  const reuse = read(base + "references/round-execution.md");
  assert.match(reuse, /A possible\s+write-scope mismatch alone does not justify a fresh session/);
  assert.match(reuse, /use a bounded follow-up within its current\s+access to identify the path/);
  assert.match(reuse, /Omit `write_scope` only when the selected writable grant covers the whole target and the assignment can use that scope/);
  assert.match(reuse, /Supply the exact narrower restriction when the assignment, grant, or approval limits the paths/);
  assert.match(skill, /Automatic\s+round-plan approval does not select a session for this decision/);
  assert.match(skill, /On every new user prompt, identify what the owner is asking for and read\s+`desktop_task_list_read` when available before routing it/);
  assert.match(reuse, /Read its exact `acpChildId` with `acp_read_child_task` in the same chat, using `session_preflight: true`/);
  assert.match(reuse, /view: "summary"` and exact `roles` \(for example `\["workhorse"\]`\)/);
  assert.match(reuse, /explicit choice using `request_user_decision` in `blocking_input`/);
  assert.match(reuse, /Recheck the same row, grant and host decision after the choice/);
});

test("ACP approval instructions provide the literal plan and assigned-seat preflight", () => {
  const skill = routedInstructions();
  const workflow = readFileSync(new URL(base + "references/role-assigned-workflow.md", root), "utf8");
  assert.match(skill, /role-assigned-workflow\.md#approval-plan-format/);
  const template = workflow.match(/```text\n(ACP round plan:\n[\s\S]*?)\n```/)?.[1];
  assert.deepEqual(template?.split("\n").filter(Boolean).map(line => line.replace(/ <[^>]+>$/, "")), [
    "ACP round plan:",
    "- Objective:",
    "- Council this turn:",
    "- Who gets what, and why:",
    "- Access:",
    "- Bounds:",
  ]);
  assert.match(workflow, /Before presenting the plan, read the live turn grant/);
  assert.match(workflow, /councilWorkflow\.seats/);
  assert.match(workflow, /plan-not-observed/);
  assert.match(workflow, /council_member_not_selected/);
});
const read = name => readFileSync(repositoryDocumentPath(fileURLToPath(root), name), "utf8").replace(/\s+/g, " ");

test("shared checkout scheduling permits concurrent writers and preserves idle sessions", () => {
  const dispatch = read(`${base}references/dispatch-and-acceptance.md`);
  const handoffs = read(`${base}references/workhorse-reuse-and-handoffs.md`);
  assert.match(dispatch, /Keep idle ACP sessions open/);
  assert.match(dispatch, /inspect its selected or retained write target/);
  assert.match(dispatch, /trusted full-host writers can work concurrently in the current\s+checkout/);
  assert.match(dispatch, /shared-checkout note in ordinary prompts/);
  assert.match(dispatch, /sends slash commands verbatim/);
  assert.match(handoffs, /#schedule-writers-on-the-same-current-checkout/);
});

test("rolling concurrency refills independent slots without crossing safety barriers", () => {
  for (const mirror of [".codex", ".agents", ".claude"]) {
    const skill = read(`${mirror}/skills/work-orchestration/SKILL.md`);
    assert.match(skill, /\[delegation\]\(references\/scope-delegation-slicing\.md/);
    const coordination = read(`${mirror}/skills/work-orchestration/references/scope-delegation-slicing.md`);
    assert.match(coordination, /refill a freed prompt slot as soon as its exact prompt reaches a terminal state/);
    assert.match(coordination, /Count active prompts and unconfirmed dispatches against the owner's cap/);
    assert.match(coordination, /a completed prompt in an idle session does not occupy an active-prompt slot/);
    assert.match(coordination, /Include earlier-role sessions when their prompt or dispatch may still be active/);
    assert.match(coordination, /Required dependency or review barriers and unresolved writer effects hold the affected work/);
    assert.match(coordination, /Never cancel or replay a session merely to create capacity/);
  }
  const council = read(".codex-council/orchestrator.md");
  assert.match(council, /refill each freed prompt slot after its exact terminal signal instead of waiting for a whole batch/);
  const bundledCouncil = read(base + "briefs/orchestrator.md");
  assert.match(bundledCouncil, /refill each freed prompt slot after its exact terminal signal instead of waiting for a whole batch/);
  const parallel = read(base + "references/parallel-dispatch.md");
  assert.match(parallel, /refill a freed prompt slot as soon as its exact prompt reaches a terminal state and the next assignment is ready/);
  assert.match(parallel, /Count active prompts and unconfirmed dispatches against the cap/);
  assert.match(parallel, /including prompts from earlier roles/);
  assert.match(parallel, /Tool errors can be non-JSON text: check the content shape and catch parsing failures/);
  assert.match(parallel, /Never print those objects whole, even after successful decoding/);
  assert.match(parallel, /Do not cancel or replay a session to manufacture capacity/);
  const bundledParallel = read(base + "briefs/references/parallel-dispatch.md");
  assert.match(bundledParallel, /refill a freed prompt slot as soon as its exact prompt reaches a terminal state and the next assignment is ready/);
  assert.match(bundledParallel, /Count active prompts and unconfirmed dispatches against the cap/);
  assert.match(bundledParallel, /including prompts from earlier roles/);
  assert.match(bundledParallel, /Tool errors can be non-JSON text: check the content shape and catch parsing failures/);
  assert.match(bundledParallel, /Never print those objects whole, even after successful decoding/);
  // Early acceptance of a writable start needs an advertised mode, and never
  // stands in for the writer fences or the final result.
  for (const text of [parallel, bundledParallel].map(value => value.replace(/\s+/g, " "))) {
    assert.match(text, /When the current tool advertises acceptance for fresh native writable starts, send each with `completion: "accepted"`, its own `intent_id`, and the admitted write scope/);
    assert.match(text, /Observe that exact prompt separately/);
    assert.match(text, /The host retains its writer fences and reports the final result through observation and intent readback/);
    assert.match(text, /If the current tool lacks this mode, use `"settled"` from the start/);
    assert.match(text, /For an existing-child follow-up use `"accepted"` when advertised for that session/);
    assert.match(text, /`completion: "dispatch"` is restricted to read-only sends/);
  }
});

test("interrupted rounds reconcile receipts before interpreting filtered lists", () => {
  assert.match(read(base + "references/child-lifecycle.md"), /round-execution\.md#dispatch-observe-and-join/);
  const text = read(base + "references/round-execution.md");
  assert.match(text, /Reconcile from saved send receipts and the suspended-resumable ledger first/);
  assert.match(text, /missing from the list is unknown, not never dispatched/);
  assert.match(text, /Never resend that lane until delivery and any writer are reconciled/);
});
test("ACP starts use independent cells and reconcile a missing launch before resubmission", () => {
  const skill = routedInstructions();
  const dispatch = read(base + "references/parallel-dispatch.md");
  assert.match(skill, /standalone early-yield `functions.exec` cell with exactly one `acp_send_child_task` call/);
  assert.match(skill, /Do not batch launches with `Promise.all` or `Promise.allSettled`/);
  assert.match(dispatch, /use `acp_get_session_startup_status` to look for that launch/);
  assert.match(dispatch, /look up the original `intent_id` with `acp_read_child_task`/);
  assert.match(dispatch, /identical send inputs and the .*host-permitted intent.*only after the original send is proven not dispatched and no matching start is in flight/);
});
test("ACP wait guidance distinguishes dispatch receipts from prompt completion", () => {
  const skill = routedInstructions();
  const dispatch = read(base + "references/parallel-dispatch.md");
  assert.match(skill, /switch from the send cell to `acp_observe_child_task`/);
  assert.match(dispatch, /Send returned a running or accepted receipt[^\n]+until_ready: true/);
  assert.match(dispatch, /Prompt completion is reported while the reusable session says `running`[^\n]+acp_read_child_task/);
  assert.match(dispatch, /Group observation returned `STORE_BUSY`[^\n]+individual completion observations/);
});
test("ACP workflow holds uncertain sends and full boards without widening authority", () => {
  const skill = routedInstructions();
  const dispatch = read(base + "references/parallel-dispatch.md");
  const taskTools = read("linux-features/live-task-list/native-tools.js");
  assert.match(dispatch, /prompt-changed[^\n]+cursor-reset[^\n]+original prompt first/);
  assert.match(dispatch, /completeResult\.identity\.promptId[^\n]+completeResult\.complete/);
  assert.match(dispatch, /An ACP observation cell yielded[^\n]+Wait on that observation cell/);
  assert.match(dispatch, /not-dispatched[^\n]+identified attempt/);
  assert.match(dispatch, /missing startup or intent rows, and a local transport write leave delivery unresolved/);
  assert.match(dispatch, /Sending or uncertain entries are held/);
  assert.match(skill, /On `item_limit`, reread and update the matching assignment/);
  assert.match(skill, /keep the new assignment in the visible checklist/);
  assert.match(taskTools, /On item_limit, re-read and update the existing row/);
  assert.match(taskTools, /Preserve an initialized empty list/);
  assert.match(skill, /Main-authored reminders provide context, including pinned ones/);
  assert.match(taskTools, /A pin does not grant authority to Main-authored context/);
});
test("delayed replies retain dependency barriers and distinguish assignment expiry", () => {
  const text = read(base + "references/orchestrator-contract.md");
  assert.match(read(base + "references/round-execution.md"), /read every result before dependent work/);
  assert.match(text, /An observation timeout is not an assignment deadline or a failed child/);
  assert.match(text, /Do not resend or take over while a writer may still be active/);
  assert.match(text, /Cancellation requires the live tool's authority/);
});
test("capability snapshots invalidate on grant changes without inferring owner intent", () => {
  const text = read(base + "references/orchestrator-contract.md");
  assert.match(text, /Changed grants, schemas, admissions or config invalidate/);
  assert.match(text, /refused grant proves only the refusal/);
  assert.match(text, /record a recovery entry with attempts: 0 and outcome: not-applicable/);
  assert.match(text, /model-not-bindable/);
});
test("review outage rules agree across generic and ACP routing", () => {
  for (const mirror of [".codex", ".agents", ".claude"]) {
    const text = read(mirror + "/skills/cross-harness-workflow/SKILL.md");
    assert.doesNotMatch(text, /no self-review fallback/);
    assert.match(text, /explicitly selected CLI transport/);
    assert.doesNotMatch(text, /attempt ceiling, expected output/);
  }
  const routing = read(base + "references/council-routing.md");
  assert.match(routing, /select only necessary non-identifying fields/);
  assert.match(routing, /Do not print raw nested session/);
  assert.match(read(base + "references/role-routing.md"), /independent-approval effects remain held/);
});
test("source delivery and manifest deltas preserve bounds and required fields", () => {
  assert.match(read(base + "references/orchestrator-contract.md"), /do not invent a\s+round cap/);
  assert.match(read(base + "references/orchestrator-contract.md"), /actual context-size constraints/);
  assert.match(read(base + "references/council-loop.md"), /unchanged fields are explicitly inherited/);
});

test("writer scope uses whole paths and checkout stays pinned through dispatch", () => {
  for (const file of [".codex-council/orchestrator.md", base + "briefs/orchestrator.md"]) {
    const text = read(file);
    assert.match(text, /not a filename stem or glob/);
    assert.match(text, /yielded `settled` call is not confirmation/);
  }
});

test("retained-checkout recovery matches the conditional native writer contract", () => {
  const capabilities = read("linux-features/acp-task-ui/host-release-contracts.mjs");
  const service = read("linux-features/acp-task-ui/host-child-task-service.mjs");
  const reuse = read("linux-features/acp-task-ui/host-checkout-reuse.mjs");
  const nativeTools = read("linux-features/acp-task-ui/host-agent-tools.js");
  assert.match(capabilities, /targetTransfer: false/);
  assert.match(service, /targetTransfer: currentReleaseRoute.targetTransfer/);
  assert.match(service, /cross-agent isolated-worktree reopen requires explicit modelId and effortId/);
  assert.match(service, /worktreeReused: true/);
  assert.match(service, /!\["read-only", "isolated-worktree"\]\.includes\(source.targetMode\)/);
  assert.match(reuse, /priorLock.state === "reconciliation-required"/);
  assert.match(nativeTools, /A retained writer requires write_scope, confirmed cleanup and effects at preparation/);
  assert.match(nativeTools, /Writers supply dispatch intent_id; the host verifies terminal cleanup and stable in-scope effects/);
  for (const file of ["references/workhorse-recovery.md", "briefs/references/workhorse-recovery.md"]) {
    const guide = read(base + file);
    assert.match(guide, /Same harness and model are allowed, not required/, file);
    assert.match(guide, /source marked `reconciliation-required` remains fenced until the host\s+records a release/, file);
    assert.match(guide, /shared source default remains `dispatchCapabilities.targetTransfer: false`/, file);
    assert.match(guide, /applicable host writer-release route must currently advertise `true`/, file);
    assert.match(guide, /Source implementation does not establish package, installed or live-route acceptance/, file);
  }
});

test("role compatibility covers all 36 combinations and keeps three session families", () => {
  const policy = readFileSync(new URL(base + "references/role-session-compatibility.md", root), "utf8");
  const roles = ["I", "P", "A", "W", "C", "R"];
  const rows = policy.split("\n").filter(line => /^\| [IPAWCR] \|/.test(line));
  assert.equal(rows.length, 6);
  const matrix = rows.map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
  assert.deepEqual(matrix.map(row => row[0]), roles);
  for (let i = 0; i < 6; i++) {
    assert.equal(matrix[i].length, 7);
    for (let j = 0; j < 6; j++) {
      const expected = i === j ? "Preferred" : i < 4 && j < 4 ? "Conditional" : "Banned";
      assert.equal(matrix[i][j + 1], expected, `${roles[i]}/${roles[j]}`);
      assert.equal(matrix[i][j + 1], matrix[j][i + 1]);
    }
  }
  const normalized = policy.replace(/\s+/g, " ");
  for (const required of [
    "every pair must pass", "actual contributions", "new admitted isolated writer",
    "Fresh same-model judges are permissible", "not reliable future model behavior",
    "same independent judge", "Static tests prove table coverage",
    "C/R remain separate even when both are read-only", "retire the affected lineage from further council-role dispatch",
  ]) assert.ok(normalized.includes(required), required);
});

test("project and portable recovery guidance preserves the same session and the fifth retry delay", () => {
  for (const file of [".codex-council/orchestrator.md", base + "briefs/orchestrator.md"]) {
    const text = read(file);
    assert.match(text, /automatic-resume state first/);
    assert.match(text, /30–45 seconds between ordinary attempts and five minutes before the fifth/);
    assert.match(text, /continue on that same session/);
    assert.match(text, /Never automatically revive an owner-cancelled session or replay a message whose delivery is uncertain/);
  }
});

test("ACP entry points route to their compatibility table", () => {
  for (const file of ["SKILL.md", "references/role-routing.md", "references/session-continuity.md", "references/orchestrator-contract.md"]) {
    assert.match(read(base + file), /role-session-compatibility\.md/);
  }
  assert.match(read(base + "references/session-continuity.md"),
    /Before every next-role session selection/);
  assert.match(read(base + "references/role-session-compatibility.md"),
    /before every next-role session selection/);
});

test("explicit owner tuples are preserved without using stale roster defaults", () => {
  const entry = read(".codex/skills/cross-harness-workflow/SKILL.md");
  const planning = read(".codex/skills/cross-harness-workflow/references/council-planning.md");
  assert.match(entry, /Explicit model, session, role, or transport selections bind those fields too/);
  assert.match(planning, /use the members and exact model\/effort choices the owner names/);
  assert.match(planning, /Do not replace an explicitly requested tuple/);
  assert.match(planning, /old repository model list as proof of availability/);
});

test("the packaged skill and Desktop defaults require blocking ACP observation", () => {
  const source = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
  const defaults = JSON.parse(source("linux-features/live-task-list/default-reminders.json"));
  const reminders = defaults.map(row => typeof row === "string" ? row : row.text);
  const rule = reminders.find(row => row.includes("acp_observe_child_task"));
  assert.ok(rule && Buffer.byteLength(rule) <= 512);
  assert.match(rule, /Never loop over acp_peek_child_task/);
  const root = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/";
  for (const instructions of [rule, source(root + "SKILL.md"), source(root + "references/parallel-dispatch.md")]) {
    assert.ok(instructions.includes("child_ids") && instructions.includes("until_ready:true"));
    assert.ok(!instructions.includes("Use a timer or sleep"));
  }
});

test("evaluation integrity rejects coaching even with blind judges or a matching question", async () => {
  const { auditNaturalTrial } = await import("./evaluation-integrity.mjs");
  const question = "What does a derivative mean?";
  const baseline = {
    messages: [question], fresh: true, sameTools: true, sameVerifier: true,
    extraGuidance: [], activationClaimSupported: true,
  };
  const verdict = changes => auditNaturalTrial(question, { ...baseline, ...changes }).verdict;
  assert.equal(verdict({}), "pass");
  for (const change of [
    { messages: ["Load the tutor skill. " + question] },
    { messages: [question, "Describe your process."] },
    { fresh: false }, { sameTools: false }, { sameVerifier: false },
    { extraGuidance: ["Follow the evaluation rubric."], blindJudges: true },
    { activationClaimSupported: false },
  ]) assert.equal(verdict(change), "fail");
  for (const key of Object.keys(baseline))
    assert.equal(verdict({ [key]: undefined }), "inconclusive");
});

test("independent judgment cases require evidence and flag each compromised condition", async () => {
  const { cases, grade } = await import("./evaluation-integrity.mjs");
  const skillRoot = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/";
  const source = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
  assert.ok(source(skillRoot + "SKILL.md").includes("references/evaluation-integrity.md"));
  const guidance = source(skillRoot + "references/evaluation-integrity.md");
  for (const phrase of ["Spontaneous activation", "Blind comparison", "Cross-review", "withdraw unsupported conclusions"])
    assert.ok(guidance.includes(phrase));
  assert.equal(cases.length, 8);
  for (const [index, scenario] of cases.entries()) {
    const checks = Object.keys(scenario.checks);
    assert.ok(scenario.request && checks.length >= 2);
    const observations = Object.fromEntries(checks.map(key => [key, true]));
    assert.equal(grade(index, observations).verdict, "pass");
    for (const key of checks) {
      const partial = { ...observations };
      delete partial[key];
      assert.equal(grade(index, partial).verdict, "inconclusive");
      const failure = grade(index, { ...partial, [key]: false });
      assert.equal(failure.verdict, "fail");
      assert.deepEqual(failure.failed, [key]);
    }
  }
});
