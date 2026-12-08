# Workhorse Owner Recovery

Main applies this when a Workhorse writer stops midway on admitted work.
Treat the stop as an uncertain outcome, not proof of failure: reconcile
before anything new and recover accepted state before repeating any action.

First observe the exact child's automatic-resume state. For a confirmed
unexpected failure, the host can reopen the same provider session without a
prompt: at most five attempts, 30–45 seconds between ordinary retries and
five minutes after the fourth attempt before the fifth. Wait while recovery is
active. If it reopens, read the failed turn and continue on the same child; if
it is held or exhausted, inspect the exact cleanup and try an authorized
resume before the same-checkout successor path below. Never automatically
revive an owner-cancelled session or replay an uncertain message. A timed-out
or in-flight attempt does not prove the previous process stopped.

## Scope

This contract governs **writer recovery**: continuing one admitted Workhorse
writer on the target it already owns, in the same logical seat, after an
interruption. The successor may use the same or a different owner-granted
harness and model: the logical seat preserves responsibility and checkout
custody, not provider identity. It does not govern a cross-seat responsibility
transfer, which has its own lane, eligibility rules, manifest and custody
record. The two lanes never substitute for each other in either direction: a
cross-seat
transfer that carries explicitly accepted work into a new seat's checkout
never implements this contract, and this contract never converts a recovery
into a cross-seat transfer.

## Reconcile First

Settle in-flight actions/effects and the single writer before replacement:
list and read the exact child (`session_state`/`turn_scope` `"all"`, paged to
null), match retained receipts and retained intent, join any completed prompt
response, and inventory writer effects against the owned checkout. An
uncertain or active writer holds the affected target; replacement waits for
the reconciled single writer. A cancellation needs explicit owner authority for the exact closure or a
separately adopted bounded standing rule, verified by first-party native readback; it is
not completion, rollback or writer release.

## Prepare a Separate Worktree

A refused target transfer does not by itself rule out a new isolated worktree.
Proactively inventory the old checkout and preserve its base, complete tracked
changes, relevant untracked work and full handoff in task-owned storage. Do not
change or delete the old checkout. Verify that the captured files were stable
and that the preserved changes apply to the chosen committed base. Record the
snapshot as a copy, not a transfer or proof of writer release.

Prepare this fallback while reconciling the failed operation, and keep unrelated
work moving. A separate checkout prevents writes to the same checkout; it does
not establish that an uncertain provider action, trusted-host process or
external effect stopped. Do not replay an ambiguous dispatch or perform a
conflicting successor action until its delivery and effects are reconciled.

## Fresh Owner-Granted Successor

From the reconciliation record, use the admitted existing isolated checkout
when its release and transfer are confirmed, or an admitted fresh isolated
worktree when transfer is unavailable or a fresh worktree is needed. For the
fresh route, carry the verified snapshot and complete handoff to the successor;
do not claim that it inherited the old checkout's custody identity. Same
harness and model are allowed, not required. A different harness, model or
effort needs an exact owner-selected current-turn tuple, Workhorse role
eligibility, fresh write admission and a ready route. Configuration or a past
grant alone does not select or admit that successor.

Verify the successor's new child/provider binding and actual target, then
continue only the bounded remaining work from the reconciliation record;
never replay or redo completed work. If a successor also fails, reconcile its
effects before choosing another eligible route; do not treat a retry as proof
of cleanup.

## Native Same-Checkout Reassignment

For an exact owner-selected successor, use native `acp_send_child_task` with
`reopen_child_id`, `target_mode: "isolated-worktree"`, its exact `agent_kind`,
`model_id` and `effort_id`, a fresh `intent_id`, the checkout's matching
`write_scope`, `completion: "settled"` and a fresh bounded continuation. A
cross-harness reopen requires explicit model and effort. This is a linked
replacement with a new prompt, not provider-native resume or replay.

For the host-ranked same-role transfer route, call
`acp_prepare_child_transfer` with the exact source child and history head,
role/phase/source revision, a stable idempotency key, fresh objective and
acceptance, and `write_scope`. Preparation contacts no provider. Inspect the
host-selected destination and skipped-seat reasons, then use
`acp_dispatch_child_transfer` with the transfer ID, a fresh `intent_id` and
matching `write_scope`. On an uncertain receipt, read the transfer by ID or
idempotency key and reconcile its recorded destination; never replay dispatch.
After exact result, cleanup and stable-effect readback, record the disposition
with `acp_settle_child_transfer` and the dispatch intent ID.

The native writable send still has no existing-target-path field. A request
naming `reopen_child_id`, a prepared transfer or a delivery receipt is not proof
of same-checkout custody. Require successful native readback tying the
successor to the recorded path and creator, prior child, incremented owner epoch
and retained-state digest, with `worktreeReused: true` on dispatch; then read
the exact child result.

## Conditional Capability And Refusals

These native paths exist in source, but same-path transfer is not globally
enabled. Consult the current `acp_get_turn_grant` and native tool contract: the
shared source default remains `dispatchCapabilities.targetTransfer: false`; an
applicable host writer-release route must currently advertise `true` and verify
the exact source's release/effect reconciliation and checkout stability. A true
capability is eligibility evidence, not proof of a particular handoff.

A source marked `reconciliation-required` remains fenced until the host
records a release for that exact writer and verifies its retained checkout.
The host may perform those checks while preparing a transfer or reopening the
checkout; a terminal-looking reply, cancellation request or capability
advertisement does not clear the fence. An uncertain or active source stays
held. When required native capability or evidence is absent, record that exact
route as operationally held. Source implementation does not establish package,
installed or live-route acceptance; do not announce upcoming enablement as
shipped.

Current-checkout writer transfer is refused by this transfer route. Provider
resume depends on the specific adapter and retained session; a source path is
not proof of live or installed acceptance. Already transferred or
legacy/unverified checkout identities, changed scopes, unstable, conflicting or
out-of-scope retained work, and prepared inputs on a retained handoff remain
refused. Never bypass native tools through raw CLI calls, state edits, symlinks
or source-root writes, and never pass a different clone off as the original
checkout.

A cross-seat responsibility transfer that moves explicitly accepted partial
work into a new seat's own isolated checkout is a different lane with its own
eligibility and custody record. It never implements same-checkout writer
recovery, and this contract never authorizes that transfer.

## Unchanged Boundaries

Shared capability, authentication or quota failures are environmental
blockers: report them and never cycle unchanged calls; each attempt must
test a changed hypothesis. Preserve explicit safety and domain review, and
Critic/Code Reviewer budgets; recovery never replaces a required independent
verdict with parent review.

See: [outage recovery](../orchestrator.md#standing-acp-error-recovery),
[interruption reconciliation](paired-role-workflow.md#custody-and-retries),
and [authority and targets](authority-and-targets.md).
