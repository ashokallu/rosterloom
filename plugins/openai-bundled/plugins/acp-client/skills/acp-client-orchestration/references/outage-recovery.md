# Task-First Council Recovery

The [orchestrator contract](orchestrator-contract.md#smart-council-orchestration)
owns the execution boundary: when a role is explicitly in `mainExecutionRoles`,
Main must assume that role and read its brief; when `Main` is not checked on
unselected roles (or for a valid effective declaration with zero seats across
all roles), Main performs its non-delegated task work directly without needing
to fit into a council role or read role briefs (optional) while using
`enabledRoles` (`critic`, `code-reviewer`, etc.). Enabled ACP roles that are
unavailable or have unknown configuration hold/queue/reassign their bounded ACP
work; loss of tools/grants/admissions does not relabel an enabled ACP role
ordinary or convert Main self-review into an independent verdict. Ordinary
non-council work, including Codex CLI, keeps its own authority.
Preserve progress. Healthy pending work is not an outage or proof a writer stopped.

## Classify the interruption

Inspect exact operation state, grants/admission, available replies, writer state
and the host error. Distinguish working, closed, authentication/model failure,
permission denial, transport failure and unknown state. A failed send or missing
reply does not prove no session exists or no effects occurred. Availability
triage is Codex coordination; product diagnosis remains specialist work.
Retain observations separately from the suspected cause and report the next step.

## Failed turn in an available session

When a model reports a failed turn, read its result and check whether the exact
session can accept a follow-up under the current grant. Respect owner
cancellations and observe any host repair already in progress. If the session
can take the follow-up, send one concise nudge before trying other recovery.
For example, “Continue your assigned task from the current state. Check what
already happened and hold any action whose prior delivery or effects are unclear.”
Keep the original assignment and authority. Use the nudge to inspect and continue
from known state. Never replay a prompt with unconfirmed delivery or repeat
actions with uncertain effects.

Observe the follow-up and read its complete result. A send receipt alone proves
neither delivery nor recovery. Reconcile uncertain nudge delivery before another
send to that child or any replacement. If delivery fails or the nudge fails to
restore progress, use [session continuity](session-continuity.md) for supported
resume or recovery. Send only one nudge per interruption, even if its turn fails.
If the session is unavailable or cannot accept a follow-up, report that state
and use the same recovery guidance.
Reconcile prior delivery and effects before any replacement or successor writes.

## Reuse a retained writer before opening another

A follow-up to a retained isolated writer may omit `write_scope`. The host then
recovers the verified saved scope and still needs a stable `intent_id`. It never
infers whole-target access, widens the grant or bypasses a role. When the saved
scope cannot be proven it refuses with `WRITE_SCOPE_UNVERIFIED` and
`not-dispatched` before provider contact. Read the exact child and intent, then
resend the original scope and intent on the same session. A different explicit
scope is judged against the saved one as before.

Pick the evidence route before a new session. Use `refresh_workspace` for a
committed revision on an idle session; scoped project-folder sandboxes refuse it
with `PROJECT_FOLDER_ISOLATED_SCOPE_UNSUPPORTED`; that is a refresh limit, not a
reason to open another provider session. Frozen evidence, including an
uncommitted patch, reaches an idle retained sandbox through the host-owned
per-intent slot `.codex-evidence/<intent_id>/<name>` when the adapter can prove
the live guest sees the file (the Claude adapter can). Send `inputs` entries with
a single plain `destination` name, `working-baseline` purpose and either an owned
artifact identity or a checkout file with its `expected_sha256`, plus the saved
`write_scope` and a stable `intent_id`. The host freezes and verifies the bytes
and refuses a collision, a hash mismatch, a changed scope or an unattested guest
before any provider contact. An exact replay of the intent sends nothing again,
and earlier slots and the creation-time manifest are never rewritten. A busy
session refuses with `retained_evidence_requires_idle`. Adapters without live
attestation still refuse with `input-route-unqualified`,
`reason: retained-sandbox-inputs-unsupported`, `not-dispatched`, naming the
alternatives. Never overwrite files behind a live checkout.

An exact completed reply stays exportable while a later prompt queues. The host
checks the hash chain from the recorded frame and refuses only when that frame
changed. Wait for idle only when the export itself reports a change.

## Bound recovery

A known missing write route, unsupported selector or absent grant needs zero
futile retries: record its structural blocker once and recheck only when inputs
change. Use evidence-directed recovery for other interruptions without imposing
an arbitrary attempt or time cap. Do not kill a working session or wait blindly.
Never repeat unchanged
authentication, quota, permission or reconciliation failures in fresh sessions.

Apply the [Claude cache guidance](session-continuity.md#claude-code-cold-session-rule)
without paid recovery summaries or keepalives. Prefer a healthy compatible
same-role session even when its cache is cold; use an eligible
configured/granted/admitted alternative under the supported selection rules.
Reconcile prior delivery and effects before replacement. Each attempted route
must test a changed hypothesis or enable the remaining work, within any limits
the owner explicitly set. Do not automatically exhaust every standby. If attempts add
no new evidence, change approach or report the precise blocker.

A neutral source packet may repair access limits; disclose its omissions.
Read-only routes cannot implement edits, and judges cannot become writers.
Do not enable disabled agents, substitute model/effort, alter credentials,
change admission or broaden effects. Keep healthy assigned work delegated.

## Original task takes priority

Substantial adapter repairs, account changes, installations or restarts must
not replace the user's objective. If ACP repair is itself the requested task,
route its product investigation normally. A width/quorum conflict is a
selection-shape issue; do not lower quorum or dispatch unwanted fan-out to
hide it. Disabled architecture cannot waive a required design decision.

When no eligible ACP route can complete a selected populated assignment, name
the unavailable capability and queue, reassign within policy or hold/escalate.
No standing Main producer exception or silent reduction of required coverage.
Keep unrelated ready work moving. Missing authority, uncertain writers or
mandatory proof hold their affected actions; recovery grants no new effects.

When dispatch, reuse, or evidence delivery behaves unexpectedly, first restore
the affected assignment through a supported route. Reconcile the exact intent,
prompt, delivery and checkout before any retry. Before replacing an eligible
session, check that it can receive and verify the new evidence under its saved
access. Evidence from an earlier assignment does not establish that the session
cannot receive a new artifact. When the retained route requires an explicit
write scope, pass the exact saved scope. Keep other assignments running.

Once the assignment is safely progressing, route an authorized, bounded
root-cause task to an available Investigator or Workhorse. Give them the failing
route, observed receipts and successful recovery. Keep the investigation and
repair separate from the original assignment and its frozen evidence. Add a
focused regression check and record the verified repair in the owning workflow.

## Prevent overlapping writers and retain results

Before replacement or any authorized successor writes, prove the old
writer never started or stopped/released its target and reconcile partial changes.
An uncertain writer holds the affected action. Cancellation requires exact live
authority; completion or a deadline alone is not permission to cancel.

## Owner-authorized failed-session cleanup

An explicit owner instruction can give the orchestrator standing authority to
cancel confirmed errored, unusable ACP sessions owned by its task, including a
scoped project workflow. Apply that authority without asking for per-session
approval. It grants no closure authority over healthy, pending or unrelated
sessions; silence, a timeout, cache expiry or a missing list row alone is not
proof of failure or ownership.

Main Codex owns recovery. Bind the exact child and operation, verify ownership
and failure, preserve complete artifacts, partial output, diagnostics, diffs and
unfinished obligations, then cancel through the first-party ACP tool. Read the
exact child back to verify terminal state and cleanup. Keep an uncertain writer's
reservation held until its jobs and effects are reconciled; cancellation is not
rollback, writer release or evidence of success.

For a session lost or closed midway, recover accepted artifacts with their
original identities and label partial output as evidence only. Assign a named,
eligible successor the bounded unfinished work and acceptance criteria with fresh
grant, admission and lineage checks. Main remains responsible until that
assignment is accepted and its complete result and required verdicts are joined.
Never convert a partial reply into a completed result or independent vote.

| Observed case | Required action |
| --- | --- |
| Exact task-owned session is errored and cannot continue; standing owner authority exists | Preserve evidence, cancel without another approval question, and verify cleanup. |
| Errored writer has partial or uncertain effects | Cancel under that authority, retain its reservation and reconcile jobs/effects before replacement or integration. |
| Session is active, silent, timed out, cold or missing from a list without confirmed error/ownership | Retain the ordinary observation and authority gates; do not infer permission to cancel. |
| Creation outcome or task identity is unknown | Stop mutations and reconcile the exact attempt; never manufacture a replacement. |

Keep reports, decisions, diffs, checks and dissent in existing task records.
Reuse valid evidence with honest original attribution; refresh changed source,
grant or artifact bindings. Never retag an old reply as produced under a new
grant, convert partial output to completion, or restart completed discovery
merely to populate a replacement session. Handoff facts and only unfinished work.

## Verification stays honest

A missing required judge in a populated council holds/queues/reassigns the
assignment. Verified-empty Main inspection is labelled `self-reviewed-only`;
it never supplies an independent vote, satisfies quorum or overrides dissent.
Missing independent proof remains `Pending Verification`; effects explicitly
requiring that proof stay held. Use available required judges and consume their
complete results before claiming acceptance. Review grants no effect authority.

## Offline evidence contract

The version 3 checker accepts explicit assignments, demand, running ownership
and complete result/check bindings. It rejects legacy `recovery` and parent/self-
review fallback. Reconcile actual runtime effects before constructing the next
authorized assignment.

The historical version 2 inspector models supplied recovery assertions; it neither authorizes effects
nor proves runtime state. Its role-level parent fallback is legacy behavior that
does not authorize populated-council takeover. Unsupported approved routes stay
held pending executable alignment. Record actual evidence without fake votes,
raw bypass, unwanted staffing or fabricated failures. Ordinary non-council work
uses its own checks, never manufactured grant packets.

The resolver accepts `seatFailures` observations in version 3 packet context as
well as in the historical version 2 inspector. The other recovery/fallback fields
below describe version 2 only; do not submit those as a new execution or acceptance
packet. An observation excludes a failed seat without authorizing any effects:

- `seatFailures`: unique configured `{role, seat, reason, evidence, threadId,
  turnId}` observations exclude the exact failed seat for that role. Workhorse
  records also require `writerState: released | not-started | uncertain`.
  Never invent a failure to select a preferred route or shrink fan-out.
- `recovery`: unique `{role, reason, diagnosis, evidence, outcome, attempts,
  threadId, turnId}` records; `attempt-failed` requires `attempts: 1`,
  `not-applicable` requires `0`. Worker recovery also requires `writerState`.
  Missing recovery yields `nextAction: diagnose-availability`; that is
  availability coordination, not permission for product execution.
- Legacy fallback representation uses `parent:codex` with artifact/dependency/
  ownership/readback fields. Existing `parentExceptions` fields grant no standing
  producer exception for selected populated work. Do not fabricate one to pass.
- `selfReview: {artifactId, complete: true, verdict: pass | revise, reason,
  checks: [{check, result: passed | failed | not-run}]}` belongs to the exact
  phase result, never independent `judgements`. Passing self-review requires
  nonempty checks all observed passed; unresolved dissent prevents acceptance.
- Results separate `localWorkComplete`, `independentReviewComplete`,
  `verification`, `pendingVerification`, `effectsBlocked` and `readyToClose`.
  Degraded effects need an actual policy/owner basis for
  `requiresIndependentReview: false`; never set it just to pass a check.

## Durable context and reconnect

Read the exact child's recovery capabilities and required history/artifact pages.
Supervisor reconnect, linked checkpoint replacement and provider-native resume
are different capabilities. Do not infer any from a session ID or promise
restart survival for an unqualified route. No automatic prompt replay.

After cleanup and fresh exact eligibility checks, use a supported healthy
connection or linked replacement. For a terminal read-only child that cannot
be reused, follow [session continuity](session-continuity.md) for the implemented
durable transfer tools when exposed. Preparation alone is not provider contact;
ambiguous dispatch must be reconciled by its recorded child/transfer identity.
Writable transfer remains held until its effects and write ingress are verified.
Bounded retention grants no new prompts, deadline extension or renewed grant.
