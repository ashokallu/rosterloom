# Reminder acknowledgment

Use this format on every user message, including a new assignment, a
follow-up, a correction, or a status question. Main uses the current user
request. Each delegated agent uses its own assignment under that request.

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

- Main supplies the complete current reminder snapshot with the assignment,
  including reminder order, pin status, and source or default priority. Use
  the recipient's authorized read surface or include the snapshot in the
  assignment when the recipient lacks that surface. Use the existing prompt
  scope, privacy, and approval rules. Prepare the packet before binding any
  approval to the prompt.
- Ask each recipient to classify every reminder for its own assignment and
  post both sections before substantive work. When its interface only
  exposes a final reply, ask it to classify at pickup and put the two
  sections first in the returned handoff. Report acknowledgment as
  unverified until the recipient's actual sections are visible.
- On an authorized follow-up or continuation, use the current assignment
  and reminder snapshot. Reuse an unchanged snapshot only when the recipient
  can still read it. Include the acknowledgment instructions in the existing
  assignment rather than sending a separate prompt.
- Report each delegate's own acknowledgment to the user. Keep it attributed
  to that agent and account for any unread, missing, or duplicate entries.
  When the recipient cannot access the full snapshot, it follows the
  incomplete-read format.
