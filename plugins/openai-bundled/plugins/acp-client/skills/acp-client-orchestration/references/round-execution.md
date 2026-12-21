# Active Round Execution

Load only the section for the current assignment or wait phase.

## Project Council Routes

Config v2 uses whole-role local overrides; catalog refresh changes no seats/grants.
The host references the matching role brief by its resolved path on a fresh
role-assigned send. The agent reads it from its assigned checkout before
starting. Resolve a missing or unreadable brief before retrying.
Give a neutral, direct assignment with the task,
needed artifacts and revision, desired result, and necessary constraints. Leave
out unrelated agents, worktrees, history, and the coordinator's conclusions.
Verify source access; supply sanitized excerpts with revision and omissions as
needed. A synthetic repo and its `.git` directory does not establish a project
mount. Include evidence, scope, acceptance, and owner limits when needed for the
task. Carry effect limits into every relevant initial assignment and follow-up.
For a no-build assignment, identify checks that compile code and exclude them,
including toolchain check, test, and lint commands when they compile. Review
the worker's executed checks before reporting compliance. If an excluded
command ran, report it even if its changes were discarded.
Do not invent a prompt or repair cap. Omit an
unchanged follow-up briefing when delivery of that briefing to the healthy
session is already evidenced, including during an active prompt. A queued or
unconfirmed message alone does not prove provider delivery; resend changed
briefs or lost constraints as needed.

Every ACP prompt is also shown to the human owner. Write it as readable Markdown:
short headings for the assignment, scope and acceptance; bullets for constraints;
and backticks or fenced blocks for paths, commands and exact payloads. Avoid dense
wall-of-text instructions. Preserve byte-exact content when a protocol or fixture
requires it; readability never changes authority or required evidence.

## Investigator Report Handoff

When a Workhorse or another role depends on an Investigator's findings, provide
the complete relevant final report with the assignment. Preserve its source
references, observations, hypotheses, edge cases, validation suggestions and
open questions. Redact credentials, private identifiers and private paths. Keep
usable source references when normalizing paths.

Attach an accessible artifact or reference it by its exact location and report
revision. If artifact access is unavailable, include the complete sanitized
report in the prompt. Have the recipient read it before relying on its
findings. A digest, excerpt or coordinator summary alone leaves the handoff
incomplete. Reuse a complete report already delivered to the same session
when its revision and applicability are unchanged.

Keep coordinator corrections, decisions and implementation scope separate from
the Investigator's report. Identify any conclusion that later evidence
supersedes and give the recipient the resolving evidence. Findings remain
evidence within the recipient's existing authority.

## Required Council Checkpoints

Verification is universal; discretionary review states purpose and interaction
coverage with no universal count or phase predecessor. Explicit safety/domain and
full-scope requirements remain binding. Establish demand before real capacity;
a shortfall holds, never silently shrinks. Main may run declared mechanical
acceptance checks and apply unchanged accepted bytes within authority; substantive
edits belong to the author. Acceptance binds actual content and relevant
base/context; patch-id alone is insufficient. Rebind judgment after changes.
Version 3 demand packets select explicit assignments and coverage; config stays
v2. Legacy v2 packets are inspection-only. Source/tests, packaging, installation
and live qualification remain separate proof layers.

For active ACP rounds, run `scripts/council-round.mjs --check <project> <round.json>`
(or the repository entrypoint); require `ok: true` and `dispatchBlocked: false`
before dispatching, and `closeBlocked: false` before accepting or closing.
Before dependent dispatch, `nextAction` names its producer/judge. At close or
authorized integration, `--require-ready` exits zero with `readyToClose: true`.
Keep full packets/results outside context; show changed gate fields only. Never
invent completion evidence.

When a council review uses the reusable reviewer verdicts, map `PASS` and
`PASS WITH FOLLOW-UP` to `approve`, a repairable `FAIL` to `changes-requested`,
and a `FAIL` needing an owner decision or lacking a trustworthy target or
decisive evidence to `blocking`. State follow-up and evidence gaps separately;
do not emit multiple council verdict tokens. Other reviews use their requested
output contract.

A negative judge verdict (`revise`, `changes-requested`, `reject`, `blocking`)
sets `closeBlocked: true`, keeps `readyToClose: false`, and adds `resolution`.
`resolution.targets` lists every affected artifact once, highest severity
first, each with its own `state`, `role`, and `assignmentId` when the target is
an internal producer. `blocking` and `reject` route to `owner`; `revise` and
`changes-requested` route to the producer. The top-level `resolution` fields
repeat the first target, so a multi-target review never drops another
producer's revision. The judge, every reviewed target, and every transitively
dependent assignment are queued with `reason: "negative-review"` and are never
dispatched. Independent assignments may continue: `dispatchBlocked` is `false`
while an unblocked action remains, and `nextAction` then names that independent
work while `resolution` still carries the pending decision. `ok: true` with
`closeBlocked: true` is not acceptance; resolve every `resolution.targets`
entry before close.

When changing a packet, load the [staged packet and completion schema](council-loop.md#staged-round-packet)
and only its active gate section. Retain artifact identities, complete reads,
independent verdicts and exact dependencies; changed bytes invalidate dependent
verdicts. Preserve proof gates; queue/reassign/hold missing roles. Outside active
ACP, use ordinary checks; never fabricate packets or grants.

## Dispatch, Observe, And Join

For multiple working children, wait once with `child_ids` and record the
pending child IDs and deadline; never run competing waits for the same child.
Serialize a child's observation, child or intent read, and artifact-page reads:
wait for each call to settle before starting the next, including when an intent
ID rather than the child ID selects the artifact.
Use a settled send receipt or one compact child list to distinguish ready from
working prompts. When the reply is ready, read it directly with `complete:true`;
do not peek or wait first. Retain and reuse an inline complete reply while its
identity is unchanged; reread when freshness or completeness needs checking.
For working prompts, use `acp_observe_child_task` with `child_ids` (up to eight),
`until_ready:true` with the host-selected model wait window (or an explicit `wait_seconds` up to 3600). The wait returns when any
child completes, fails or changes prompt, without waking Main for token/progress
traffic. Read each ready result immediately, then wait again on the remaining
IDs; do not serially wait for other children first. For a single child use
`child_id`. A wait deadline is not a task deadline and grants no retry/cancellation authority.
For a bounded triage glance while that wait is pending, `acp_peek_child_task`
returns phase, latest tool-call kind/status and bounded tool class, recent
progress (max 20), and output bytes only — never the full response. A peek is
not final evidence and must not replace the observer wait or the complete read.
Use a peek only for a specific question about a still-working child, not to
retrieve or reconfirm an already finished reply.
The observation itself carries the live prompt's output as a bounded delta of
at most 4 KiB since the cursor you passed; pass the returned cursor back to
receive only what is new.

## Selection Is Not Assignment

A selected tuple or configured seat is eligibility, never owner intent to use
that role. Read `councilWorkflow.roleIntent` from the current grant before every
dispatch. When its `mode` is `unassigned`, omit `council_role`, `phase_id` and
`source_revision` together and use a neutral `purpose_label` such as
`Unassigned council contribution — inspect parser`. Do not load or supply a
council role brief. A selected tuple outside all active roles uses the same
direct route even when other tuples have assigned roles. A named non-council task label such as
`[task:benchmark] Matched round` may describe the work; a council role name in
`[task:...]`, an unassigned `[role]` label, or configured role membership cannot
create role intent.

Only roles listed in `roleIntent.enabledRoles` may receive a council role. Then
use the exact configured role/tuple and complete phase/source envelope. Isolated
writes through a role still require that configured writer role and exact fresh
write grant. A tuple outside every active role may use its selected access via
the [unassigned writer route](authority-and-targets.md#unassigned-writers)
with the same neutral envelope; it receives no council role or quorum credit.
Follow-ups retain the original label and child identity.

Add your judgment and next action; do not repeat the host row.
Use [dispatch and acceptance details](dispatch-and-acceptance.md) for
active sends, parallel launches, interruptions and acceptance fan-outs. Retain
receipts and read every result before dependent work. Never end while required
replies are pending. A receipt is not a completed reply. Reconcile from saved send
receipts and the suspended-resumable ledger first; missing from the list is unknown,
not never dispatched. Never resend that lane until delivery and any writer are reconciled.
Follow the [parallel dispatch procedure](parallel-dispatch.md); JavaScript
Promise syntax alone is not proof of concurrent native starts.

Before writer creation, apply [target preflight](authority-and-targets.md#write-target-preflight-before-session-creation).

Before summarizing progress, cancellation, resume, or completion, run
`acp_check_failed_turns` across the assigned sessions and chat turns. Reconcile
every assigned prompt against its exact receipt and turn outcome, including
prompts in sessions closed during the check. If the failure scan cannot cover
a turn, read that exact turn before making a status claim. If evidence is
unavailable, report the turn as unverified. Record the prompt outcome
separately from the transport state. A successful close does not settle the
prompt as successful or complete the Desktop task row.

For failed turns use [same-session recovery](outage-recovery.md#failed-turn-in-an-available-session).
For confirmed unusable sessions, see [owner-authorized cleanup](outage-recovery.md#owner-authorized-failed-session-cleanup).
When separately authorized, commit only reviewed bytes and verify the result.

Negotiate running-host capabilities. Caller-minted intents and dispatch ACKs are
post-invocation only. A host may advertise accepted completion for an existing
child's follow-up, including a writable one; it does not establish delivery or
turn completion. New writable children and qualification routes retain settled
barriers unless their own current contract says otherwise. Prepared inputs retain
their custody and require the host's supported verification before initialization.
For current-branch ACP, writer release, same-target transfer and other routes,
use the running host's advertised capabilities and report actual refusals. Source
changes alone do not establish installed behavior.

## Session Reuse

### Verify the session before dispatch

Session lifecycle decisions affect cost and correctness. Reusing a compatible
session preserves the assignment context, checkout and unsent work, and the
evidence of which prompt reached the provider. An unnecessary replacement
repeats setup and model work. It can also lose the audit trail or duplicate
side effects.

- Before any new start, look for an open session for the assignment's exact
  agent, model, effort, role, access, and project. Read its latest prompt and
  queue, current grant, saved write scope, and checkout. Record each assignment
  as reuse, fresh start with no compatible open session, or blocked, with the
  evidence for that decision. Use the compatible open session by default.
- A new comparison range alone does not justify new reviewer sessions. For a
  new revision, verify a clean, refreshable checkout and use the retained
  session's workspace refresh path. Supply the explicit `write_scope` and
  `intent_id` required by the selected writable assignment. Confirm the
  resulting checkout revision and prompt identity. Reviewers can continue in
  parallel on their respective retained sessions.
- When the host confirms non-dispatch, correct the refused fields on the same
  session. When delivery is uncertain, reconcile the exact intent, prompt and
  any write effects before sending again.
- If a compatible open session cannot continue, surface the concrete blocker
  and preserve the session. Start its replacement only when the owner explicitly
  permits a new session and the current grant permits it. Close sessions only
  within the owner's explicit closure request.

### Linked Desktop task follow-ups

Record the host's ACP child ID in `acpChildId` on the Desktop task row after a
same-chat receipt or exact child read verifies the assignment. Record the
verified agent kind in `acpAgent` and assigned role in `acpRole` when known so
the saved card groups by its actual assignment. Preserve the child ID
through ordinary follow-ups and same-child resume. Update it after a fresh
assignment is verified. A provider session ID, model name, or task title cannot
substitute for this ID. The row links to a session without granting authority.

When the owner follows up on a Desktop task:

1. Find a concise candidate page with `desktop_task_list_read`. Use
   `view: "summary"`, short query terms or exact `roles`, `agentKinds`,
   `statuses` and updated-time bounds. Read the chosen row with `itemId`.
   Read its exact `acpChildId` with `acp_read_child_task` in the same chat,
   using `session_preflight: true` to get the host decision without history.
   Apply the role, tuple, checkout, access
   and current grant checks. For an older row with no link, backfill only from
   an independently verified assignment for that row. Report an absent,
   mismatched, or unreadable link without guessing.
2. Use the host's `sessionContinuation` result. Show session age from its
   creation and whether it is under 48 hours, reported cumulative input and
   output tokens, reported reasoning tokens, and the exact reuse mode or hold
   reason. The input-and-output total includes cached input when all its buckets
   are reported. Keep missing counts unknown and show any available components.
   Treat age as context for the owner's choice. Older sessions can still be
   eligible. A usage total cannot prove context occupancy or cache warmth.
3. Before sending anything, post the proposed routes and ask for the owner's
   explicit choice using `request_user_decision` in `blocking_input` mode. Bind
   the decision to the exact task row, linked child, grant and proposed
   follow-up. Identify the task and session by display label in the reviewable
   artifact and keep raw identifiers in the private decision context.
   Offer reuse only when the host reports `follow-up` or `resume`
   and the assignment passes the compatibility checks. Offer a fresh
   assignment only when prior delivery, pending work and write effects are
   reconciled and the new assignment is eligible. Also offer to hold.
   A follow-up request, automatic plan approval, silence, or feedback does
   not select a route. Hold if the decision tool is unavailable. Apply any ACP
   round-plan approval required for dispatch.
4. Recheck the same row, grant and host decision after the choice. If the
   approved route changed, stop and ask again. For `follow-up`, send only the
   new assignment to the exact child. For `resume`, reopen that exact child
   with an empty message, verify the same session is available, then send only
   the authorized new assignment once. If reopening fails or delivery becomes
   uncertain, reconcile before another dispatch. A fresh assignment needs
   its own selection and must not replay the old prompt.

Before drafting an ACP round plan or dispatching a fresh session under automatic
approval, call `acp_list_child_tasks` for this chat's open sessions across
turns. Use `view: "summary"` and exact `roles` (for example `["workhorse"]`)
to find candidates without loading transcripts. Use `agent_kinds`, `statuses`,
activity-time bounds or `sort` to narrow the page further. Use `session_state:
"all"` for retained history. Both list tools combine values within a filter
as alternatives and combine different filters together, before pagination.
Check the exact current grant, role, tuple,
checkout, write scope, and delivery state for any useful candidate. Treat an
unavailable inventory as unknown.

Use retained results or a local check when they can identify the owning path
without another provider call. If the owning path remains uncertain and an
existing session has useful context, use a bounded follow-up within its current
access to identify the path before proposing a broader writer. A possible
write-scope mismatch alone does not justify a fresh session. Once a needed
write outside the existing scope is verified, describe the focused task for
the fresh writer and carry forward the useful findings. The selected target
and access mode govern scope for every role. Omit `write_scope` only when
the selected writable grant covers the whole target and the assignment can
use that scope. Supply the exact narrower restriction when the assignment,
grant, or approval limits the paths. A continuation keeps its recorded scope.
Before a fresh dispatch, record why the best existing candidate cannot take
the next step using its retained access and observed session state.

Prefer a follow-up to a healthy, compatible session of the same role and tuple
when its context fits. For an active session, use the current host's advertised
steering or queue capability when available; distinguish queued input from
provider delivery. If the capability is absent, wait for the active prompt to
settle rather than sending an unsupported overlapping prompt. Start a new one
when parallel work, independent judgment, a different target or access mode,
stale context, or an unavailable session warrants it. Weigh speed and cost
rather than starting a fresh session just because the assignment is new.
Supply a concise `purpose_label` on each follow-up so the activity view shows
the current assignment.

## Review Handoffs and Dispatch Details

Bind each review to the exact artifact and its base or context. If verdicts
disagree, identify the disputed assumption and request the smallest source
check or test that can distinguish the claims. Preserve dissent and evidence
limits. Reviewer availability, confidence, and vote counts do not settle a
finding. Rebind the judgment when reviewed bytes or material context change.

While reviewers inspect a checkout, keep its files and revision stable. Put
concurrent fixes or new work in a separate project worktree. Integrate and
commit them after those reviewers return, then ask the next review round to
assess the updated revision. Do not interrupt active reviewers to make room.

When assigning review repairs, deliver each reviewer's complete original report
unchanged, including its findings, severity, triggers, evidence, checks, dissent,
accepted risks, coverage and limits. Retain source identity and add Main's context
separately. Use a supported artifact route if the report does not fit, or report
the exact delivery hold. A summary or excerpt is not a substitute for the report.

When a send is slow and no child receipt is available, use
`acp_get_session_startup_status` if the host offers it. It reports this turn's
in-flight send phase and elapsed time without waiting for the journal. An
empty result does not prove non-creation; list or observe established children.
For a known child, use owner-granted `lifecycle-timing` with `detail: stages`
to inspect the correlated startup and route timings. Host CPU and event-loop
figures include other work in the same process; settled receipt time can also
include the agent's work, so neither is a per-agent startup measurement.

Writable new-child sends require `completion: "settled"` (or omission of the
field). For a same-child follow-up, use `completion: "accepted"` only when the
current host explicitly advertises that mode for the exact session; otherwise
use the host's supported settled mode. An accepted or queued receipt is not a
completed turn. `completion: "dispatch"` is supported only for read-only sends.
For concurrent new-child sends, use one early-yield `functions.exec` cell per child; never
launch multiple ACP sends together in one `Promise.all` cell. Yield each cell
before issuing the next, then observe and join the exact children.

## Launch readiness

Check each proposed start, including parallel starts, before dispatch.
Use the live host's readiness evidence for the exact provider, model,
effort, access, checkout and scope. Recheck after changes. A catalogue
entry, an old successful turn or an open connection cannot establish
readiness. Never issue a speculative send to test a blocked route.

- Apply the packaged skill's live usage check to each role and unassigned
  agent before every launch, follow-up (including queued), replacement,
  resume and retry. Hold for low capacity only if the same applicable
  hourly or five-hour window has less than 10% remaining and resets in
  more than five minutes. Exactly 10%, a reset within five minutes, or
  low weekly capacity alone does not trigger this hold. Respect actual
  exhaustion separately. If held, ask the owner to select other eligible
  models and update Main.
  Wait for their reply. Only their explicit request for this low-quota
  action overrides the hold. Recheck before sending.

- For new sessions, including prompt-free starts, check the current grant,
  runtime, provider capacity, target and folder approval. For a council
  assignment supply the role, phase ID and source revision together.
  Use settled completion for writable starts, even for a read-only brief.
- Check read-only source availability, isolated workspace inputs or
  [shared checkout ownership](authority-and-targets.md#write-target-preflight-before-session-creation)
  as applicable. Check sandbox support or the exact Trusted full host
  route. Use host admission to recheck conflicts atomically before creation.
- For follow-ups and resumes, verify the saved binding, scope, checkout,
  prior delivery and queue with session preflight. For replacements
  verify the original session and recovery outcome as well as new-start
  readiness. Preserve the requested access and target.
- Keep idle sessions open. A completed prompt by itself holds no active
  write claim. Check host evidence for queued work, active reservations,
  pending cleanup or uncertain delivery. Never infer idleness from age.
- If a gate fails, hold the affected launch. Explain the cause and the
  available remedy. For a blocking session, identify its task and affected
  scope without exposing identifiers. Ask permission before cancelling its
  work or closing it. Do not silently switch targets. Recheck readiness
  after resolution. Never retry uncertain delivery without reconciliation.

## Host Diagnostics

When an assignment requests host evidence, direct the child to use the relevant
owner-selected `codex-project-tools` `host_diagnostics` operations. This is a
read-only, grant-scoped tool intended for that evidence; possible sensitive
fields are a reason to summarize and omit secrets or session identifiers, not
to skip an authorized call. Report actual denials or unavailable metrics. A
diagnostics grant does not grant arbitrary host shell or write access.

For ACP status and diagnostics output, build an explicit allowlist of needed
fields inside the tool wrapper and verify that every displayed value is a
primitive of the expected type. A field name such as `resumeState` can contain
a nested object with session identifiers; never print that object or stringify
it as a status value. Omit identifiers even when inspecting failures or test
fixtures, and reduce nested state to an individually checked status scalar.

When summarizing test failures, do not display assertion actual, expected,
diff, or interpolated diagnostic payloads. They can contain real or synthetic
tokens and identifiers. Report only the redacted test name, error class,
generic code, and numeric counts needed to understand the result.
When searching test files, apply the same filter before displaying results:
omit fixture and assertion source, including static assertion expressions.
