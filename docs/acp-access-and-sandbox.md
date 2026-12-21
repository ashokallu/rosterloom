# ACP access modes and sandbox files

The workspace write choice and process access choice do different things.
Choose both for each agent and model. Availability depends on the adapter.

Confined Codex ACP mounts the executable Code Mode host that comes beside the
selected system Codex CLI when the installation provides one. Its isolated
Codex configuration allows up to 64 KiB of project instructions.

## ACP Autopilot

**ACP Autopilot** is a separate owner switch for this chat. Choose individual
agent, model and effort combinations, or **All eligible agents**. The
orchestrator can list, observe, read, follow up and cancel only matching live
sessions from the latest committed granted selection, which may be empty, with their existing
project, target and access. By default choices show models with matching live
sessions. Enable **Include agents from the latest grant that have not started
yet** to select individual granted models before their sessions start, or
select all of them. In task scope, **Use selected agents for new sessions**
fills this chat's Council draft from the last successful Council Send in this
window. Review the roles and access before sending. Future sends can start
those agents through the normal grant and approval checks. The task draft
persists independently of Autopilot. Clear the draft to stop granting launches.
Folder, network and teamwork overrides require manual setup. The live-session
tool itself cannot start, reopen, resume or transfer a session.
Select all binds the eligible choices in that grant; newly added or re-added
choices in a later grant require selection. Individual choices require the same
access and workspace binding. Turning ACP off also turns Autopilot off and
prevents new actions and unsent queued follow-ups; already running work is not
cancelled. Turning ACP back on does not re-enable Autopilot. Revoking an
ordinary turn grant while ACP remains on does not itself turn Autopilot off.
Autopilot resets when the host stops and is independent of automatic approval
of ACP round plans.
The optional background-session supervisor does not yet support Autopilot's
authenticated native control route; the switch is unavailable in that mode.

To prevent an old call from being replayed, the local ACP connection keeps a
private, temporary replay index. Its memory use is bounded, and its disk use
is limited to one million records (about 101 MB) per connection. The file is
unlinked immediately; its space is released when the connection is collected
or the app exits. If the index is full or unavailable, ACP calls are refused;
restart the app to start a fresh index. If a response's ownership cannot be
checked, that response is held as well.

When a resume is interrupted and the host can prove that provider contact had
not begun, the original session can be reopened. A recorded follow-up stays
in the conversation marked as not dispatched; it is not replayed
automatically. An uncertain delivery remains available for reconciliation.

| Process access | Workspace choice | What the agent can do |
| --- | --- | --- |
| Ordinary process access | Writes off | With a selected project or assigned folder, the sandbox mounts it read-only. The agent can read it but cannot change it through that mount. Writable sandbox scratch or session files may still be available. |
| Ordinary process access | Isolated-worktree writes on | The agent can edit the assigned isolated copy. The copy is separate from the original project; integrating its changes is a later step. Git metadata is read-only in the sandbox, so the agent cannot make a normal commit in that repository. |
| Ordinary process access | Current checkout or existing folder selected for writing | Where supported, the selected folder is used in place and the agent can modify its files. Sandboxed Git metadata remains read-only. |
| Trusted full host | Any workspace choice, including writes off | The agent runs as the desktop user outside the restricted sandbox. It can read and change files, run commands, and use processes, sockets and network available to that account. The chosen folder is a starting workspace, not a confinement boundary. |

**Trusted full host can change the original project and other files even when
the workspace selection says read-only or an isolated worktree is selected.**
Turning workspace writes off keeps the task's workspace grant read-only; it does
not remove the host process's existing user permissions. This option does not
automatically grant root.

## Where can a read-only agent write?

Read-only describes the selected workspace mount, not every location inside the
sandbox. Adapters commonly provide a writable `/tmp` and may also provide a
writable sandbox home for configuration, caches or session data. The exact
locations and whether they survive the session depend on the adapter: temporary
files may disappear, while some session data is retained to support resuming.
Whether the agent can create an arbitrary scratch file also depends on which
tools its read-only mode exposes; some adapters restrict file-writing tools.
Scratch files are not automatically changes to the project and should not be
treated as a durable way to deliver files to the user.

Without a project selected, there is no project folder to mount; the available
private workspace and scratch locations vary by adapter. Enabling private
workspace writes gives an eligible agent its own writable working area. An
existing folder can also be assigned where supported; see
[assigned workspace folders](acp-assigned-folder-workspace.md).

## Network and tools

Read-only does not mean offline. Model requests can send the information the
agent uses to its provider, and available tools may have their own permissions.
For DeepSeek and Qwen sandbox routes, **Disable tool networking** separately
blocks tool networking while keeping the model connection. Other routes do not
currently offer that switch, and it does not apply to trusted full-host access.
See [project tools and network isolation](../linux-features/acp-task-ui/operating-reference.md#project-shell-and-search).
