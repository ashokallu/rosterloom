# Workhorse Reuse and Agent Handoffs

This contract applies to every ACP assignment, including unassigned direct calls.

## Workhorse Reuse Contract

### Reuse open workhorse sessions

Before starting a workhorse, check for a healthy, eligible open session for the
selected role and model. Prefer a follow-up to that session for the next
assignment. A new assignment, stale workspace, or cold or unknown prompt cache
does not by itself require a new provider session. Create one only when the
owner requests it or no suitable supported existing session can take the work.

For an open session granted edits in the current checkout, reuse it after a
commit on the same branch. Send the next assignment to the existing child once
its previous prompt has settled. The agent already sees the live checkout.

Before resuming an isolated workhorse or sending it another assignment,
check the exact session's eligibility, activity, prior delivery, and checkout
against the committed source tip. Use the
[checkout refresh procedure](session-continuity.md#refresh-a-stale-isolated-checkout-before-a-follow-up)
when it is behind. Preserve the earlier edits, verify the refreshed revision,
and only then release the assignment. When the host starts a workspace-only
repair, observe the same session through repair and checkout verification.
An original assignment held for repair is still pending. Reconcile its exact
delivery before retrying, and keep it held while the host reports an unfinished
repair or an unverified checkout.

Refresh updates the existing workspace; unrelated
untracked or ignored files can remain, and a non-fast-forward or conflicting
change can block it. Check relevant retained files for the new task and preserve
them. If the owner requires a genuinely new worktree, do not describe refresh
as a worktree swap. Proactively prepare a separate worktree and preserve the
prior changes when the host permits; follow the recovery guidance for
reconciling delivery and effects before replacement. A separate worktree does
not by itself prove that the previous writer or its external effects stopped.

Before asking for authority to close a confirmed failed, task-owned session,
check the current request and the project's standing error-recovery rules.
Use applicable existing authority without asking again; do not extend it to
healthy, pending or unrelated sessions.

### Recover a failed assignment

- Main owns failure detection and follow-through. A terminal failure, missing
  startup, or completed reply with an incomplete required handoff is a routing
  decision. Reconcile the exact intent, prompt, receipt, session state, and
  retained checkout promptly. An owner nudge or an in-flight attempt is part of
  that evidence. A tool receipt, old tool activity, and silence are not proof
  of startup, delivery, or completion.
- Recover usable edits without waiting for another reply when the checkout is
  available. Verify the baseline and isolate changes from older work. Treat
  untested edits and an incomplete report as draft evidence. Use the same
  session for a handoff or continuation only when it is idle, has settled the
  prior attempt, and can safely accept the next prompt. Never replay an
  uncertain prompt or transfer the old writer's authority by inference.
- Prefer the same session. Refresh the exact child's health and delivery,
  resolve any recoverable route or scope blocker, and use the available safe
  retry, prompt-free reopen, or resume for that child. Check the result of each
  applicable recovery step. An active attempt, a transient wait, or a failed
  send on a repairable route leaves recovery in progress. Reconcile uncertain
  delivery and respect explicit revocation and provider cooldowns.
- Use a linked replacement as a last resort when the original cannot be
  recovered, unfinished work still needs a child, and the owner grant covers
  a fresh session. Use the host's exact predecessor link and preserve the
  prior session, checkout, and evidence. When supported, call
  `acp_send_child_task` with `reopen_child_id`, `recovery_first: true`,
  `message: ""`, and an exact send intent. The host derives the latest
  submitted prompt and checks its replay is safe. If the recovery-first route
  is unavailable or refuses, follow its recovery guidance. A plain reopen or
  an unlinked fresh session does not satisfy that check. Verify the replacement's
  own startup and read its complete handoff.
- Reuse an existing approval when its exact plan covers that replacement. When
  the owner has authorized a bounded fallback and the grant permits it, include
  that fallback in the original approval plan. If changed effects require a new
  grant or decision, surface that exact blocker or decision immediately and
  continue independent recovery. Never wait for the owner to identify a stalled
  session or tell Main which of its assigned work remains unfinished.

### Parent-controlled shared resources

When a resource limit must be enforced across agents, reserve or hold the
relevant lock or other enforceable lease before dispatch when practical; do not
rely on assignment wording alone. Tell agents which operations are restricted,
that the parent controls the resource, and how an allowed operation will run.
For a shared test lock, the parent can run an approved focused check while
holding it or deliberately hand off exclusive access for a named check. Do not
wait for an agent to finish work that requires a lock the parent is holding
without a coordinated release or a parent-run alternative.

Verify ownership before claiming control. A cooperative or advisory lock only
constrains participants that honor it, and a coarse lock does not enforce a
per-command limit after release. If the resource is already in use, coordinate
with its owner and preserve in-flight work; do not claim the lock is held until
acquisition succeeds. Reacquire or verify release at the agreed boundary. The
lock never expands the authority granted for the underlying operation.

## Assignment and Handoff Contract

### Continue an in-progress patch

When the owner directs a Workhorse to continue Main's implementation, end
Main's edits to the assigned scope. Pass the exact base revision, existing diff,
owned paths, verification results and remaining failures in one assignment.
For a separate checkout, use an admitted input transfer or give the Workhorse
an authorized path to the diff and verify that it can read and apply it.

Once the current grant and inputs are ready, the next action is the ACP send.
If a required input or capability is missing, report the specific blocker.
Treat an accepted send as pending until the Workhorse confirms it has the
patch. A reply that lists planned work without a result or a concrete blocker
leaves the assignment open. If the turn is settled and the exact session is
healthy, ask that session to continue. Main owns integration and verification
after the Workhorse returns.

### Queue owner steering on the same child

When the owner asks to send a follow-up to a busy child, queue it immediately
through `acp_send_child_task` with that exact `child_id`, a unique
`intent_id` and `completion: "accepted"`. Carry the current grant and
required write scope. The active prompt keeps running. Busy status alone is
expected and is never a reason to defer the send or create a new child.

For a follow-up to a different writer on the same current checkout, follow
[shared checkout scheduling](dispatch-and-acceptance.md#schedule-writers-on-the-same-current-checkout).

Verify a queued receipt and retain its message ID. Call
`acp_manage_queued_followup` with `action: "read"` and that exact child and
message ID to verify the queue state or local dispatch, then read the exact
prompt through its complete reply. If the tool refuses or delivery is uncertain,
reconcile the receipt and report the actual blocker before retrying.

### Set a clear completion handoff

When assigning work, tell the agent to continue within its granted scope until
the assignment is complete or a concrete blocker or required decision prevents
further progress. A plan or statement of intent alone is not a completion
handoff. Ask for the completed work, relevant verification, any remaining
blocker or unfinished work, what was not done, what is uncertain, and what
the next agent must not redo. Progress updates are welcome; they do not replace
the final handoff. Never pressure an agent to claim completion or act outside
its authority.

### Preserve agent reports in handoffs

Read complete results yourself before joining. When passing an agent's output,
report, or document to another agent, deliver the complete original unchanged,
especially critic assessments, architecture plans, and code reviews. The
coordinator may add separate directions, but
must not replace it with a summary, excerpt, or filtered findings unless the
owner explicitly asks for that. Prefer a permitted file or artifact that the
recipient can read; otherwise send the full text through an authorized route.
Retrieve every page and verify the complete artifact when its metadata supports
that check. If the full report cannot be delivered safely, say so instead of
claiming it was delivered. A local send receipt alone does not prove that the
recipient read it.

### Reviewer-to-Workhorse handoff

- Before sending a repair assignment, retrieve the complete response from
  each reviewer whose findings inform it. Follow every artifact page and
  verify the byte count and digest when provided.
- Forward each original verbatim or give the Workhorse verified access to
  the unchanged artifact. Keep file ownership, requested fixes and Main's
  judgment separate. A priority list or a cleaned-up copy cannot stand in
  for the original.
- As reviews arrive, give the assigned Workhorse each additional complete
  original. If an earlier assignment omitted or changed a review, correct
  the same handoff before using the repair. Verify recipient access and
  recognition of the originals. If access is blocked, report that blocker
  and hold the affected work.

Keep a reviewed checkout stable; pass the complete original review report
unchanged to the repair owner. For role-assigned work, load
[dispatch details](round-execution.md#review-handoffs-and-dispatch-details).

### Investigator reports for Workhorses

When a Workhorse needs an Investigator's findings, retain the complete original
report as a durable artifact inside the authorized evidence boundary. Keep an
existing complete artifact when suitable, or save the full report as received,
including every page, without edits or omissions. Choose a permitted
[handoff route](authority-and-targets.md#existing-file-handoffs-and-route-selection)
that gives the receiving Workhorse access. Verify artifact completeness and
recipient access before the dependent work proceeds.

Forward the original report unchanged through the artifact or an authorized
transfer of its full contents. Put any instructions, context or Main's assessment
alongside it as separate material. If the complete artifact cannot be retained
or delivered within authority, surface the blocker and hold the dependent work.
Main verifies the evidence and owns the integration and final decisions.
