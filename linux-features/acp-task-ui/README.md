# ACP Child-Task UI Panel (`acp-task-ui`)

This disabled-by-default feature adds ACP sessions to ChatGPT Community.
Agent availability, models, efforts and access depend on their runtimes.

Antigravity uses `agy_acp_server.par`, separate from `agy`. When no effort
is advertised, the picker shows **Provider default**.

The renderer has no credentials or shell execution. The host owns the current
selection, child session and access mode. A signed record for each model or
reasoning effort is not required.

## Selection And Grants

ACP starts off. **Enable ACP in this chat** restores saved choices
after readiness and model checks; catalogs refresh in the background.
Unavailable agents stay visible. Changing selections during startup replaces
the pending restoration. Turning ACP off in a chat turns Autopilot off in
that chat only; other chats, saved drafts, granted sessions and their
Autopilot are unaffected. Turning it off retains choices and does not cancel
sessions. Saved activity stays visible, with live status unverified; turning
it back on does not re-enable Autopilot. Sending and resuming require ACP in
that chat. Enabling a chat can start shared readiness checks without enabling
any other chat. Saved council and availability choices survive a restart, and
live ACP starts off. In a new draft, setup makes agent choices available
before Send. A selected council enables ACP only for the chat created by
that Send.

In **Advanced → Automation**, **Enable full autopilot** selects all eligible
agents, including those that have yet to start. For a Council draft, the
checked controls show a pending request. Autopilot takes effect only after a
successful Send confirms the grant. For an existing grant, the controls show
the host-confirmed selection, and you can clear individual choices. Turning
off the current Autopilot selection also cancels any pending draft request.

Once a Send commits the current turn's grant, a new child can start from that
grant in one click: the host derives the run target, process access, workspace
and send details, so the owner only prepares the message. When the agent has
several granted model and effort choices, the caller selects one explicitly;
an ambiguous choice refuses the start instead of picking a tuple. A missing,
revoked or superseded grant also refuses, and the explicit target selection
remains the fallback when no grant covers the task.

The orchestrator's `acp_send_child_task` tool uses the same derivation: a
start supplies the message and agent (plus a model and effort choice when
several are granted), and a follow-up supplies the session and message. The
host derives the granted target, workspace and access in both cases. An
exact whole-target writable selection can supply the default write scope
for every role. An explicit narrower scope and a verified retained scope
are preserved. A read-only selection has no write scope.

An existing open session can be continued the same way: the host derives its
saved agent, model, effort, run target, workspace and process access from the
durable session record, and derives the access the current grant still records
for that exact tuple. The saved session remains the follow-up authority, so a
session from an earlier turn can still be continued; a grant that no longer
records its access refuses instead of silently widening it. Queued, delivered,
failed and uncertain receipts are reported exactly as an explicit owner
follow-up, and an uncertain message is never replayed. A current-checkout
follow-up uses the current grant's recorded selection for that exact tuple
instead of another confirmation; without that current grant confirmation, the
explicit direct-branch confirmation is still required. Resumes keep their
existing explicit contract.

Choose an available agent and its access and target. Read-only, isolated
worktree and current-checkout grants are distinct; sandbox scratch can still
be writable. A read-only selection does not
become writable as a workspace grant. Trusted full host retains the user's host access even with
workspace writes off. See [access modes](../../docs/acp-access-and-sandbox.md).
Runtime or catalog changes can require a fresh selection.

See [working with sessions](session-and-council-reference.md#working-with-sessions)
for grant changes, follow-ups, adapter checks and session recovery.

## Council And Ownership

A council is optional. Select agents without roles for direct ACP work. A
project without `.codex-council/` shows a warning and disables role controls;
no project shows no warning and offers a private workspace for writes.
Assigned roles need enabled selections. See the
[operating reference](operating-reference.md#council-and-ownership).

All six council roles have the same permission choices. Any role, Workhorse
included, can run read-only or with a write target you select. A role never
requires, forces or removes write access; the selected access, the grant, the
target and the write scope decide what a session may do. `auto-writes` in the
role policy is an opt-in that each role sets for itself, off by default. It
preselects isolated-worktree writes for that role's seats and grants nothing.
Self-review independence, quorum and routing duties are separate from these
permissions.

## Production Council Mode

See [mode settings and recovery](session-and-council-reference.md#production-council-mode).

## Production Council Capture

See [capture requirements and storage](session-and-council-reference.md#production-council-capture).

## Production Council Rollout (optional offline tooling)

See [offline rollout checks](session-and-council-reference.md#production-council-rollout-optional-offline-tooling).

## Responsive Follow-ups

Follow-ups to a busy child use supported live steering or a bounded,
ordered queue. A receipt is not a completed reply. See the
[follow-up lifecycle and receipts](operating-reference.md#responsive-follow-ups).

## Visible UI Contract

The panel displays selected agents, access, child states and results. ACP replies
can open as rendered Markdown in the right-hand workbench, with the original
available to copy. See [activity display and measurements](operating-reference.md#activity-display-and-measurements)
for refresh, filters, session cards and live metric details.

The MiniMax Code account-limits card adds a countdown to each reported reset and
a line with the plan, its expiry date and remaining credits. A value MiniMax
does not report is left out rather than estimated. A reset time that has already
passed reads **Reset pending** until the next check.

## App-wide Settings

The app-wide ACP switch and the ACP layout choice live in `Settings > General`,
not in the ACP control panel. The picker keeps the chat-scoped choices: the
per-chat ACP switch, the council roles, the agent cards, the Next Send draft and
the current access.

`General` reads and writes the same host settings the picker used to expose:
the app-wide ACP default through the host startup switch, and the Classic or
Ledger layout through the layout preference. The host keeps the startup
priority kinds and the project context when an app-wide change does not name
them, so turning ACP on from the settings never clears what the owner chose.

The Council production mode is an app-wide setting too, and it is set in
`Settings > General` as well.

## Workbench Tabs

The ACP control panel (the council picker) and the ACP activity both carry an
**Open in Workbench** button. The button asks the primary window to open a
right-hand Workbench tab, and the tab renders the same surface again: the
chat keeps its own width for the conversation while the panel or the activity
gets the full canvas of the side panel.

The request travels through the app action service, because the Workbench tabs
belong to the primary window while the button can live in another one. The
surface is then re-mounted in the renderer that owns the tab, so the activity
and the council stay live and keep their own scroll state.

The tab is a native Workbench tab. The build binds the ACP pseudo paths
`:codex-acp-activity:` and `:codex-acp-council:` to the app's own tab manager
in the same way the Live Task List feature binds its own path, and the tab
only offers the chat that is visible in that window.

When the app build has no ACP Workbench tabs, the button reports that instead
of failing silently. See [the Workbench patch](patches/workbench.js) and
[the renderer runtime](renderer/workbench-runtime.js).

## Host Bridge And Evidence

The host owns child sessions, transport, cancellation and bounded output. A
finished source test does not establish package, installed or live-provider
behavior. Tools can read full replies or timing-only history; see
[ACP reads](../../scripts/acp/README.md) and
[lifecycle and recovery](operating-reference.md#lifecycle-and-recovery).

The main-bundle turn-history route reads the local app-server connection from
the Desktop registry. That registry hands out a public client facade on
current Desktop builds instead of the raw connection, and the facade does not
carry the raw connection's identity surface. `connection-shape.js` (the same
module the Live Task List feature stages) projects either shape onto the
contract the route needs, and the route refuses a host it cannot prove. The
registry entry itself is still the object compared before and after the read,
so a replaced connection retires the page.

## Project Context And Confinement

Confined sessions use the selected read-only or writable workspace. Trusted
full-host access retains the account's host access even for a read-only target.
See [project context](operating-reference.md#project-context-and-confinement)
and [existing folder assignments](../../docs/acp-assigned-folder-workspace.md).

## Diagnostics And Tools

Each Send grants all five host diagnostic categories, including the first Send
in a chat. Resource, process and network data describe the host,
even for a sandboxed agent. Supported ACP agents can use the granted diagnostic
tool as well as the orchestrator. The host still scopes access to the current
grant and honors revocation. Project tools and configured MCP servers
depend on the harness and access mode. See the
[operating reference](operating-reference.md#diagnostics-and-tools).

The optional [memory-access feature](../memory-access/README.md) supplies
bounded memory search and read tools to currently granted ACP agents. ACP
does not enable it automatically; without it those tools report unavailable.

The optional shared browser and its owner grant, isolation, supported site
operations and client configuration are described in the
[shared browser operating reference](operating-reference.md#shared-browser-project-tool).

## Lifecycle And Recovery

The host records task state and reports failures and cleanup. Reopening or
handing off work depends on the capabilities of the selected route and target;
not every route supports every form of handoff.

A send records the state of its checkout before dispatch. That evidence grows
with the number of changed files, so a large capture is kept beside the send
record and checked by digest each time it is read. Missing or altered evidence
stops the send or recovery; it never makes a delivered message look unsent.

A trusted full host approval names one exact runtime. DeepSeek approvals also
cover the custom provider profile. If either changed since the approval, the
send stops before a session is created and nothing is sent. Select the model
with trusted full host again, approve the folder if asked, and send. Refreshing
the model list does not update an approval that already exists.

When a prior host's owner marker is confirmed stale, an unfinished child is
recorded as unavailable after restart. This does not establish that its old
processes were cleaned up. A completed read-only turn can become resumable
after identity-bound cleanup is confirmed; unresolved output, operation and
writer holds still need their own evidence. The cleanup history search is
bounded to 64 pages and reports when that limit is reached. Legacy stores
without paged history cannot verify this cleanup proof. A backward system
clock adjustment can also leave recovery held when the recorded progress
timestamp is later than the current clock.

For a confined isolated writer started with the shared writer tracking, a
closed failed or completed session can hand its existing worktree to another
supported writer after the host confirms that the previous writer and its
tracked jobs have stopped. The retained directory, including staged, unstaged,
untracked and ignored files, is reused rather than copied or cleaned. The
host records a stopped writer's release when it can prove that writer
stopped. A later host can use that durable release to return the checkout to
the original session or hand it to another supported writer.

Trusted full-host writers use their recorded per-session systemd scope for the
same handoff. Once that scope is drained, the host records the release against
the exact session and stable checkout, including after a host restart. The
inventory and transfer remain scoped observations: they do not prove that work
delegated to unrelated host processes has stopped. A live writer, missing or
mismatched scope, unresolved output, or checkout changed after release still
keeps the worktree held.
Refreshing an idle workspace records the selected project snapshot separately
from the original checkout identity, so later recovery checks the workhorse's
changes against that snapshot.

## Validation

Use focused provider-free tests. No provider calls are implicit in a test command. See the repository
[validation contract](../../.codex/skills/work-orchestration/references/validation-and-completion.md#validation).

The Workbench tabs are covered by the two focused suites next to the code they
cover:

```bash
node --test linux-features/acp-task-ui/patches/workbench.test.js \
  linux-features/acp-task-ui/renderer/workbench-view.test.js
```

## Automatic compaction eligibility

See [Auto-compact eligibility](session-and-council-reference.md#automatic-compaction-eligibility)
for audited routes, evidence and defaults.

## Source Map

See the [operating reference](operating-reference.md#source-map).
