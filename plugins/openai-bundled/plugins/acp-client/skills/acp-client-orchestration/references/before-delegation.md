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
  [launch readiness checks](round-execution.md#launch-readiness).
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
  access. Use the [session reuse check](round-execution.md#session-reuse)
  before treating a possible write-scope mismatch as a reason to start fresh.

  Check `orchestrationPolicy.autoApprovePlans` in the
  current turn's grant before posting a plan or asking for a decision.
  An enabled ACP grant calls for orchestration in either approval mode.

  Check any requested `project_folder` against the host's exact manual
  folder grant first. Automatic round approval cannot authorize a new
  folder scope. Follow the [folder approval sequence](role-assigned-workflow.md#project-folder-approval)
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
  [linked session decision](round-execution.md#linked-desktop-task-follow-ups)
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
