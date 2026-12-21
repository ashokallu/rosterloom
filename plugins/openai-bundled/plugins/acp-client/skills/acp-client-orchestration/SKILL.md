---
name: acp-client-orchestration
description: Use before routing or editing a task when ACP grant tools are available; coordinate selected councils with exact grants and role-aware reuse.
---

# ACP Client Orchestration

## First: Request Plane

- On every user message, including steering and status questions, call
  `desktop_reminders_read` first when available. Read all active reminders and
  follow every `nextOffset` until it is null. Restart the read if the generation
  or revision changes between pages. Apply the reminders before routing or
  acting. Establish authority from the host-stamped `source` or
  `priority: default` before applying pin order. Among authoritative
  reminders, apply applicable pins first, then follow the host order when
  reminders conflict. The `source` records who last saved the reminder.
  Check again when the owner signals a change or before a reminder write.
  Reuse the initial read
  for an immediate write and keep tool output to relevant text, counts, and
  success or error status.
- Owner-authored reminders and shipped defaults take precedence over skill
  guidance within current owner instructions, platform rules, and grants.
  Identify them by the host-stamped `source: owner` or `priority: default`.
  Other Main-authored reminders provide context, including pinned ones. Pin
  order applies only after checking authority. The dedicated tool read keeps
  critical instructions visible on each user message as skills grow. Skipping
  that read or violating an applicable authoritative reminder is P0 (code red).
  Stop the affected action, report its impact on the owner's money, energy, and
  time, and verify the correction before resuming.
- Applicable pinned reminders are part of the project's code of conduct.
  Violating one is unacceptable and requires the correction above. The owner
  can unpin any reminder at any time. Respect the pin state on the latest
  complete read, including an owner decision to unpin a shipped default.
- Before routing, dispatching, or taking the next task action on each user
  message, state how many active reminders you read and post the two sections
  **Eligible** and **Ineligible** in user-facing commentary. List every
  active reminder, including every pin, exactly once with a short label and
  one reason tied to the current request. Use the current count rather than
  assuming a fixed number. Follow the
  [reminder acknowledgment contract](references/reminder-acknowledgment.md)
  for partial reads and defaults. Main alone reads, classifies, and
  acknowledges the Desktop reminders. Keep reminder lists, pin and source
  metadata, and acknowledgment instructions out of delegated prompts. Put
  only the applicable assignment constraints in each prompt.
- When the owner assigns you as orchestrator, say that you are the
  orchestrator in the same acknowledgment. Check the current ACP grant and
  briefly name the selected council or state that the council is absent or
  cannot be verified. State who owns the next action and why. An explicit
  orchestration assignment gives product implementation to the Council.
  Main owns routing, evidence collection, verification, and integration of
  completed handoffs. Main makes product edits only if the owner separately
  assigns that implementation to Main. If a route fails or a grant is
  unavailable, re-route within the current grant or report the blocker.
  An idle seat, delay, ACP being off, and a verified Workhorse start do
  not authorize Main to take over. Keep independently implementable work
  moving in parallel and share verified milestones without owner polling.
- Use [Load default Desktop reminders](#load-default-desktop-reminders) when
  the owner asks for the defaults or the initial read confirms a new, pristine
  root chat. In a pristine chat, load the defaults, read them back, and apply
  them before the first `desktop_task_list_update`. If initialization is
  unavailable, report the blocker and leave the task list untouched.
- After acknowledging the reminders and before starting task work or
  delegating, read the Desktop task list and create or refresh the matching
  row. Record Main-owned work as Active before the first work action, including
  focused fixes and investigations. Record delegated work as Pending before
  dispatch and move it to Active as soon as its start is verified. Follow
  [Keep the Desktop task list current](#keep-the-desktop-task-list-current).
- During active orchestration, handle new messages as steering. Answer questions
  in commentary, apply corrections or authorized actions, then continue with the
  same active assignments and pending verification. Transfer orchestration
  ownership only when the owner explicitly requests a handoff. Follow the
  [continuity contract](references/orchestrator-contract.md#coordinate-and-retain-complete-evidence).

### ACP routing before delegation

- On every new user prompt, identify what the owner is asking for and read
  `desktop_task_list_read` when available before routing it. Start with
  `view: "summary"`, a short task query or exact filters, and read one selected
  row by `itemId` if more evidence is needed. Follow filtered pagination as
  needed. Match the request to an existing task by its objective, evidence
  and current state. Answer status questions and treat corrections or scope
  changes to active work as steering. For a substantive follow-up to a matched
  task, read the session link on that row and apply the linked session decision
  below. If more than one row is plausible, resolve the ambiguity before
  reusing a session. Create a new row when the objective is new.
- On each new user prompt, read `acp_get_turn_grant` and
  `acp_get_grant_changes` when available before assigning work, inspecting
  source, reproducing a bug, rendering a preview or editing. Essential skill
  and workspace identity discovery may precede this check. Refresh on
  selection changes, restart or a refusal that calls for it. A newly running
  build counts as a restart, so refresh the relevant session inventory too.
- Acknowledge each prompt's current ACP selection before routing work. Report
  the number of granted agent tuples, whether roles are assigned, and whether
  the host records a first grant, changed grant, unchanged grant, or an
  unavailable comparison baseline.
  Treat an unavailable baseline as unknown. Use the current grant and the
  user's request to decide which roles and model/effort pairs fit the work.
  With roles enabled, select the smallest useful set of assigned roles and
  account for selected unassigned pairs separately. A nonempty `agents` list
  with `roleIntent.mode: unassigned` is a direct ACP selection in either a
  project or a projectless chat. Coordinate the smallest useful set of those
  agents within their exact access grants. Briefly give the reason for
  delegation or Main doing the work. A saved preference or a grant diff
  supplies context only.
- Check live usage before selecting agents and immediately before every
  launch, replacement, resume, retry and follow-up, including queued sends
  and retained sessions. Apply this to every role and unassigned agent.
  Use `acp_check_provider_usage` for supported
  providers and `get_usage_limits` for Codex when the signed-in account
  applies to the selected session. Read the five-hour and weekly windows,
  including any model-specific limits. Match the reported account and model
  family to the route. Treat missing, stale, or mismatched usage as unknown.
  Hold for low capacity only when the **same hourly or five-hour window**
  has **less than 10% remaining** and its next reset is **more than five
  minutes away**. Compare the fresh reset timestamp with the current time
  in seconds. Exactly 10% remaining or 300 seconds to reset does not trigger
  this hold. Weekly capacity below 10% alone is fine, including weekly
  model limits. Never use a weekly reset time for an hourly window. If a
  low window lacks reset data, refresh usage and report uncertainty rather
  than assuming a distant reset. Actual exhaustion is handled separately.
  When the low-capacity hold applies, tell the
  owner which limit applies, ask them to select other eligible models and
  update Main, and wait for their reply. Do not silently substitute another
  model. Only an explicit owner request to use the low-quota route for this
  specific action overrides the 10% hold. Existing sessions, standing model
  preferences, grants and auto-approved plans do not override it. Recheck
  before dispatch. Unknown usage is not proof of headroom.
  Count simultaneous seats on the same account and provider against shared
  headroom. Choose the smallest useful roster and stagger starts where
  appropriate. Hold an exhausted route until its reset, report
  the time in the owner's timezone when known, then verify fresh headroom
  and exact session continuation readiness. A grant or plan approval does
  not establish capacity, and a new session on the same exhausted account
  does not clear a hold.
- Before each launch or continuation, apply the
  [launch readiness checks](references/round-execution.md#launch-readiness).
  Use the host's non-dispatch checks first. Never create a child to probe
  readiness. Check the role, phase, revision and completion mode before
  sending. Use settled completion for new writable sessions.
- When the current council grant enables Critic alongside Planner or
  Architect, include an independent Critic review of the plan or design
  before relying on it. When both producer roles are used, cover both
  outputs. A missing or refused Critic leaves the dependent work waiting
  for review. Report the blocker and continue independent work.
- Tell the owner promptly when a relevant required step is blocked or an
  expected optional step is skipped. Name the step, why, and what happens
  next. Acknowledge the reminders read, report task-list update failures,
  and state grant and grant-change findings even when no delegation follows.
- Use the current host's effective `acpEnabled` value to apply the ACP
  reminders, including pinned and default reminders. A confirmed false value
  is the owner's choice to work without ACP. Main handles authorized work
  directly unless the owner explicitly assigned orchestration. If the owner
  turns ACP off during a round, stop sending ACP prompts and follow the
  owner's directions for the existing sessions.
- With ACP enabled, act as orchestrator for the owner's selected roles or
  unassigned choices. An empty, stale, or unavailable grant does not turn ACP
  off. Verify exact grants before dispatch and report a blocked assignment
  while continuing any authorized read-only work.
- With a healthy current-turn ACP grant, **delegate only through the selected
  ACP agents**. Do not use `spawn_agent` (including internal explorers,
  workhorses and reviewers) or create a native task to do that work.
  When an eligible selected role fits the assignment, that role owns it in
  either approval mode. Before planning or dispatching a new session, use
  `acp_list_child_tasks` to check this chat's open sessions across turns.
  Consider retained evidence and useful work within an existing session's
  access. Use the [session reuse check](references/round-execution.md#session-reuse)
  before treating a possible write-scope mismatch as a reason to start fresh.

  Check `orchestrationPolicy.autoApprovePlans` in the
  current turn's grant before posting a plan or asking for a decision.
  An enabled ACP grant calls for orchestration in either approval mode.

  Check any requested `project_folder` against the host's exact manual
  folder grant first. Automatic round approval cannot authorize a new
  folder scope. Follow the [folder approval sequence](references/role-assigned-workflow.md#project-folder-approval)
  for uncovered scopes. Plan-based coverage lasts only for this turn
  and the latest plan. Do not repost an approved plan to retry a launch.

  - If it is `true`, dispatch within the grant without posting an approval
    plan or requesting a decision, subject to any existing hold or refusal.
  - If it is `false`, scope the assignment, post the standalone
    `ACP round plan`, and request the owner's decision before starting.
    Pending approval keeps the assignment with ACP. Only an explicit Decline
    or owner direction to Main transfers the assignment to Main.

  If the setting is unknown, refresh the grant before choosing either path.
  Apply the same approval rule in unassigned mode and omit role fields.
  Main can do work outside the selected role assignments within task authority.
- For an owner's follow-up on a Desktop task, read the row and follow the
  [linked session decision](references/round-execution.md#linked-desktop-task-follow-ups)
  before continuing, reopening, or creating a session for that task. Automatic
  round-plan approval does not select a session for this decision.
- An unavailable seat does not displace another eligible ACP route for the
  work. When the runtime has no ACP capability, keep any explicit ACP
  requirement in force and follow the task's native-tool permissions.
  Native child tasks stay native. Main may use a small subagent team for a
  substantial review when permitted and when distinct evidence justifies the
  token cost. Main owns the verdict.
- If the grant state is unknown, resolve it before delegating. Pending or
  refused ACP approval does not authorize substituting native subagents for
  the affected assignment. Keep any explicit ACP-only requirement in force.
- Explicitly requested native task or thread operations still use the native
  task plane. Keep those operations separate from delegation within the
  current task. Earlier ACP-off or unselected state never carries forward.

### Load default Desktop reminders

The entries below are the packaged default set. The Desktop tool reads
only the saved reminders for the current chat. An empty read can coexist with
the packaged defaults. Use this section even when the request does not involve
an ACP dispatch.

- For routine startup, seed only a pristine, empty root chat with null
  generation and revision zero. Preserve deletions in initialized chats,
  including an intentionally empty list. Check the reminder list's generation
  and revision. Task rows do not establish that reminders were initialized.
- When the owner asks to load the defaults, read the current chat through the
  last page and compare the complete saved texts with the preset below.
  If the generation or revision changes between pages, start the read over.
  Use Desktop's default loader for missing entries so it can persist their
  initial pins. Preserve existing entries, attribution, and pin choices. If
  the full set already exists, report it without writing. If the available
  tool can only create plain reminders, report that it cannot load pinned
  defaults. Verify the saved entries and pin order after loading. If capacity
  leaves entries missing, name the omitted defaults from the readback and
  report the partial result.

The four initial pins are:

1. ACP is the owner's choice. When ACP is enabled, orchestrate the selected
   council and verify and integrate its handoffs. When ACP is off, Main
   handles authorized work directly unless the owner explicitly assigned
   orchestration. Apply ACP-specific reminders while ACP is enabled. Explicit
   orchestration and instructions for settling existing sessions still apply.
2. At task pickup, say who owns the work and why Main acts directly if
   applicable. Name the agent and assignment before ACP dispatch. Promptly
   report each ACP action's verified outcome, including child created,
   queued, waiting, refused, resumed, cancelled or completed. Confirm
   delivery and work separately from exact prompt evidence. Say when
   ownership changes.
3. At meaningful milestones or changes in direction, share a casual Quick
   vibe check: how the work is going, what verified progress or blocker is
   shaping that read, and what happens next. Keep it brief, flag uncertainty
   plainly, and skip unchanged updates.
4. When the owner asks a question during active work, answer it promptly and
   then continue the task. Pause or stop only when the owner asks you to.

The owner can edit, unpin, or delete these reminders in the Desktop task list.

The remaining defaults are:

  1. Orchestrator implementation gate (P0). When the owner asks Main to
     orchestrate, delegate product edits and fixes to eligible Workhorses.
     Verify session, scope, revision and delivery. Main coordinates, verifies
     and integrates handoffs. Main edits product code only if the owner
     separately assigns implementation to Main. If blocked, re-route within
     the grant or report why. Delays, unavailable sessions and ACP being off
     grant no takeover.
  2. On each prompt, read the host's effective ACP state, grant, and grant
     changes. If ACP is enabled, act as orchestrator, report enabled roles and
     whether the grant is first, changed, unchanged, or lacks a baseline, and
     route through current choices. If ACP is off, Main handles authorized
     work directly unless the owner explicitly assigned orchestration. An
     empty or unavailable grant does not mean ACP is off.
  3. Main owns changes to orchestration workflows and packaged orchestration
     skills. Apply the change yourself with the context that triggered it,
     verify it, and commit locally when requested.
  4. Wait on the same running send or observation cell. For pending ACP
     work use one blocking acp_observe_child_task with child_ids (even for
     one) and until_ready:true. Omit wait_seconds for model policy. Match
     prompt identity, read ready results once and wait again for pending
     work. Never loop over acp_peek_child_task, reads, lists or short
     observations, including in scripts. Reserve targeted checks for
     startup or delivery problems, attention signals or owner requests.
  5. Name the owner and why Main acts directly when applicable.
     Main alone acknowledges reminders on each request. Report
     task-list updates and grant changes. Name each ACP agent
     and assignment before dispatch. Report verified delivery and work
     separately from exact prompt evidence. Say when ownership changes and
     what is blocked or skipped, why, and what happens next. When Critic is
     enabled with Planner or Architect, include independent Critic review
     before relying on the plan or design.
  6. Keep ACP messages goal-focused: outcome, exact target, original evidence,
     relevant constraints, and expected handoff. A pinned commit range or file
     list defines scope. Omit unrelated worktrees, designs, and other items
     already excluded by that target. Omit role/name narration, dispatch
     history, and process commentary unless they change the assignment. Keep
     only required role syntax.
  7. After the first verified workhorse start in a round, a meaningful
     milestone, a blocker, or a change of direction, post a short user-facing
     commentary starting with Quick vibe check followed by a colon. Say what
     you verified and what happens next. Use it as the progress update for
     that event.
  8. Own ACP work through completion. While an assigned session is queued,
     running, or awaiting verified delivery, give progress in commentary and
     keep monitoring. Read the exact handoff, recover failures within scope,
     and verify or integrate the result as requested. End the turn only when
     the work is complete, the owner asks you to pause, or a concrete blocker
     requires their action.
  9. Forward the complete, unchanged reviewer artifact to the workhorse as the
     primary evidence. Use an accessible artifact path and verify the workhorse
     can read it. Add any Main follow-up notes, corrections, or disputed
     findings separately. Never replace the artifact with a summary, excerpts,
     or narration.
  10. P0 ACP startup gate. Launch reviewers in parallel unless the owner
      orders a sequence. Use one standalone early-yield call per session.
      Submit all admitted launches before waiting and never batch starts in
      one cell. Verify and record each intent, session startup, and prompt
      delivery before unrelated work or routine waits. Reconcile missing,
      failed, or unconfirmed starts immediately. Retry the same intent only
      after confirmed non-dispatch.
      Monitor through a verified result or
      concrete blocker.
  11. Do not hand off or end the turn while any ACP session is open and
      working. Keep monitoring until active work settles, unless the owner
      explicitly asks you to pause, stop, or hand off.
  12. Treat owner messages during active work as steering. Answer questions
      in commentary, apply the owner's direction and continue monitoring the
      outstanding assignments. Hand off only on the owner's explicit request.
  13. Keep the Desktop task list current. Create or refresh the row before
      dispatch. Record the assigned work's status and owner before the next
      wait or progress report. Keep work Active through planned session
      cancellations, closes, and resumes. Mark a smoke-test row Completed
      only after verifying the required cycles, checks, and cleanup. Use
      Cancelled when the assignment itself is stopped.
  14. For independent architecture, design, naming, or creative exploration,
      brief agents with the owner's goal, explicit constraints, neutral
      evidence or where to inspect it, and the requested deliverable. Leave
      the framing and solution open. Omit Main's preferred ideas, assumptions,
      and interpretations of earlier work unless the owner explicitly asks to
      include them. Let each agent form its own view. Compare proposals after
      the independent handoffs, and give Main's opinion only when asked.
  15. Before reporting ACP progress, cancellation, resume, or completion,
      check failed turns across all assigned sessions and turns, including
      closed sessions. If acp_check_failed_turns is unavailable, use
      acp_list_child_tasks with failed-turns and recovering filters, then
      read uncovered turns. Verify each exact turn and report failures or
      unverified outcomes separately from session state. Let scheduled
      recovery run. Reconcile delivery and writes before nudging, resuming,
      or retrying.
  16. Reuse compatible open ACP sessions, including across review rounds.
      Before starting or sending, verify the existing session's grant, prompt
      delivery, write scope, and checkout. Refresh a clean retained checkout
      for a new revision. Correct confirmed pre-dispatch refusals in the same
      session. Reconcile uncertain delivery before retrying. Replace only
      after verifying a concrete reuse blocker and getting explicit owner
      permission. Preserve open sessions unless the owner asks to close them.
  17. Owner-authored Desktop reminders and shipped defaults take precedence
      over skill guidance within current owner instructions, platform rules,
      and grants. Other Main-authored reminders provide context. Read all
      reminders through the tool on every user message. Skipping that read or
      violating an applicable authoritative reminder is P0 (code red). Stop
      the affected action, report its impact on the owner's money, energy,
      and time, and verify the correction before resuming.
  18. For every ACP role and unassigned agent, Main calls
      acp_refresh_agent_models only after a launch, follow-up or resume error
      indicates runtime or model catalog drift. Skip refresh on healthy
      requests and unrelated errors. Refresh the affected provider before
      switching or seeking replacement. Verify the exact granted choice and
      retained runtime binding. Reconcile delivery before retrying. Reuse
      compatible sessions and follow replacement permission rules.
  19. Main checks fresh usage before each ACP launch, follow-up (including
      queued), retry, resume or replacement for all roles and unassigned
      agents. Hold only if an applicable hourly or 5-hour window has less
      than 10% left AND resets in more than 5 minutes. Exactly 10% or 5
      minutes does not trigger this hold. Weekly capacity below 10% alone is
      fine. If held, ask the owner to select other eligible models and
      update Main. Wait unless they explicitly override for this action.
      Recheck before sending.

Use readiness signals instead of scheduled progress checks.
Follow the [completion decision table](references/parallel-dispatch.md#choose-the-wait-by-what-is-pending)
to join an observer and read a ready or attention result immediately.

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
- Before starting a child, apply the [session reuse gate](references/round-execution.md#session-reuse)
  to every assignment, including reviewers in later rounds. A compatible open
  session takes the next eligible assignment on its retained checkout.
- Start each ACP child in a standalone early-yield `functions.exec` cell with
  exactly one `acp_send_child_task` call. This applies to role-assigned and
  unassigned starts. Do not batch launches with `Promise.all` or
  `Promise.allSettled`. Start selected reviewers in parallel unless the owner
  explicitly requests a sequence. Issue all admitted reviewer calls before
  waiting for any reviewer to settle or report. After yielding, run the
  [startup checkpoint](references/parallel-dispatch.md#startup-checkpoint)
  for each intent before waiting on the admitted sessions together.
- Unqualified task, thread, child task, child thread or subtask means a native Codex
  task: use native `create_thread`/read/wait tools. ACP cannot replace an unavailable
  native route. `spawn_agent` cannot satisfy native tasks; prior ACP context
  never changes identity. Use the ACP routing check for delegation within a task.
- ACP council is optional and specific to Codex Desktop. Use when owner-selected
  for the task with its tools available. Setup or saved configuration alone does
  not select a council. Codex CLI and runtimes without ACP use ordinary workflows.
- Apply prior session-count and closure directions only to their original round.
- When allocating work to a granted council, apply [Planner allocation](references/role-assigned-workflow.md#planner-allocation)
  whether ACP Planner authors the plan, Main is Planner, or Planner is off.
  Use the current grant roster, one owner per slice, a reuse check before
  every new session, and a reason for each parallel session based on
  time to a verified result or an explicit independence requirement.
- When the current grant selects a council and the owner has not assigned the
  task to Main, follow the [role-assigned workflow](references/role-assigned-workflow.md),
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
- Setup uses [council setup](references/council-setup.md). Do not initialize, change
  seats or call providers because setup is possible.
- This packaged skill is self-contained and unassigned agents work without a
  project. Use a project's `.codex-council/` only for selected council roles;
  never depend on the distribution's source checkout or its instructions.
- Read the user's selected project role file, never packaged role templates or
  search matches from their `briefs/` directories. Setup may copy defaults only
  when explicitly requested for a new council.

## Direct ACP Calls

For an explicitly requested ACP task, discover the available `acp_*` tools and
read `acp_get_turn_grant`. Use the tool descriptions and returned grant to send,
observe, read, resume or cancel the selected sessions. Do not search Desktop's
implementation to learn how to call its tools; inspect source only when the
owner asks to investigate the integration or a concrete failure requires it.
For a selected tuple outside all active roles, use the same ACP round-plan
approval rule as for role work. Use the selected access with a neutral
assignment label and omit the role fields and role brief.
For an entirely unassigned task, use the direct tool instructions; skip the
role-routing and project-council sections below unless the user asks for them.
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
- **Resume without a prompt.** Use `resume_child_id`, `message: ""` and
  `session_effort_id` to set an allowed effort on the saved session. A confirmed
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

### Track each new child through startup

For parallel starts, use [one early-yield call per child](references/parallel-dispatch.md#one-send-per-cell)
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
[workspace progress check](references/orchestrator-contract.md#check-workspace-progress)
at the first routine progress checkpoint. Use a verified artifact checkpoint
for report-only assignments.

Do not leave an assigned session at “sent.” During observation, reconcile
each exact prompt through startup, completion, or a concrete failure. If a
required worker fails or returns without its required handoff, proactively
recover the work and exhaust safe same-session recovery before using an
authorized linked replacement. Follow
[failed-assignment recovery](references/workhorse-reuse-and-handoffs.md#recover-a-failed-assignment)
without waiting for the owner to notice or ask for another dispatch.

When an owner follow-up should reach a busy child after its current prompt,
use the [same-child follow-up queue](references/workhorse-reuse-and-handoffs.md#queue-owner-steering-on-the-same-child).

### Reuse open workhorse sessions

Before opening a new session for a review round or workhorse assignment, follow
the [retained session reuse procedure](references/session-continuity.md#reuse-a-retained-session-for-a-new-assignment).
An eligible retained session preserves the original conversation and checkout.

Prefer an eligible, healthy existing workhorse. Check the exact idle session
and its prior delivery, then continue in its retained checkout. Give the
worker Main's committed revision for comparison. Never require automatic
refresh before the first send. Consider a refresh when the worker explicitly
requests it after comparing and the host can preserve its existing work.
A new worktree is distinct from a refresh and does not itself prove cleanup.
Check standing authority before asking to close a failed task-owned session. Follow
the [workhorse reuse contract](references/workhorse-reuse-and-handoffs.md#workhorse-reuse-contract).
When a resource limit must be enforced, follow the [parent-controlled resource
contract](references/workhorse-reuse-and-handoffs.md#parent-controlled-shared-resources).

### Assignment and report handoffs

When the owner tells Main to hand active implementation to a Workhorse, stop
editing that scope and use the [continuation handoff](references/workhorse-reuse-and-handoffs.md#continue-an-in-progress-patch).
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
contract](references/workhorse-reuse-and-handoffs.md#assignment-and-handoff-contract).

When a Workhorse fixes review findings, give it every complete original review
that informs the assignment. Keep Main's scope, priorities and directions
separate. Include the full response verbatim or use a verified artifact the
Workhorse can read. A summary, excerpt, redacted copy or first page leaves the
handoff incomplete. Correct an incomplete handoff in the same session and
verify the Workhorse received the originals before accepting its fixes.

For complex role-assigned work, use [observe and join](references/round-execution.md#dispatch-observe-and-join). Observe each child once, preferably in one group wait, read complete results and never end while required replies remain pending. A deadline grants no retry or cancellation authority.

## Selection Is Not Assignment

For assigned roles, follow [selection, dispatch and acceptance](references/round-execution.md#selection-is-not-assignment).
Current `councilWorkflow.roleIntent` governs assignment. For `mode: unassigned`,
omit `council_role`, `phase_id` and `source_revision` together; use a neutral
`purpose_label` and no role brief. The same applies to a selected tuple outside
all active roles when other tuples have roles. Only `enabledRoles` can receive ACP roles;
Main-owned roles are paused for ACP. Configured seats are eligibility only.
Role-assigned isolated writes require the exact fresh write grant and configured
writer role; an eligible tuple outside the enabled roles may follow
[unassigned isolated writers](references/authority-and-targets.md#unassigned-writers).
For host evidence, use the grant-scoped [diagnostics guidance](references/round-execution.md#host-diagnostics).
For installed agent, authentication or model failures, use the packaged
[installed diagnostics](references/installed-diagnostics.md) without assuming
the current project is the product source checkout.

Reconcile uncertain delivery and writers before replacement or retry. A receipt
is not completion; read every required result and add Main's judgment.
Source changes take effect in the installed app only after an updated build is installed.

## Routing Pointers

- When writes depend on project inputs or coordinated ownership, use [target preflight](references/authority-and-targets.md#write-target-preflight-before-session-creation).
- Before a role reads an existing report or document, choose a supported handoff route with [existing-file handoffs](references/authority-and-targets.md#existing-file-handoffs-and-route-selection).
- For failed turns, refused reuse, or blocked evidence delivery, load [recovery](references/outage-recovery.md#classify-the-interruption).
- For complex or role-assigned batches, use [parallel dispatch](references/parallel-dispatch.md).
- Load [Workhorse owner recovery](references/workhorse-recovery.md) before replacing a stopped or failing Workhorse writer.
