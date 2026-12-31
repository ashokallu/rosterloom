---
name: acp-client-orchestration
description: Use before routing or editing a task when ACP grant tools are available; coordinate selected councils with exact grants and role-aware reuse.
---

# ACP Client Orchestration

## First: Request Plane

ACP council is optional and specific to Codex Desktop. Setup or saved
configuration alone does not select a council. Codex CLI and runtimes without
ACP use ordinary workflows. A user-selected council expresses owner intent to
use the appropriate enabled roles. `orchestrationPolicy.autoApprovePlans`
controls how the plan is approved.

Apply these instructions in order. Load each required section before its action
and retain it while current.

With or without ACP, preserve the owner's requirements and chosen examples.
Read [independent judgment and evaluation](references/evaluation-integrity.md)
before scoping a comparison, briefing independent work, changing owner-selected
material, recommending a significant change or responding to a disputed result.
For natural-use tests, keep the experimental brief out of the subject's chat.

1. On every message, call `desktop_reminders_read` first when available.
   Follow the [request plane](references/request-plane.md) for authority,
   acknowledgment and steering. Read all pages before acting.
2. Read `desktop_task_list_read` and the current ACP grant. Apply
   [routing before delegation](references/before-delegation.md) before
   choosing Main or a session. Verify current access and approval.
3. For default reminder setup or recovery use
   [default reminders](references/default-reminders.md).
4. Apply [request routing](references/request-routing.md) before substantive
   work. Use `desktop_task_list_update` for each state change. Check usage,
   exact session eligibility and the assignment before every send.

## Direct ACP Calls

Native child tasks and child threads stay on the native task plane.
An ACP session cannot create a visible native child task. Internal subagents
require an explicit request, except that a substantial review may use a small
team when the active runtime permits it and the independent evidence justifies
the token cost.

For an explicitly requested ACP task, discover the `acp_*` tools and read
`acp_get_turn_grant`. Use the tool descriptions and grant to send, observe,
read, resume or cancel the selected sessions. Inspect Desktop's source only
when the owner asks to investigate the integration or a concrete failure
requires it, never to learn how to call its tools. For a selected tuple outside
all active roles, use the same ACP round-plan approval rule as for role work,
the selected access and a neutral assignment label; omit the role fields and
role brief. No-project and unassigned work use the granted routes and the same
plan approval policy without project council files. For an entirely unassigned
task, skip role routing unless the user asks for it. A zero-seat council does
not block Main's ordinary work.

### Choose reasoning effort for the task

The selected effort is the starting default. For an eligible ACP agent, you may
choose a different effort for the first prompt from the exact choice's
`allowedReasoningEfforts` in the current grant, if the session advertises it.
Follow any effort the owner explicitly requests. Use the lowest allowed effort
that fits routine checks; raise it for deeper investigation or independent
review.

- **Start a session.** `model_id` and `effort_id` identify the owner's selected
  choice; `session_effort_id` applies a different allowed effort before the
  first prompt. For a choice selected at `high` that allows `medium`, send
  `effort_id: "high", session_effort_id: "medium"`.
- **Continue a session.** When the previous prompt has settled and the queue
  is clear, send `child_id` with `session_effort_id` and the follow-up. Reuse the
  same session when only its effort changes. Omitting the override normally uses
  the selected starting effort.
- **Resume without a prompt.** Use `resume_child_id` and omit `message` or pass
  `""`. Add `session_effort_id` only to set an allowed effort on the saved
  session. Omit `completion`, `intent_id` and `write_scope`; nothing is sent, so
  there is no prompt receipt to wait for. Send the follow-up separately with
  `child_id`. A confirmed resume choice carries into its next prompt while the
  grant and binding are current.
- **Read a writable receipt.** `dispatch` is handled as `settled`, but a scope
  replacement accepts only `settled`. An `accepted` receipt can return before
  the work finishes; observe that exact prompt until it settles before dependent
  work.

Verify the host's observed effort on the exact session before relying on it.
After an unsupported value, busy session or unconfirmed delivery, reconcile that
attempt before another send. Changing effort keeps the same model, access and
workspace grant.

### Send and observe

For a simple unassigned batch, read the grant once for the current turn and
selection. The host revalidates it on every send; reread it when the turn or
selection changes or a refusal calls for it. Skip project council files, role
briefs, repository workflows and parallel-round references not linked here.
Prepare the shared assignment once. To start independent read-only sessions
concurrently, send each from its own early-yield `functions.exec` cell with
`completion: "dispatch"` and a different `intent_id`. Start the next as soon as
the prior cell yields. A minimal cell, after storing the shared prompt, is:

```js
// @exec: {"yield_time_ms":1000,"max_output_tokens":300}
const receipt = await tools.mcp__codex_app__acp_send_child_task({
  agent_kind: "<selected agent>", model_id: "<selected model>", effort_id: "<selected effort>",
  target_mode: "read-only", completion: "dispatch",
  intent_id: "acp_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2),
  purpose_label: "<neutral purpose>", message: load("shared-prompt")
});
store("dispatch-1", receipt); text("Dispatch receipt stored");
```

Use a separate key and intent for each tuple and keep each receipt. When a
receipt is nonterminal, including a `settled` request that reports session
`running` without a terminal prompt, switch from the send cell to
`acp_observe_child_task` for the exact child. A completed send cell does not
subscribe to ACP completion. Keep the child and prompt identity from the
receipt, then follow the [completion decision
table](references/parallel-dispatch.md#choose-the-wait-by-what-is-pending).
Before waiting, check the current prompt outcome. A failed or cancelled prompt
needs attention even if its session is open: read its result once, and do not
report it as working or keep it in the ready-wait set. For a failed turn, use
[same-session
recovery](references/outage-recovery.md#failed-turn-in-an-available-session).
For message history and complete or oversized replies, follow [reading
replies](references/parallel-dispatch.md#read-replies-and-history). For one or
more working children, call `acp_observe_child_task` once with their
`child_ids` and `until_ready:true`, omitting `wait_seconds` to use the selected
models' wait policy. It returns when any one is ready: its row names the exact
prompt identity, final byte size and checkout verdict; read that child's
complete reply immediately, then wait again on the remaining IDs. Use a list
even for one child. If the exec cell yields, keep waiting on that same cell.
Never poll with `acp_peek_child_task`, reads, lists or short observations,
including in a timer, script or background loop. Reserve targeted checks for
startup or delivery problems, attention signals or owner requests. Process
proven ready rows even when the group also returns retryable `STORE_BUSY`
errors. For those errors, a failed group call, a yielded wait or a slow model,
follow the decision table. Keep the task active until all required replies are
read and their work is integrated or a real blocker is established. Answer a
status question briefly, then continue; it does not hand the task back. A wait
timeout is not a failure: keep waiting on the remaining children without asking
the user to resume.

For example, after storing the pending IDs as `pending-children`:

```js
// @exec: {"yield_time_ms":1000,"max_output_tokens":300}
const result = await tools.mcp__codex_app__acp_observe_child_task({
  child_ids: load("pending-children"), until_ready: true
});
store("ready-batch", result);
let data = result.structuredContent;
if (!data) try { data = JSON.parse(result.content.find(part => part.type === "text").text); } catch {}
notify(JSON.stringify({ wakeReason: data?.wakeReason ?? "unknown",
  ready: (data?.observations ?? []).map(({ agentKind, ready, wakeReason }) => ({ agentKind, ready, wakeReason })) }));
```

Use the original intent and receipt to reconcile delivery; do not replay an
uncertain send. An explicit owner instruction to fan out independent sessions
overrides capacity preferences when the host permits it. For capacity,
approval, same-session refresh, receipt compatibility, and lifecycle or timing
tasks, read [dispatch and acceptance](references/dispatch-and-acceptance.md).

Send images the owner attaches to each ACP session that needs them. Follow the
[image evidence handoff](references/dispatch-and-acceptance.md#image-evidence-handoff)
and verify access before relying on visual judgment.

## Context budget

Use the current-chat task list and bounded memory tools when available; record
owners and reported work locations without treating them as verified proof.
Load active sections and only the selected role's brief;
never the entire reference tree or all six briefs. Keep normalized
config/overrides, instruction identity, active constraints and open obligations
in task records.
Hash equality alone cannot replace lost instructions; reload missing or changed
constraints and refresh live grants, runtime readiness, source and health
separately. See the [context budget](references/context-budget.md) for large
evidence, portable memory access and recovery.

Keep assignments direct and concise: state the task, relevant scope, inputs and
revision, the expected output and necessary constraints. Omit other agents,
worktrees, process history, and the coordinator's conclusions unless the task
depends on them. The ACP host supplies project context; unless the task
requires it, do not repeat standard checkout, instruction-file or
skill-discovery lists or ask agents to inventory what they read. For an
independent investigation or review, ask for observations and evidence without
suggesting an outcome. Preserve context needed for access, safety or explicit
owner instructions.

## Role-Assigned Council Work

For selected council roles, Main Codex checks the project's
`.codex-council/roles/orchestrator.md` (or `.codex-council/orchestrator.md` for a flat council). Read the sections applicable to the current
task; use the [project Main policy](references/orchestrator-contract.md#project-main-policy).
Apply the [role/session compatibility table](references/role-session-compatibility.md)
before reusing a role session. Read-only grants cannot implement edits. Follow
the [role-assigned workflow](references/role-assigned-workflow.md) for role
routing, plan approval and selected project instructions. Unassigned direct
work does not load that workflow.

A selected council with `orchestrationPolicy.autoApprovePlans: true` proceeds as
council work; choose fitting enabled roles rather than treating every selected
candidate as mandatory. When automatic approval is off, post the exact,
standalone `ACP round plan` and use the existing `request_user_decision`
structured decision bound to the plan's digest, decision ID and version. Use
the [literal plan template and assigned-seat preflight](references/role-assigned-workflow.md#approval-plan-format)
before displaying the plan or asking for approval. Make
its prompt explicit: `Approve` uses the council and authorizes that exact plan;
`Decline` explicitly assigns the scoped work to Main without dispatching ACP; and
`Give feedback` is **Revise**, where the owner supplies the requested changes.
Revise the plan using that input and ask again. Feedback, silence, dismissal
and timeout are not approval or a direct-work choice; neither are missing tools
or uncertain delivery. Hold dispatch or
reconcile instead of inferring a choice. An approved exact plan covers its
bounded calls without repeated approval; material changes require a new plan
and decision.

## Project Council Routes

Apply the packaged [council routing contract](references/council-routing.md)
when ACP work is selected, including projects without local council files. For
role-assigned council work, load [project routes and prompt
packets](references/round-execution.md#project-council-routes). When a role
depends on an investigation, follow the [investigator report
handoff](references/round-execution.md#investigator-report-handoff). On a fresh
role-assigned send, the host directs the agent to read the matching role brief
in its assigned checkout before starting. The host supplies the path.
Follow-ups to the same session carry the new task and constraints. Reference
any additional files the role needs. If the host reports the brief is
unavailable, fix the brief or reassign within the grant. Every ACP prompt is
owner-visible Markdown. Configuration grants no effects.

## Required Council Checkpoints

When the owner or applicable project workflow requires a staged round packet,
load [required checkpoints](references/round-execution.md#required-council-checkpoints).
For such packets, use `--require-ready` before closing or integrating.
Preserve exact dependencies and independent verdicts. Keep source/tests,
packaging, installation and live proof separate.

## Classify Each Phase Before Acting

When the owner or applicable task workflow requires a classification receipt,
use the [receipt schema](references/council-loop.md#phase-classification-receipts).
Honor an explicit request to omit receipts. Receipts grant no authority.

## Dispatch, Observe, And Join

Follow the [dispatch and join procedure](references/round-execution.md#dispatch-observe-and-join).
For a continuing assignment, check [Workhorse reuse and handoffs](references/workhorse-reuse-and-handoffs.md).
For a confirmed unusable session, verify [cleanup authority](references/outage-recovery.md#owner-authorized-failed-session-cleanup)
before cancellation.

Retry the same intent only after confirmed non-dispatch and only if
the host permits reuse. For `newIntentIdRequired: true`, apply the
[busy refusal checks](references/parallel-dispatch.md#recover-an-uncertain-send).

Only when a launch, follow-up or resume error indicates runtime or model
catalog drift, call `acp_refresh_agent_models` for the affected agent, with or
without a role. It sends no child prompt. Do not refresh automatically on healthy
requests or unrelated errors. A ready result means an approved choice can launch
on the verified current runtime with its original model, effort, access and
target; with several selections, check the exact choice's result. Resolve an
uncertain prior send before retrying it, even after a successful refresh.

Before launch, reuse, handoff or assignment, apply the corresponding
[child lifecycle instructions](references/child-lifecycle.md).
Track each assignment and never end while required replies remain pending.

## Routing Pointers

- When writes depend on project inputs or coordinated ownership, use [target preflight](references/authority-and-targets.md#write-target-preflight-before-session-creation).
- Before a role reads an existing report or document, choose a supported handoff route with [existing-file handoffs](references/authority-and-targets.md#existing-file-handoffs-and-route-selection).
- For failed turns, refused reuse, or blocked evidence delivery, load [recovery](references/outage-recovery.md#classify-the-interruption).
- For complex or role-assigned batches, use [parallel dispatch](references/parallel-dispatch.md).
- Load [Workhorse owner recovery](references/workhorse-recovery.md) before replacing a stopped or failing Workhorse writer.
- See [setup](references/council-setup.md) and [selection](references/round-execution.md#selection-is-not-assignment).
