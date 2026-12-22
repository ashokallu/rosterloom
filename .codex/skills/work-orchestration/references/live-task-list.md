# Live Task List

For multi-step orchestration or an owner-requested task list, use the host's
native task list to show work, state, dependencies and owner. Keep it concise.
Task entries do not grant authority or establish a verdict.

In Desktop, discover both tools by exact name, including deferred tools.
Use `desktop_task_list_read` to check the existing rows before editing and
`desktop_task_list_update` to record changes. Read back the result. A generic
keyword search cannot establish that either tool is missing. If only reading
is available, use the existing rows and explain that updates are unavailable.

Update the list promptly when work starts, completes, fails, is blocked,
replanned, cancelled, or superseded; also reconcile it after user corrections,
compaction, and before handoff or final response. A dispatch receipt is pending
work, not a completed reply; unknown or unobserved state stays pending. Mark an
item complete only after its actual exit proof, and make a blocker or changed
owner visible rather than leaving a stale in-progress item.

When the Desktop task-list tool supports ownership metadata, record the current
owner, use takeover or reassignment when ownership changes, and update the
reported work location and completion origin as evidence arrives. Record the
exact commit hash for a reported commit. These entries are reports, not proof
that a commit contains the task's changes. On older tools, include the owner and
handoff in the task text until the structured fields are available.

Only after checking the host's tools, if no native task list can be updated,
explain the limitation and maintain a user-visible checklist in the current
task record. Distinguish a failed update from a missing tool. Keep private
identifiers and conversation content out of both forms.
