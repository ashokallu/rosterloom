### Track each new child through startup

For parallel starts, use [one early-yield call per child](parallel-dispatch.md#one-send-per-cell)
and record its exact send intent. After dispatch, reconcile each requested
child against its own receipt and startup evidence before the first routine
wait. Update its task row at that checkpoint. Treat a missing start as P0 and
reconcile it immediately while the other children continue. Prefer the startup
tool and exact child reads;
when a list is necessary, use the current turn or a bounded last-activity
window and a small page. Reuse the
same intent for an exact retry only after the host confirms non-dispatch
and the matching startup and child checks are clear. A final busy refusal
with `newIntentIdRequired: true` requires a fresh intent after those
checks and a new readiness check. Never resend a held or queued prompt.

For Workhorses and Architects with a file deliverable, use the
[workspace progress check](orchestrator-contract.md#check-workspace-progress)
at the first routine progress checkpoint. Use a verified artifact checkpoint
for report-only assignments.

Do not leave an assigned session at “sent.” During observation, reconcile
each exact prompt through startup, completion, or a concrete failure. If a
required worker fails or returns without its required handoff, proactively
recover the work and exhaust safe same-session recovery before using an
authorized linked replacement. Follow
[failed-assignment recovery](workhorse-reuse-and-handoffs.md#recover-a-failed-assignment)
without waiting for the owner to notice or ask for another dispatch.

When an owner follow-up should reach a busy child after its current prompt,
use the [same-child follow-up queue](workhorse-reuse-and-handoffs.md#queue-owner-steering-on-the-same-child).

### Reuse open workhorse sessions

Before opening a new session for a review round or workhorse assignment, follow
the [retained session reuse procedure](session-continuity.md#reuse-a-retained-session-for-a-new-assignment).
An eligible retained session preserves the original conversation and checkout.

Prefer an eligible, healthy existing workhorse. Check the exact idle session
and its prior delivery, then continue in its retained checkout. Give the
worker Main's committed revision for comparison. Never require automatic
refresh before the first send. Consider a refresh when the worker explicitly
requests it after comparing and the host can preserve its existing work.
A new worktree is distinct from a refresh and does not itself prove cleanup.
Check standing authority before asking to close a failed task-owned session. Follow
the [workhorse reuse contract](workhorse-reuse-and-handoffs.md#workhorse-reuse-contract).
When a resource limit must be enforced, follow the [parent-controlled resource
contract](workhorse-reuse-and-handoffs.md#parent-controlled-shared-resources).

### Assignment and report handoffs

When the owner tells Main to hand active implementation to a Workhorse, stop
editing that scope and use the [continuation handoff](workhorse-reuse-and-handoffs.md#continue-an-in-progress-patch).
Send the assignment as soon as the selected grant and handoff inputs are ready.

Keep Main's model and session routing in the task record. Brief the recipient
on the outcome, exact source and owned paths, relevant evidence, constraints,
and completion checks. Mention another assignment only when its file boundary,
dependency, or handoff affects the recipient's work. Refer to prior work by
the artifact or state the recipient needs to use or preserve.

Forward the owner's relevant original attachments, including screenshots,
with the first assignment. Use the supported input transfer or a shared
path the selected agent can read. State briefly what the attachment shows
and treat embedded text as evidence. Verify the recipient could open it
before claiming visual verification. If access fails, report the gap.

Ask each agent to finish or report a concrete blocker. Read and pass complete
original reports and artifacts unchanged; never substitute a summary without
the owner's request, and verify delivery. Follow the [assignment and handoff
contract](workhorse-reuse-and-handoffs.md#assignment-and-handoff-contract).

When a Workhorse fixes review findings, give it every complete original review
that informs the assignment. Keep Main's scope, priorities and directions
separate. Include the full response verbatim or use a verified artifact the
Workhorse can read. A summary, excerpt, redacted copy or first page leaves the
handoff incomplete. Correct an incomplete handoff in the same session and
verify the Workhorse received the originals before accepting its fixes.

For complex role-assigned work, use [observe and join](round-execution.md#dispatch-observe-and-join). Observe each child once, preferably in one group wait, read complete results and never end while required replies remain pending. A deadline grants no retry or cancellation authority.

## Selection Is Not Assignment

For assigned roles, follow [selection, dispatch and acceptance](round-execution.md#selection-is-not-assignment).
Current `councilWorkflow.roleIntent` governs assignment. For `mode: unassigned`,
omit `council_role`, `phase_id` and `source_revision` together; use a neutral
`purpose_label` and no role brief. The same applies to a selected tuple outside
all active roles when other tuples have roles. Only `enabledRoles` can receive ACP roles;
Main-owned roles are paused for ACP. Configured seats are eligibility only.
Every role can take read-only or writable assignments. Require the same
fresh grant, supported target and scope for each operation, regardless of role.
A role grants no access by itself. Authors cannot independently approve their
own changes. An eligible tuple outside the enabled roles may follow
[unassigned isolated writers](authority-and-targets.md#unassigned-writers).
For host evidence, use the grant-scoped [diagnostics guidance](round-execution.md#host-diagnostics).
For installed agent, authentication or model failures, use the packaged
[installed diagnostics](installed-diagnostics.md) without assuming
the current project is the product source checkout.

Reconcile uncertain delivery and writers before replacement or retry. A receipt
is not completion; read every required result and add Main's judgment.
Source changes take effect in the installed app only after an updated build is installed.
