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
  [reminder acknowledgment contract](reminder-acknowledgment.md)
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
- For existing chats requesting only the new safeguards, use
  [selective adoption](default-reminders.md#adopt-integrity-reminders-in-an-existing-chat).
  Do not bulk-load missing defaults for this request.
- Use [Load default Desktop reminders](default-reminders.md#load-default-desktop-reminders) when
  the owner asks for the defaults or the initial read confirms a new, pristine
  root chat. In a pristine chat, load the defaults, read them back, and apply
  them before the first `desktop_task_list_update`. If initialization is
  unavailable, report the blocker and leave the task list untouched.
- After acknowledging the reminders and before starting task work or
  delegating, read the Desktop task list and create or refresh the matching
  row. Record Main-owned work as Active before the first work action, including
  focused fixes and investigations. Record delegated work as Pending before
  dispatch and move it to Active as soon as its start is verified. Follow
  [Keep the Desktop task list current](request-routing.md#keep-the-desktop-task-list-current).
- During active orchestration, handle new messages as steering. Answer questions
  in commentary, apply corrections or authorized actions, then continue with the
  same active assignments and pending verification. Transfer orchestration
  ownership only when the owner explicitly requests a handoff. Follow the
  [continuity contract](orchestrator-contract.md#coordinate-and-retain-complete-evidence).
