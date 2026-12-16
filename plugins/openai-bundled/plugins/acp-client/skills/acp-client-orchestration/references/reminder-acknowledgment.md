# Reminder acknowledgment

Main uses this format on every owner message, including a new assignment, a
follow-up, a correction, or a status question. Desktop reminders govern Main's
handling of the current request.

## Complete read

1. Read the complete active list from `desktop_reminders_read`, following
   pagination for one generation and revision. Establish authority and pin
   precedence using the existing request-plane rules.
2. State how many reminders were actually read. Use the count from the live
   list. For example, a list of 21 requires 21 entries across the two sections.
3. Use both headings, **Eligible** and **Ineligible**, in that order. Give
   each reminder one entry using its position in the read, a short identifying
   label, and one concrete reason tied to the current request or assignment.
   Keep host order within each section. Mark pins on their individual entries.
4. Put reminders that govern this request under **Eligible** and reminders
   whose conditions are absent under **Ineligible**. When one reminder has
   several clauses, classify it once and name the relevant clause. Use
   `None` for an empty section.
5. Check that the entries account for every reminder exactly once before
   posting. Main posts its acknowledgment in user-facing commentary before
   routing or acting. After loading defaults for a pristine chat, repeat it
   from the verified readback before the first task-list write.

Eligibility records applicability. Authority still comes from the current
owner's instructions, platform rules, the host-stamped reminder source, and
the grant.

## Incomplete read

Show both headings and classify only the reminders actually read. State that
coverage is incomplete, give the known count, and identify any known unread
pins outside the two sections. Retry available pages before proceeding. If
the tool is unavailable or the read fails, state the limitation and the next
action under the current instructions. Use an empty-list acknowledgment only
when a complete read confirms that the list is empty.

## Delegated agents

- Main alone reads, classifies, and acknowledges the Desktop reminders.
  Do not forward the reminder snapshot, pins, source metadata, or
  acknowledgment instructions in assignments or follow-ups. Do not ask
  delegates to read, classify, or report Desktop reminders, even if they
  can access the reminder tool.
- Apply this boundary to existing saved reminders too. If a saved reminder
  calls for per-agent acknowledgment, Main handles it once in the parent chat
  and carries forward any concrete assignment constraints.
- Translate relevant reminders into concrete assignment constraints.
  For example, give a reviewer the exact commit range and read-only scope
  and tell an implementer which focused checks it can run. Routing, grants,
  reuse, task-list updates, and acknowledgment stay with Main.
- Ask for evidence and the assigned result in the handoff. If a retained
  session was previously asked to acknowledge reminders, tell it in its
  next substantive assignment to skip that acknowledgment. Do not send a
  separate prompt to correct the old instruction.
