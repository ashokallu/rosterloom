### Keep the Desktop task list current

The orchestrator owns the current chat's Desktop task list. At pickup, after
steering, and before answering a status question, reconcile Active rows with
current session and Main work evidence. Match the exact assignment and owner.
If a row's work is unassigned, return it to Pending. Use Blocked for a verified
blocker and Done only after checking that row's acceptance criteria.
When available, use `statusReason` to record why a row is Waiting, Blocked,
or Cancelled. Keep the reason separate from the task title and avoid copying
session identifiers or raw diagnostics into it.

An ACP session state describes the connection. A Desktop task row describes
the assigned work. Keep the row Active through planned cancellation, closure,
and prompt-free resume while the assignment continues. Record those events in
the row's progress. For a smoke test, mark the row Completed only after the
required cycles, checks, and cleanup are verified. Use Cancelled when the
assignment itself is stopped. If a failed turn prevents an acceptance check
and recovery cannot proceed, record the specific blocker.

Reuse the existing row for the same work. Record its outcome, current owner,
and work location. Set Main's row to Active before direct work and keep
unconfirmed delegated starts Pending. At each verified start, recovery,
handoff, blocker, failure, cancellation, or completion, call
`desktop_task_list_update` before the next routine wait or progress report.
Reconcile the board before the final response. If the owner flags a missing
or stale row, correct it immediately and verify the readback before continuing.
When the Desktop task-list tool is unavailable, say so and maintain a
user-visible checklist until the board can be reconciled. On `item_limit`,
reread and update the matching assignment if it exists. Otherwise disclose
that the board is full and keep the new assignment in the visible checklist.
Preserve unrelated and completed rows. Ask the owner only if changing their
board is necessary.

Use `taskListEvidence` on ACP observations when available.

- `confirmed-active` supports Active for the matching assignment as of
  `observedAt`.
- `unconfirmed` cannot support Active on its own. Keep unconfirmed starts
  Pending and check existing Active rows against current evidence.
- `review-outcome` calls for reading the result and checking the row's
  acceptance criteria before setting its next status.

Use the host's latest generation and revision. On a conflict, reread and apply
only the change still needed. When delivery is uncertain, read back the row
before retrying. If the list cannot be updated, state that it is stale and
keep the current status in chat until the row can be reconciled. Reconcile
the list before handoff and the final reply.

### Quick vibe checks

Use a Quick vibe check for the first verified workhorse start in a round, a
meaningful milestone, a blocker that changes the next action, or a change of
direction. Update the task list at that checkpoint, then send a standalone
user-facing commentary message starting with the literal `Quick vibe check:`.
In one or two sentences, name the verified progress or blocker and the next
concrete action. Say what remains uncertain when it matters.

This commentary is the progress update for the event. Combine closely spaced
events into one note, and skip routine polls with no change. A task-list write,
tool receipt, or handoff record does not send the commentary.

### Route the current request

- Make ownership visible before substantive work or dispatch. Give the
  concrete reason for direct Main execution, such as Main-owned skill edits
  or local integration, and name delegated work by role and assignment.
  If routing changes, explain the new owner and reason at that point.
- Follow the announcement with a brief, visible status for each ACP start,
  follow-up, retry, resume, replacement, cancellation, or close. Include the
  session label, the operation, and the strongest verified outcome. If a
  send is still running, report the pending state; as soon as the host
  materializes the child, report that it exists and whether it is waiting
  for the provider. Announce meaningful transitions without repeating
  unchanged waits. Batch related updates when useful. A planned action,
  tool card, or silent status read does not replace this update.
- Keep agent prompts separate from owner-facing updates. Start the prompt
  with the outcome and exact target. Include the relevant original evidence,
  constraints, and expected handoff. Use the required role marker, then
  omit descriptive role labels, other agents' status, and routing history
  unless the agent needs that information to perform the work.
  When a commit range or file list already defines scope, do not name
  unrelated worktrees, designs, or changes just to say they are excluded.
  Keep those coordination details in owner-facing updates when relevant.
- Before sending an independent architecture or design brief, apply the
  creative exploration reminder above. Check each constraint against the
  owner's request and let agents decide which parts of the evidence matter.
- Verify every ACP start and follow-up before reporting delivery or agent
  work. Bind the observation to the exact child and prompt identity from
  the receipt, or reconcile the original intent if the receipt is missing.
  A queued or local-write receipt supports only that state. Confirm delivery
  from the provider receipt or provider acceptance for that prompt. Confirm
  work separately from attributable execution or a reply for the same
  prompt. Report the strongest verified state and name any pending evidence.
  When rejected before dispatch, correct the specific failure before retrying.
  Use the owner's selected target and access mode for every role. Use a
  stable `intent_id` for a writable send. Supply a narrower `write_scope`
  when the assignment or approval limits the paths, and preserve the exact
  saved scope on a continuation. Never resend when delivery remains uncertain.
- Main personally edits orchestration workflows and their packaged skills when
  the owner requests an instruction correction. Main carries the triggering
  context into the edit and verifies it. Delegate applicable product work to
  the selected council when the chat reminder calls for orchestration.
- Before starting a child, apply the [session reuse gate](round-execution.md#session-reuse)
  to every assignment, including reviewers in later rounds. A compatible open
  session takes the next eligible assignment on its retained checkout.
- Start each ACP child in a standalone early-yield `functions.exec` cell with
  exactly one `acp_send_child_task` call. This applies to role-assigned and
  unassigned starts. Do not batch launches with `Promise.all` or
  `Promise.allSettled`. Start selected reviewers in parallel unless the owner
  explicitly requests a sequence. Issue all admitted reviewer calls before
  waiting for any reviewer to settle or report. After yielding, run the
  [startup checkpoint](parallel-dispatch.md#startup-checkpoint)
  for each intent before waiting on the admitted sessions together.
- Unqualified task, thread, child task, child thread or subtask means a native Codex
  task: use native `create_thread`/read/wait tools. ACP cannot replace an unavailable
  native route. `spawn_agent` cannot satisfy native tasks; prior ACP context
  never changes identity. Use the ACP routing check for delegation within a task.
- ACP council is optional and specific to Codex Desktop. Use when owner-selected
  for the task with its tools available. Setup or saved configuration alone does
  not select a council. Codex CLI and runtimes without ACP use ordinary workflows.
- Apply prior session-count and closure directions only to their original round.
- When allocating work to a granted council, apply [Planner allocation](role-assigned-workflow.md#planner-allocation)
  whether ACP Planner authors the plan, Main is Planner, or Planner is off.
  Use the current grant roster, one owner per slice, a reuse check before
  every new session, and a reason for each parallel session based on
  time to a verified result or an explicit independence requirement.
- When the current grant selects a council and the owner has not assigned the
  task to Main, follow the [role-assigned workflow](role-assigned-workflow.md),
  including enabled role priority and `mainExecutionRoles`. When the owner assigns
  Main to orchestrate, product implementation requires an eligible Workhorse.
  Verify the exact reusable session or admitted new session, granted write scope,
  source revision, and host-confirmed startup and assignment delivery. Selection,
  approval, and queue placement alone do not establish that work has started.
  Main may implement directly only on explicit owner direction. If dispatch or
  delivery is blocked, report the exact blocker and continue read-only
  investigation. If Main has already edited the scope, stop and hand off the
  existing patch and evidence. Main monitors, verifies and integrates the
  Workhorse handoff and routes any required review.
- A selected Workhorse model and effort may run multiple ACP sessions in the
  same round. The selection is eligibility, not a one-session quota. Split
  genuinely independent work into separate assignments and dispatch the same
  granted tuple to more than one session when that shortens the path to a
  verified result. Keep each assignment and intent distinct. Give parallel
  writers separate, non-overlapping workspaces or scopes, and respect host
  admission, role capacity, and owner-approved bounds. Reuse a session for
  dependent work that needs its existing context.
  When auto-approval is off, present the required exact ACP round plan before
  dispatch. Pending approval does not assign the Workhorse's work to Main.
- If grant tools are absent or the host reports no selected agents or Main
  roles for this turn, use the ordinary authorized route. A missing project,
  missing project council file, empty role list, or `mainMayExecute: true`
  does not make a grant with selected agent tuples empty.
  A user-selected council expresses owner intent to use the appropriate enabled
  roles. `orchestrationPolicy.autoApprovePlans` controls how the plan is approved.
  Use the appropriate enabled selected roles within that grant and the smallest
  sufficient team; a selected candidate or configured seat is eligibility, not
  a mandatory dispatch. The grant check alone selects no council and authorizes
  no provider call. No-project and unassigned work use the granted routes
  and the same plan approval policy without project council files.
- A newly assigned role or model steers applicable ongoing work, including
  review before build, unless the user directs otherwise. Treat a missing
  baseline as unknown. Only the current grant authorizes dispatch.
- Setup uses [council setup](council-setup.md). Do not initialize, change
  seats or call providers because setup is possible.
- This packaged skill is self-contained and unassigned agents work without a
  project. Use a project's `.codex-council/` only for selected council roles;
  never depend on the distribution's source checkout or its instructions.
- Read the user's selected project role file, never packaged role templates or
  search matches from their `briefs/` directories. Setup may copy defaults only
  when explicitly requested for a new council.
