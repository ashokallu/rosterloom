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

Apply these instructions in order. Load each required section before its
action and retain it while current.

With or without ACP, preserve the owner's requirements and chosen examples.
Read [independent judgment and evaluation](references/evaluation-integrity.md)
before scoping a comparison, briefing independent work, changing owner-selected
material, recommending a significant change or responding to a disputed result.
For natural-use tests, keep the experimental brief outside the subject's chat.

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
require an explicit request outside a substantial review. During a substantial
review, use a small team only when the active runtime permits it and the
independent evidence justifies the token cost.

For an explicitly requested ACP task, discover the available `acp_*` tools and
read `acp_get_turn_grant`. Use the tool descriptions and returned grant to send,
observe, read, resume or cancel the selected sessions. Do not search Desktop's
implementation to learn how to call its tools; inspect source only when the
owner asks to investigate the integration or a concrete failure requires it.
For a selected tuple outside all active roles, use the same ACP round-plan
approval rule as for role work. Use the selected access with a neutral
assignment label and omit the role fields and role brief.
No-project and unassigned work use the granted routes and the same plan
approval policy without project council files. For an entirely unassigned
task, skip role routing unless the user asks for it.
A zero-seat council does not block Main's ordinary work.
For a session lifecycle or timing task, use the current grant and tool results;
a checkout revision or source inventory is not needed unless the owner asks
for source-bound evidence or the actual task depends on it.

### Choose reasoning effort for the task

The selected effort is the starting default. For an eligible ACP agent, the
orchestrator may choose a different effort for the first prompt. Read the exact
choice's `allowedReasoningEfforts` from the current grant and use an effort
the session advertises. Follow any effort the owner explicitly requests. For
routine checks, use the lowest allowed effort that fits the task. Raise it for
work that needs deeper investigation or independent review.

- **Start a session.** Use `model_id` and `effort_id` to identify the owner's
  selected choice. Pass `session_effort_id` to apply a different allowed effort
  before the first prompt. For a choice selected at `high` that allows
  `medium`, send `effort_id: "high", session_effort_id: "medium"`.
- **Continue a session.** When the previous prompt has settled and the queue
  is clear, send `child_id` with `session_effort_id` and the follow-up. Reuse the
  same session when only its reasoning effort needs to change. Normally,
  omitting the override uses the selected starting effort.
- **Resume without a prompt.** Use `resume_child_id` and omit `message` or pass
  `""`. Add `session_effort_id` only to set an allowed effort on the saved
  session. Omit `completion`, `intent_id` and `write_scope`; nothing is sent, so
  there is no prompt receipt to wait for. Send the follow-up separately with
  `child_id`. A writable send always settles, even if it names `dispatch`. A confirmed
  resume choice carries into its next prompt while the grant and binding are
  current.

Verify the host's observed effort on the exact session before treating the
change as applied. If the tool reports an unsupported value, a busy session,
or unconfirmed delivery, reconcile that attempt before another send. Keep the
same model, access, and workspace grant when changing effort.

### Send and observe

For a simple unassigned batch, read the grant once for the current turn and
selection. The host revalidates it on every send; reread it when the turn or
selection changes, or when a refusal calls for it. Do not read project council
files, role briefs, repository workflows or parallel-round references for this
case. Prepare the shared assignment once. To start independent read-only
sessions concurrently, send each from its own early-yield `functions.exec`
cell with `completion: "dispatch"` and a different `intent_id`. Start the next
as soon as the prior cell yields. A minimal cell, after storing the shared
prompt, is:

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

Use a separate key and intent for each tuple. Keep each receipt for follow-up.
When a send returns a nonterminal receipt, including a `settled` request that
reports session `running` without a terminal prompt, switch from the send cell
to `acp_observe_child_task` for
the exact child. A completed send cell reports the tool return. It does not
subscribe to ACP completion. Keep the child and prompt identity from the
receipt, then follow the [completion decision table](references/parallel-dispatch.md#choose-the-wait-by-what-is-pending).
Before waiting, check the current prompt outcome. A failed or cancelled prompt
needs attention even when its session remains open; do not report it as working
or keep it in the ready-wait set. Read its result once. For a failed turn, use
[same-session recovery](references/outage-recovery.md#failed-turn-in-an-available-session).
For recent conversation messages, request `history_view: "messages"` with the
needed `history_limit` and optional `message_actor`. Set `max_reply_bytes` to
the amount needed for a complete reply or artifact; above that bound a complete
read exports `export.artifact.path`, a host-chosen file to read once with its
bytes and SHA-256 instead of paging. Do not scan history one event per tool
call.
For one or more working children, call `acp_observe_child_task` once with their
`child_ids` and `until_ready:true`, omitting `wait_seconds` to use the selected models' wait policy. It returns when any one
is ready: its row names the exact prompt identity, final byte size and checkout
verdict; read that child's complete reply immediately, then wait again on the
remaining IDs. Use a one-element list for a single pending child.
Never poll with `acp_peek_child_task`, reads, lists or short observations,
including in a timer, script or background loop. Reserve targeted checks for
startup or delivery problems, attention signals or owner requests.
Process proven ready rows even when the group
also returns retryable `STORE_BUSY` member errors. If the group call fails
before returning any rows, keep every child pending. After the original
wait releases its slots and contention clears, reconcile the exact unresolved
children with individual reads or observations. Do not repeat a send when
delivery is uncertain.
When an exec cell yields while the host wait is still running, keep that same
cell and use bounded wait calls of at most 60 seconds; do not replace the host
wait with repeated short observations. Marked slow models use a longer host
window, but completion still wakes the wait immediately. When another
agent is already running the candidate's full tests, ask reviewers to focus on
code and targeted tests, then share the full-test results when available.
Keep the task active until all required replies are read and their work is
integrated or a real blocker is established. A user's status question calls for
a brief progress update, then continued work; it does not hand the task back.
If a wait times out, continue waiting on the remaining children rather than
calling them failed or asking the user to resume the task.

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
takes precedence over capacity preferences when the host permits it.
For capacity preferences, approval, same-session refresh and
receipt compatibility, read
[dispatch and acceptance](references/dispatch-and-acceptance.md).

When an owner attaches images relevant to delegated work, send the actual
images to each ACP session that needs them. Follow the
[image evidence handoff](references/dispatch-and-acceptance.md#image-evidence-handoff)
and verify access before relying on the session's visual judgment.

## Context budget

Use the current-chat task list and bounded memory tools when available; record
owners and reported work locations without treating them as verified proof.
Load active sections and only the selected role's brief;
never the entire reference tree or all six briefs. Keep normalized config/overrides,
instruction identity, active constraints and unfinished obligations in existing
task records. Hash equality alone cannot replace lost instructions; reload missing
or changed constraints and refresh live grants, runtime readiness, source and health
separately. See the [context budget](references/context-budget.md) for large
evidence, portable memory access and recovery.

Keep assignments concise: state the task, relevant scope and expected result.
The ACP host supplies project context; do not repeat standard checkout,
instruction-file or skill-discovery lists, or ask agents to inventory what they
read unless the task specifically requires it.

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
when ACP work is selected, including projects without local council files.
For role-assigned council work, load [project routes and prompt packets](references/round-execution.md#project-council-routes).
When a role depends on an investigation, follow the
[investigator report handoff](references/round-execution.md#investigator-report-handoff).
On a fresh role-assigned send, the host directs the agent to read the matching
role brief in its assigned checkout before starting. The host supplies the path. Follow-ups
to the same session carry the new task and its constraints. Reference any
additional supporting files the role needs to read.
If the host reports the brief is unavailable, fix the brief or reassign within
the grant. Every ACP prompt is owner-visible Markdown. Configuration grants no
effects.

Keep assignments direct: state the task, relevant inputs and revision, desired
output, and necessary constraints. Omit other agents, worktrees, process
history, and the coordinator's conclusions unless the task depends on them.
For an independent investigation or review, ask for observations and evidence
without suggesting an outcome. Preserve context required for access, safety,
or the owner's explicit instructions.

## Required Council Checkpoints

When the owner or applicable project workflow requires a staged round packet,
load [required checkpoints](references/round-execution.md#required-council-checkpoints).
For such packets, use `--require-ready` before closing or integrating.
Preserve exact dependencies and independent verdicts. Source/tests, packaging,
installation and live proof stay separate.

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
catalog drift, call `acp_refresh_agent_models` for the affected agent.
This applies to every role and unassigned agent. Skip automatic refresh
on healthy requests and unrelated errors. This sends no child prompt. A ready
result means an approved choice can launch on the verified current runtime
with its original model, effort, access, and target. Check the exact choice's
result when the agent has several selections. Resolve an uncertain prior send
before retrying it, even after a successful refresh.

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
