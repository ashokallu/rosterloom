# Session continuity

Optimize for completed correct work, not session count alone. Reuse relevant
context without reusing authority. Never promise token savings merely because
one long session is retained; measure usage and latency when available.

Before every next-role session selection, apply the
[mandatory compatibility table](role-session-compatibility.md) to all prior roles
and contributions. Producer, Critic and Code reviewer families cannot mix.
These rules narrow the reuse choices below; they do not expand host capability.

## Claude Code cold-session rule

This cost guidance applies to **every model with `agent: "claude-code"`**, in
every ACP role. A separately selected direct CLI wrapper uses its own session
and billing requirements. Prefer a healthy,
eligible open session for follow-ups and new assignments. A cold or unknown
cache is not by itself a reason to close that session or start another. The
owner's choice to reuse a session takes precedence over cache-based rotation.
This never enables a disabled agent/model or expands grants, admission, effects
or lineage.

For a follow-up to the same approved assignment in an open, healthy session,
do not delay steering, queueing or continuation to investigate cache warmth or
rotate the session. Use known cost information when it is already available,
without claiming the cache is warm. The current grant, session identity, target
and host capability still apply.

Use existing provider-request timestamps, cache-read/write counts and TTL
metadata when they help estimate cost. A cache can be cold after one hour, or
sooner when its actual TTL expires; unknown freshness remains unknown. Do not
probe it with a paid prompt. Session-open time, a recent response, a host
`running` label and a local routing cache do not prove warmth. A fresh session's
first authorized request does not require a pre-existing cache. Cache expiry
is separate from task failure.

Only when the owner requests a new session or the existing one cannot safely
take the assignment, use this sequence for a cold session:

1. Stop using the old session for the new assignment or resume. Recover its transcript, accepted
   decisions, artifacts and verification through existing local records or
   permitted history/artifact reads. Preserve the exact session ID, model/effort,
   source/checkout identity, contribution lineage and unresolved work.
2. Assemble a concise handoff locally: objective, constraints, decisions, changed
   files/diff, checks and results, artifact references, and bounded remaining
   work. Do not ask the cold Claude session to summarize, `/compact` or warm up;
   those requests can reprocess the expensive history. Retain the original
   evidence; do not replay the full transcript into the replacement.
3. Reconcile any in-flight operation and writer effects, join completed results,
   then safely close/release only the task-owned cold session through an
   authorized lifecycle surface. Do not interrupt an active writer just because
   the cache expired or close unrelated sessions. Preserve progress and verify
   closure; do not delete transcripts, artifacts or worktrees. If physical
   closure is unsupported, mark it retired/do-not-resume, disclose the unproved
   closure and hold/queue/reassign unavailable populated work; never pretend it closed.
4. Create a genuinely fresh provider session only for necessary, currently
   authorized work after safe closure, with the concise handoff and fresh
   role/tuple/grant/admission checks. No `--resume`, reused alias or host reopen
   that restores the cold conversation; a new child ID alone is insufficient.
   Preserve exact model/effort and permission ceilings. Keep required isolation
   and producer/judge independence; a checkpoint never erases coauthorship.
5. If the agent/model remains disabled, unselected or unavailable, do not create
   a replacement or make a provider call. Selected populated work holds/queues/
   reassigns; missing eligibility never makes the council empty. Never send
   synthetic keepalives, heartbeat prompts, cold-cache probes or paid summaries
   solely to influence cache warmth. Keep healthy owner-selected sessions
   available for future work.

| Existing-session state | Next action |
| --- | --- |
| Open, healthy session continuing the same approved assignment | Send a supported follow-up without a cache-freshness investigation or forced rotation. |
| 59 minutes since request, evidenced one-hour TTL still valid | Reuse only after ordinary role, permission and lineage checks. |
| Exactly one hour or longer since request | Reuse an eligible open session; do not rotate it solely for cache age. |
| Six minutes since request with a five-minute TTL | Reuse an eligible open session; expired cache alone does not require rotation. |
| Freshness unknown or cache invalidated | Reuse an eligible open session; no paid probe or forced rotation. |
| Cold session has an active/uncertain writer | Reconcile/join first; expiry authorizes no overlapping writer or interruption. |
| Agent/model disabled | No provider call or replacement; preserve evidence and hold/queue/reassign selected populated work. |

This is an instruction-level policy, not automatic timer enforcement or proof of
savings. [Claude Code's cache documentation](https://code.claude.com/docs/en/prompt-caching)
describes per-request TTLs; [the API cache reference](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
measures expiry from request start. A new session still incurs input costs; the
bounded handoff avoids re-sending the old large conversation.

## Before dispatch

1. Reuse the task's existing route strategy. Read the new turn grant and compare
   exact tuples, project, configuration/brief digest and source revision. Include
   dirty changes in the revision fingerprint. Do not repeat source scouting or
   ask every agent to reread unchanged files. A new objective or relevant source
   change invalidates its dependent evidence, not the entire project history.
2. Read candidate children from the host. For a new assignment, require a
   complete last operation, running session, idle progress, matching
   project/tuple/target and current admission. For a follow-up to the same
   assignment, use supported steering or queueing while it is active. Pending
   replies, timeouts and reconciliation are not idle or completed evidence.
3. Use the [Claude Code cache guidance](#claude-code-cold-session-rule) as cost
   evidence, not an automatic rotation rule. Prefer an eligible open incumbent
   for the next assignment or revision, including reviewer revisions.
   A phase change alone does not require a new session. Assess useful retained
   context and task fit, then apply the destination's exact eligibility and
   supported selection rules. The resolver still orders new selections by rank
   and configured caps; report a mismatch rather than silently changing them.
4. Reuse a producer in another read-only producer role only when the destination
   role's `reuse-from` explicitly includes the old role, its exact tuple is
   selected and the last operation completed. If `contextRefreshRequired` is
   true, send the exact source delta and new revision to the retained session
   before requesting its next artifact. Old findings/verdicts do not transfer.
   Never mix producer and judge lineage. Linked replacements retain ancestry.
5. Send `council_role`, `phase_id`, and `source_revision` with council requests.
   Phase IDs stay stable through revisions; new phases get new IDs. The host
   records accepted assignments with message/turn identity. The immutable
   purpose label describes initial intent; current role/history has a separate
   projection. Legacy children without role provenance cannot claim cross-role
   eligibility; ordinary legacy same-session follow-ups remain supported.
6. Join the complete reply and every required independent verdict before any
   dependent send. Reuse valid results; revalidate changed assumptions only.
   Return findings and authorized commit work to the same healthy Workhorse
   unless it cannot safely take the work or the owner requests a new session.

### Refresh a stale isolated checkout before a follow-up

1. Verify the exact idle session, its managed checkout, recorded source
   branch, and current grant. Use the latest committed tip of that source
   branch unless the owner pinned another revision. Resolve the target
   commit before any prompt. A busy session must settle before refreshing.
2. If the checkout is stale and dirty, stash staged, unstaged, and untracked
   changes from that checkout and record the exact stash object ID. For a
   Git checkout, use `git stash push --include-untracked` with a descriptive
   message. Verify the stash is reachable and the checkout is clean. Preserve
   the changes this way without an edit-by-edit landing check against Main.
3. Use the host's same-session `refresh_workspace: true` follow-up with the
   granted write scope and a fresh intent. The host must refresh the checkout
   before dispatch. Verify the resulting revision and assignment delivery
   separately. If the checkout identity, source branch, or refresh cannot be
   verified, report the exact blocker and keep the prompt pending. Preserve
   the stash and any divergent commits.
4. Tell the recipient the refreshed commit and the preserved stash object ID.
   The recipient may inspect and apply needed changes, or discard its own
   stash when it verifies the saved changes are already in the source branch
   and has authority to discard them. Keep the stash if that evidence is
   incomplete.

### Reuse a retained session for a new assignment

1. Search a bounded list for the assigned role and exact granted agent, model,
   and effort. Prefer a suitable idle session, then a compatible retained
   session. If the newest candidate is held, leave it held and check earlier
   candidates for the same assignment. Respect any owner instruction to keep
   a particular session closed.
2. Read the exact candidate's preflight. Confirm the original project, managed
   checkout, last prompt outcome, and permitted access. For a closed candidate,
   use the host's prompt-free resume action only when preflight permits it.
   Verify the original child reopened and is ready before sending a new prompt.
   Resume itself never authorizes replay or a follow-up.
3. Pin the new assignment's source revision. Use the stale-checkout procedure
   above when a refresh is needed. Send the new assignment to the same child
   with the current role's bounded scope. Keep code reviews read-only except
   for an authorized report artifact. Verify the refreshed revision and exact
   prompt delivery separately.
4. Open a replacement only after the compatible existing candidates are
   unavailable and the current assignment permits a new session. Reconcile
   uncertain delivery first so the same work is never sent twice.

## Offline routing and cache

The shipped `scripts/council-round.mjs --check <project> <round.json>` accepts
optional `continuity` in the round packet:

```json
{
  "projectRoot": "/absolute/project",
  "objectiveId": "fix-council-loading",
  "sourceRevision": "HEAD-SHA:dirty-diff-SHA256",
  "briefDigest": "SHA256-of-effective-briefs",
  "phaseIds": { "investigator": "diagnosis-1", "planner": "plan-1" },
  "sessions": [],
  "cache": null
}
```

Populate `sessions` with fresh exact host readbacks, not handcrafted health
assertions. The output gives `roles.<role>.sessionChoices` and a bounded
`continuity.cache`. Retain that cache in the task's ordinary context or an
owner-authorized task artifact; pass it back on the next round. Its references
are not findings, verdicts or authorization. Resolve referenced evidence before
using it. Cache identity binds task, project, objective, config, briefs and
source; expiry is 24 hours. This is routing metadata, not a provider prompt-cache
TTL or evidence that a provider cache is warm. Every round recomputes grants
and eligibility even on a cache hit. Cache failure requires recovering missing continuity evidence,
not restarting completed discovery. Keep state in existing records, without new
ceremony. No provider call or session is started by this checker.

For reused producer artifacts and judge verdicts, include the corresponding
host `dispatchMessageId` and the artifact's original `sourceRevision`. Never
retag an old artifact with the new source revision. The checker verifies the role against recorded
history and keeps independent producer/judge lineage checks. Older history
outside the bounded projection requires paged host history; do not invent the
missing entries or pretend offline snapshots attest themselves.

## Council Workflow Continuity

When the loaded project or task workflow requires paired work, preserve its
selected review obligations and explicit comparison order in the existing task/handoff record. Keep these rules
scoped to the workflow that names them. Use a concise shared record, not a new
mandatory manifest, tracker or metrics service.

Bind the handoff to the exact task, phase and round, then name one frozen final
submission with its base/head, changed paths and actual artifact content identity.
Patch-id alone never proves content/context equivalence; explicitly rebind
judgments after changed bytes or relevant base/context, including interactions. List
each author's owned slice and the dependencies that form the integrated result.
When paired full-scope review is required, identify both independent reviewer
sessions and state that each received and covered that same complete final
submission, including cross-slice integration where applicable. Keep each full
verdict and dissent bound to that identity. Return findings to the responsible
author; after repair, both required reviewers assess the new final identity.

For a workflow-defined prompt budget, key accepted-prompt counts by native task,
workflow phase, role seat and round. Carry the count through artifact revisions
and session replacements; artifact changes invalidate dependent votes, never
budget history. Apply the workflow's accepted-send rule and reconcile ambiguous
delivery before retrying. For workflow-defined exclusions, retain the exact
tuple, harness and role scope, reason/evidence, and expiry or requalification
condition in that same record. These entries guide Main's selection; they do not
change configuration or create automatic runtime enforcement.

If the workflow requests role-suitability feedback, attribute it to the source
role/seat/session and target identity. Record evidence-backed strengths,
weaknesses and consequences, confidence, and the future role/task fit claimed;
state when evidence is insufficient. Feedback is input to Main's decision, not
a nomination, dispatch or automatic rank change. Main records timing separately:
each observed attempt interval, total elapsed time to acceptance, and any
queue/provider/retrieval/Main split only when actually exposed. Keep unknown
components unknown; timeout and cancellation intervals are censored, and a fast
incomplete reply is not a usable handoff.

Compact record shape when the active workflow needs these fields:

```text
assignment/round: <task>/<phase>/<round>; policy: <path and revision>
target: <base> -> <head>; submission: <artifact/diff id, hash>; paths: <list>
authors: <seat/session -> owned slice and dependency>
reviews: <each selected/required reviewer, purpose, coverage, verdict, content/base target; or verified with no independent review selected>
prompt accounting: <seat, accepted/cap, replacement lineage; or not required>
exclusions: <tuple, harness/role scope, evidence, expiry/requalification; or none>
feedback: <attributed source and target-bound evidence reference>
timing (Main-observed): <attempt intervals>; <total to acceptance>; <unknown splits>
```

This is a human-readable addendum to the current record, not a change to any
strict provider/tool envelope. Preserve the complete reports at their existing
artifact references; the compact fields do not replace evidence readback.

## Writable handoff and interruption

A read-only investigator cannot become writable in place. Transfer the
accepted context to a new writer with a current write grant and a supported
selected target. The handoff packet grants no execution and does not authorize
prompt replay. A current-checkout target also requires the matching checkout
identity. Report any unavailable capability without discarding healthy work.
A missing/unavailable writer in selected populated work holds/queues/reassigns
after prior delivery, partial effects and writer release are reconciled. Main Codex
owns follow-through, not substitute production. Unknown configuration is held; when a role is in `mainExecutionRoles`, Main must
assume that role and read its brief, and when `Main` is not checked on
unselected roles (or on a valid effective zero-seat declaration), Main performs
its non-delegated task work directly without needing a council role persona or
brief (optional) while using enabled ACP roles.
Configuration is not admission. Never change a child's permissions in place.

For a failed session, inspect the exact child's `automaticResume` state. While
it is preparing, waiting or attempting repair, observe it instead of starting a
duplicate. The host can try up to five times, normally waiting 30–45 seconds
between retries and five minutes after the fourth attempt; it can hold earlier
when delivery or cleanup is uncertain. If repair is held or exhausted, inspect
the reason and current grant. For a resumable child, use `acp_send_child_task`
with `resume_child_id`; an omitted or empty message reopens the same child
without sending a prompt, so also omit `completion` and `intent_id`. The host reuses the saved session's agent, model, effort, target,
workspace, access, write scope and settings where the current grant permits;
supply only the child id, and never widen the saved write scope. Send a
follow-up separately. Never automatically resume an owner's deliberate
cancellation or replay a message with unknown delivery. If resume is unavailable,
report the reason and use a permitted transfer or replacement.

When provider calls are authorized and a remote failure is ambiguous, compare
one small headless request using the same installed CLI, model, effort and
account. Do not include the task prompt or workspace content. A successful
comparison proves only that request worked at that time; authentication,
configuration and local network failures do not prove a provider outage. The
host may use a tool-free provider probe during automatic recovery on supported
routes: an outage or rate limit increases backoff, authentication holds the
attempt, and an inconclusive result remains unknown.

Do not send model prompts as keepalives. An active-prompt timeout is different
from an idle open session. Keep bounded deadlines and existing reconciliation:
read the exact operation, preserve partial output, establish cleanup/effects,
then continue only a proven healthy session or start an allowed replacement.
Uncertain writers prohibit replacement writes. App restart does not imply
native resume, and a linked replacement is not the original connection.

For a terminal, cleanup-confirmed **read-only** council child whose exact route
cannot be reused, prefer the host's durable cross-agent transfer when those
tools are installed. Read the source child and its exact history head; call
`acp_prepare_child_transfer` with a stable idempotency key, the current role,
phase, source revision, fresh objective and acceptance. Preparation contacts no
provider. Inspect the ranked destination and skipped-seat reasons, then call
`acp_dispatch_child_transfer` once. A retry returns the same reservation; it
does not resend the prompt. Read the returned child and complete reply, record
the phase disposition with `acp_settle_child_transfer`, then continue. If a
receipt is lost, use `acp_read_child_transfer` by transfer ID or idempotency
key. An ambiguous dispatch retains its lane until exact child status and
effects are reconciled. Never infer no contact from a missing reply. This
transaction preserves role lineage and sends the current role brief plus a
bounded recovery checkpoint; it cannot promote a source result to approval.
An isolated writer can use the host's conditional same-checkout reassignment
when its exact release, effects and custody are established. Follow
[workhorse recovery](workhorse-recovery.md); an advertised capability alone
does not prove that a particular checkout is transferable.
