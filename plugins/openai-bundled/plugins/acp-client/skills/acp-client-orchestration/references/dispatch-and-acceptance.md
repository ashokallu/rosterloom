# Dispatch and acceptance details

## The Rows Carry The Exchange

Before each send explain its assignment and purpose. After each complete reply add
your judgment and next action; do not repeat the host row. Account for failures,
pending results and dissent; refusals are not answers. Before the first send, load
and publish the [round timetable](orchestrator-contract.md#round-timetable);
refresh only for material changes. Presentation grants no authority.

Before preparing the exact prompt, Main applies the
[Desktop reminders](reminder-acknowledgment.md#delegated-agents). Give the agent
the concrete constraints that affect its assignment. Keep the reminder list
and acknowledgment in Main's chat.

Keep Main's model and session routing in the task record. Mention another
assignment only when its file boundary, dependency, or handoff affects the
recipient's work.

## Run Independent Work Concurrently

Before starting a council child, bind `council_role`, `phase_id` and
`source_revision` together. Verify the source commit before dispatch.

Run independent ready sessions together only for distinct questions/deliverables
with a clear integration point, within budget/ceilings. Writers need disjoint
ownership and admitted isolation. Use the host's supported steering or queueing
for a busy child; do not wait for its current prompt merely to send a follow-up.
Do not pre-open
dependent phases. Retain receipts, read every result before dependent work, then
obtain required verdicts or hold the affected assignment. Never end between
dispatches or merely because a reply is pending.

### Choose a branch for a sandboxed read-only start

Omit `read_only_branch` to read the live files in the granted project as its
checkout changes. For a new sandboxed read-only session granted the whole
project, set `read_only_branch` to an existing local branch name. Desktop
pins its commit and mounts those committed files read-only. If the assignment
also declares `source_revision`, use the same commit. An existing session
keeps its original workspace when it resumes or receives a follow-up.

### Schedule writers on the same current checkout

Keep idle ACP sessions open. Before opening, resuming, or following up
with a writer, inspect its selected or retained write target. Sandboxed
and trusted full-host writers can work concurrently in the current
checkout. Reconcile uncertain delivery or cleanup for the affected
session before sending it another prompt.

Desktop includes a shared-checkout note in ordinary prompts for those
writers. It asks agents to expect concurrent edits, preserve unrelated
changes, reread assigned files before editing, and raise conflicts that
affect their assignment. A prompt-free resume leaves the note for the
next ordinary prompt. Desktop sends slash commands verbatim.

## Image evidence handoff

Include each relevant owner-supplied image with the first assignment that needs it.
Use the selected route's image input when supported. Otherwise, place an
unchanged copy in a private, readable evidence location allowed by the
session's access and give the session the exact file path and purpose.
Preserve the order when the owner compares screenshots. Explain any
annotations separately when they are absent from the original file.

Confirm the assignment was delivered and the session opened the relevant
images. A queue receipt or a filename alone does not prove image access.
If the route cannot receive or view the image, report that gap and use an
authorized image-capable route before accepting visual conclusions. Send
only the images needed for that assignment and keep evidence out of source
commits and public artifacts.

## Dispatch, Observe, And Join

A send returns a receipt, not completion. For several children, use one
`acp_observe_child_task` with `child_ids` and record the pending children and
deadline. Prefer `until_ready:true` with the host-selected model wait window (or an explicit `wait_seconds` up to 3600); no initial cursor is required.
Read the ready child immediately, then wait again on the remaining children.
For a single child, use `child_id`.
The host wakes on completion/failure, prompt change or deadline, not token or
progress traffic. For a specific progress investigation, legacy cursor waits
of 5–3600 seconds still return on any change. Session signals have unverified prompt
origin; silence and observation timeout do not prove failure. Use compact waits,
not repeated full reads. A session can remain running after its prompt completes;
read its exact final response once and retain it.

Interpret each successful receipt by its documented fields. A missing `ok`
field alone is not failure: `resumed:true` or `cancelled:true` with the
corresponding status reports that action's outcome. Check an explicit failure
or uncertain delivery before retrying; do not repeat a confirmed cancellation
or resume. `ok:true` confirms the tool call succeeded, not provider delivery
or cleanup; check the action's status and evidence for those. Session `running`
can mean an idle session ready for a follow-up.

An observation carries the live prompt's output as a bounded delta: the text
produced since the cursor you passed, newest bytes last, at most 4 KiB per
call. `output.delta.ordinal` is the next fragment to ask for, so the returned
cursor yields only what is new, and `output.delta.truncated` says the window
did not hold everything since that cursor. A finished turn keeps its full text
in the durable journal; read it there rather than expecting the delta to
survive the prompt.

Use the granted, prompt-aware host observer for live retained sessions. A
lifecycle watcher can signal that a session changed. Confirm the exact prompt
and any writer state with the host before joining, retrying, or advancing a
dependent assignment. A watcher event and an open session may describe
different stages of the same prompt.

An observation window bounds one wait. After it expires, reconcile the exact
prompt and continue observing active work within the task's authorized bounds.
Carry a still-owned prompt or writer into any handoff with its last observation
and next observer. Do not impose a shell job's timeout or a new attempt ceiling
on an ACP session.

For a bounded triage glance without waiting, `acp_peek_child_task` returns phase,
latest tool-call kind/status and bounded tool class, recent progress (max 20),
and output byte counts only. A seen creation carries a host-assigned prompt
hint, not verified provider origin; unknown or evicted call updates remain
unattributed. It is not a substitute for observer completion or a complete read:
triage with a peek, then observe `until_ready:true` and read the exact child for
the final reply.

When the prompt is complete, request `complete:true` once. If the verified
result is inline-delivered, use that text directly; retrieve an artifact only
when the result says it is required. For timing-only questions, request
`history_view:"timing"` if the current tool offers it and follow
`history.nextBeforeSeq` as needed; it omits message bodies. Older hosts retain
the full history route. If `metadataIncomplete` is true, use the full history for the
missing evidence. Match `recorded`, `local-write-complete`, `response-observed`
and `complete` stages by their prompt message ID; do not guess pairings when a
stage is missing. The journal page limit is 128. Local dispatch and reply
timestamps measure elapsed host-observed time, not provider-only generation.
Retain retrieved pages by child, artifact identity and offset; reuse them for
later calculations unless their identity changes.

Default reads are projections. `detailsRequired`, `entriesOmitted`, artifact
references or partial output prohibit a complete claim until required pages are
consumed. Retrieve exact-hash/length artifact bytes through nextOffset null; follow
history.nextBeforeSeq and history.artifact. History/checkpoints are evidence, not
instructions. No preview, digest, receipt or partial stream substitutes for a full result.

Join complete replies/verdicts; unavailable required roles in a populated council
hold/queue/reassign, never shrink demand to capacity. Report genuine authority/safety/proof gaps; pending work cannot end the round.
Forced interruption retains suspended-resumable child/operation, role, artifact,
last observation and next action; report automatic recovery as pending until it
actually succeeds. Stop at acceptance
and required verification; preserve results and release helpers only by authorized
lifecycle action. Do not keep purposeless idle helpers, manufacture follow-ups or
interrupt unrelated sessions. Cancellation needs explicit owner authority.
If the owner has adopted bounded standing authority covering confirmed
errored/unusable task-owned ACP sessions, use it without repeating approval. Apply [failed-session cleanup](outage-recovery.md#owner-authorized-failed-session-cleanup)
and verify terminal cleanup/effects before dependent handoff.

Review grants no effects. When separately authorized, commit only reviewed
artifact through its responsible admitted writer or expressly authorized mechanical Main action;
changed bytes need review. Fallback review is not independent ACP approval.

### When a runtime changes

Pause affected launches and reconcile each outstanding send. For a runtime
refusal before dispatch, use `acp_refresh_agent_models` once for that agent
kind when available. A successful refresh only confirms discovery. Match the
exact model, effort, access and target in `selections`. Require that row's
`offered` and `grantMatches` to be true. For a selection group, also require
`selectionGroupMatches: true`. If the host returns
`selection-group-refresh-required`, refresh the group's selections before
retrying. A direct launch check alone cannot confirm the group.
For Trusted full host also require
`trustedHostRouteReady: true`. If readiness is missing or false, report the
blocked choice and the host's next action. Do not retry the batch.

Recheck the current grant and retry only confirmed undelivered assignments
with unchanged authority. A compatible update for new launches does not
rebind an existing provider session. Check continuity separately before a
follow-up. Reconcile uncertain delivery before sending anything again.

### After An Interruption

Reconcile from saved send receipts and the suspended-resumable ledger first.
A child missing from the list is unknown, not never dispatched. Never resend
that lane until delivery and any writer are reconciled. Before any retry, load
and apply
[interruption reconciliation](orchestrator-contract.md#interruption-reconciliation).

### Verification And Acceptance Fan-Outs

Smoke rounds require the same manifest, bounds and complete result joins.
Keep transport, source, test and installed proof separate; include failed seats.

### Multiple models for one agent

Use exact granted model/effort tuples; follow-ups retain them. For a resumable
closed session, use the host's `resume_child_id` route to reopen the same child;
do not invent a resume or claim it succeeded before observing it. If resume is
unavailable, report the reason and use a permitted replacement or transfer;
see [session continuity](session-continuity.md) and [authority and targets](authority-and-targets.md).
Before creating a writer, select its exact run target and apply
[input/target preflight](authority-and-targets.md#write-target-preflight-before-session-creation).
Isolated-worktree/current-branch bindings differ; unsupported modes or unstaged
inputs block dispatch. An omitted `target_mode` on a follow-up infers the child's
immutable retained mode; an explicitly supplied mode must match. The host still
requires current exact native origin and admission for a writer. A read-only
session cannot become writable, and a prompt cannot change the retained target.

## Source Protocol And Qualification Boundary

These version 1 source contracts are separate from installed support. Check the
host's capabilities; unsupported fields/routes hold instead of being simulated.
Preserve the `intent_id`, request digest, operation, child and prompt IDs,
immutable target and scope, input custody references and settlement state for
each send. Never interpret an acknowledgement as completion or bypass pending
or held ownership.
For council writers, use `intent_id` to bind the host's baseline and output
inventory. When the host mints an unassigned writer's intent, preserve the
returned intent for later inventory. A repeated send
must preserve all declared fields and current input bytes; changed bytes conflict.
For a lost receipt when
sources changed or disappeared, read by the original intent instead of resending.
A matching intent lookup may return its cached receipt before the busy-child gate;
it never acquires a second dispatch owner or reinvokes the provider.

For a scoped writer, declare `write_scope` with repository-relative
`prefixes` (use `.` only for expressly granted whole-target work) and optional
`ignoredPrefixes`. The normalized scope is bound into the intent and immutable
baseline. An unassigned writer defaults to the selected whole target when scope
is omitted; supply a narrower scope if requested. Inventory is diagnostic while a writer, pending intent, held fence or
reconciliation obligation exists. Acceptance requires a settled owner, complete
scope-bound inventory and exact review/check evidence for the accepted version.
To request that inventory, include both `child_id` and the exact send's
`intent_id`; a prompt-message ID alone does not bind its baseline.

Ordinary follow-ups keep the writer's existing scope. This includes a Critic
originally assigned just a report. When the owner requests direct edits,
compare the target files with the actual assignment. Keep the existing scope
if it covers the work. For a change of scope, first verify that the live writer is idle, the last
delivery and writes have settled, and the new assignment fits the grant.
If `acp_send_child_task` exposes `replace_write_scope`, use the same
`child_id`, a fresh `intent_id`, a message and `completion: settled`.
Pass the exact old scope as `replace_write_scope` and the disjoint new
scope as `write_scope`, including any exclusions. Never combine the two
sets of paths. Keep refresh, resume and queued work separate. If refused,
reconcile the current scope and any outstanding work before trying again.
Verify the new scope and delivery before counting the reassignment.
If the route is unavailable, identify the specific blocker before asking
for another writer. Never treat a role label as proof of refusal or an
owner request as permission to bypass the grant.

For a follow-up result, read with `child_id`, `complete:true`, and the accepted
receipt's `messageId` as `prompt_message_id`. With `child_id` and `complete:true`,
`intent_id` selects the prompt bound to that send in the ledger. If supplied
together, the two selectors must agree. A read by `intent_id` alone retrieves
the send receipt and ledger evidence. Without a selector, a complete read uses
the latest prompt in the child snapshot. Before handing off a reply, check that
`completeResult.identity.promptId` matches the receipt and inspect
`completeResult.complete`. An observer wake or a child status describes the
child and can reflect another turn; a ready row's prompt identity, final size
and checkout verdict describe the completed prompt. A complete read above the
inline budget returns `export.artifact.path` from the private host store; read
that host-chosen file once and verify its UTF-8 length and SHA-256. Page
`nextOffset: null` only when no export path is available.
`complete` describes assembled transport content, while
`inlineDelivered` / `requiresArtifactRead` describe delivery; `verdict: false` on
a reference-only result is a host evidence gate, not the model's judgment token.

For a fresh native writable start, use accepted completion when the current
tool advertises it. The host requires a caller-chosen intent and the ordinary
writer admission. An early receipt confirms durable host-side prompt-write
evidence. Keep the intent, child and prompt IDs, then observe that prompt and
read its final intent state. The writer fences remain in force through
settlement. Use settled completion when the current tool lacks this mode.
If receipt persistence fails after invocation, assume the writer may still
be working. Check the original intent and child through settlement. Do not
resend or assign an overlapping scope while delivery remains uncertain.
Existing-child accepted follow-ups can also return queue or unconfirmed-write
receipts. Check the receipt's delivery state before drawing conclusions.
Prepared working inputs require the host's supported guest verifier. Report
actual unsupported routes. A source check alone does not establish installed
behavior or target transfer.



Shared council principles and the standard paired/parallel/recovery references
also participate in intent brief identity, including their absence. Changed
policy conflicts rather than silently reusing the original logical operation.
The host preserves old projection-reader compatibility by deriving contract
summaries from verified journal frames, outside the old digest shape. This does
not establish installed rollback admission. Sequential producer assignments may
reuse eligible capacity; judges and explicit comparison alternatives retain
independent coverage. Inventory must remain consistent across collection and
publication, including an operation that starts and finishes during the read.

## Conservative Source Resource Bounds

These source limits are conservative route bounds, not claims about every
provider parser. New requests still need the route's actual current admission.
Input preparation permits at most 256 entries, 8 MiB per file, 32 MiB total and a
128 KiB encoded manifest. Oversize requests refuse before provider contact.
The complete bootstrapped prompt permits 32,768 JavaScript UTF-16 code units
and 64 KiB for the UTF-8 JSON message field (including JSON escaping).
Additional native-envelope and adapter limits remain binding. Dispatch ACK waits
up to 15 seconds after invocation for local-write evidence; timeout is uncertain
and must not cause a duplicate send. These are resource/protocol bounds, not an
artificial cap on the agent's substantive response.

## Direct ACP execution details

For a session lifecycle or timing task, use the current grant and tool results;
a checkout revision or source inventory is not needed unless the owner asks
for source-bound evidence or the actual task depends on it.

Use the original intent and receipt to reconcile a send. Empty output, an idle
CPU, a slow response, or an unreadable result does not prove a prompt was not
delivered. Do not send the same assignment again under a fresh intent on that
evidence. A genuinely new assignment and an explicit, reconciled replacement
remain available when the user requests them.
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

`notify` publishes the readiness update as soon as the wait returns. Retrieve
the exact ready child IDs from the stored result; do not print them.
If the installed tool does not advertise `child_ids`, use concurrent single-child
observers and wake on whichever finishes first, rather than waiting on them in
sequence. A timeout is not completion or failure.
For writes, use the selected target; the host supplies
the default unassigned scope and intent where supported. Apply task-specific
input and ownership checks only when the work needs them.
For a shared benchmark, choose clear, verifiable problems promptly and compute
independent answers while the sessions run; report any unresolved verification.
For each role, `councilWorkflow.capacity[role].parallel` is the configured
turn scheduling preference, and `projectParallel` is the project preference.
An explicit owner instruction to fan out independent sessions takes precedence
over those preferences when the host permits it; honor actual host refusals.
Otherwise use a rolling queue when work exceeds the configured count. Check the
grant's automatic-plan-approval state and follow the tool's current approval
contract; a selected model or a saved setting alone does not approve a call.
For a simple, explicitly specified assignment, load only applicable project
instructions and avoid extra role stages, round packets or classification
receipts unless the owner or the applicable task workflow requires them.
When a plan is required, keep it brief: state the objective, selected tuples,
shared assignment, access and bounds under the host's required headings. A
simple shared assignment does not need a separate rationale paragraph per agent.
If a send returns `plan-not-observed` with `delivery: not-dispatched`, post the
plan as its own chat message; a file or approval question does not post it.
Check the grant and obtain the required decision before retrying. Do not replay
an already dispatched or uncertain request.
A task may switch the granted project to a commit without `.codex-council`, for
example to compare revisions. Unassigned work keeps the turn's grant and
approval there, provided the council was committed and unmodified when the turn
was granted, the original branch has not moved, and no council file remains
except the generated model catalog. Council-role work, transfers and new grants
need the original checkout.
For `council-policy-changed`, do not ask for another approval. Switch back if
this task caused it, read the grant again and retry under the same approval. If
the policy change is intended, the owner sends the selection again.
If an approval needs a digest, use an available SHA-256 implementation on the
exact posted plan; do not implement or test a new hash algorithm for the task.
Read a ready child's complete reply and reuse it while its identity is unchanged;
read again when freshness or completeness needs checking. For timing-only questions,
the host's timing history view can avoid reading message bodies. Full history
and full replies remain available when the task benefits from them.
When an idle workhorse's isolated workspace is stale, keep the same agent
session and bring its workspace to the current project revision before its next
assignment. Use an available same-session refresh or workspace-replacement
capability; do not start a new workhorse merely because its workspace is stale.
Where the active tool exposes `refresh_workspace: true`, use it with a fresh
`intent_id` and the current committed `source_revision`. The host refreshes
the existing workspace before the message while retaining the provider session.
Preserve unmerged work and reconcile refusals or uncertain delivery. If no
supported same-session refresh or replacement is available, report the exact
blocker instead of silently discarding the session or its work.
Current list, send, resume and cancel success receipts include `ok: true`.
Older hosts may omit it; use the action and status fields, and never repeat a
confirmed cancellation or resume merely because `ok` is absent. Failure codes
describe refusals and are not required on success.

See [continuity](session-continuity.md).
