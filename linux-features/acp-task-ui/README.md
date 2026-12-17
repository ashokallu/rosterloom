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

The orchestrator can use `acp_get_grant_changes` to inspect the host-recorded
differences from the previous grant, including changed agent permissions and
council choices. If the previous grant is unavailable after a host restart or
eviction, the tool reports an unknown baseline. The comparison grants no access.

The selected write target and trusted-host route are remembered per model and
effort for the same chat and project, including after an app restart. Choosing
ordinary access or the default isolated worktree updates that preference;
**Reset all** clears it. Remembered choices do not grant access: each Send
checks the selected model, target and available route again.

Each model choice is one collapsible block. It holds that choice's model and
effort, workspace folder, write target, process access and tool networking, so
its settings stay together. Collapsing a choice only hides its block; it does
not change the selection.

Each model choice can be marked **Slow model**. The preference is saved for
that agent and model across chats and efforts. An `until_ready: true` observation
with no explicit wait uses 30 minutes for a marked model and 10 minutes otherwise.
A cursor alone returns an immediate snapshot. A grouped
wait uses the longest selected window and returns as soon as any session is
ready; expiry does not cancel a session or mean it failed. Explicit wait
durations still override the preference.

Session cards and their Cost breakdown cards can show two independent badges.
**Fast** means Fast mode was selected for that Codex session; it is recorded
with the session and stays after it finishes. **Slow** means the saved
slow-model preference currently applies to an open session. It follows later
preference changes and is not shown on finished sessions, because the
preference is not recorded with them. Neither badge is inferred from effort or
measured speed.

[ACP Autopilot](../../docs/acp-access-and-sandbox.md#acp-autopilot) controls
selected live sessions independently of plan approval. The optional unstarted
agent picker lets the owner preselect models from the latest grant before their
sessions start; it does not itself start sessions.

Closed bound children show a **Resume session** button beside
**Refresh details**. Resume reopens the same record, conversation and ACP
session when supported. It uses the saved session's target, workspace, access,
scope and settings; the current selection can only narrow what is reopened, and
a mismatch is refused before any adapter starts. Current-checkout writers use
the same verified checkout; isolated writers use the same worktree, including
after a successor releases it. Resume sends no prompt; send the next message
separately. A missing worktree disables Resume. Trusted-host read-only sessions
need the original workspace; confined sessions need their saved home. Completed
bound sessions retain that home, but previously removed homes cannot be
reconstructed. MiMo cannot resume.

Sandboxed and trusted full-host sessions configured to edit the current checkout
can reopen and run concurrently on that checkout. Desktop checks each outgoing
prompt's recorded target and reminds current-checkout agents to preserve others'
edits and report conflicts that affect their assignment. A prompt-free resume
sends the reminder with the next ordinary prompt. Slash commands are sent
verbatim.

Other trusted full-host sessions whose folders overlap, such as a folder session
and a whole-checkout session, take turns. An open session with no turn running
does not block a new one. Desktop checks this before it creates or resumes a
session, and again before each follow-up. If another session is working, has a
queued message or is in an uncertain state, the launch returns
`checkout_writer_busy`, names that session when it belongs to the same task, and
leaves no session behind. If that send had an `intentId`, the refusal is its final
result and carries `newIntentIdRequired: true`. Once the other session settles,
send again with a new `intentId`. A queued follow-up keeps its own and is sent
when the other session settles. Desktop never closes or cancels a session to make
room.

After a host restart, a retained `running` or `starting` session whose live
connection cannot be verified is shown as **Saved · connection unverified**
rather than as open, idle or waiting. The activity summary counts such rows
separately as saved and the session area adds an `N saved` counter; those rows
are not counted as live. They stay ineligible for Resume until an explicit
check confirms the prior host state and lets the host prove cleanup for the
retained trusted-host scope. The exact check projects a saved running
trusted-host session that needs that proof to `reconciliation-required`
instead of reporting live idle.

In session activity, **Resume sessions** offers the current turn, the previous
completed turn, or the most recent earlier ACP turn. Exact session states are
checked only when you press the explicit check — **Check eligibility** when no
rows are selected and **Check selected (n)** for `n` selected rows — which runs
an exact, history-free read that never replays a prompt; opening the section,
regrouping, changing turns and quiet polling check nothing. Select a saved row
to see whether it can resume, or leave the selection empty to check every
candidate in the scope. The check marks each row eligible or blocked and keeps
uncertain delivery and unconfirmed cleanup held: a blocked saved connection
reports its cleanup gate (the previous connection owner could not be verified,
or the host cannot verify cleanup for the saved connection), and broader
fences, unresolved output or invalidated durable output still block. Eligible
rows can then be resumed with **Resume selected** or **Resume all**; scope
drain and settlement happen only on that resume, never during the check. A
resume whose outcome is unconfirmed needs a fresh live session check before
retrying. Neither option replays a prompt.

A turn lists the sessions it has an event of its own in: the sessions it
started, used or resumed, and the sessions that failed, closed or were
cancelled in it. An app restart that closed a connection is a host state, not
an outcome of the turn it interrupted, so a session the turn never used stays
in the turn it ran in and is not a candidate of the turn the restart happened
in. A genuine failure, closure or cancellation of that turn keeps it there.

The activity dashboard separates its overview, session display controls,
filters and sessions. Sessions are shown directly by default; **Group by** can
organize them by role, agent, or both (agents within each role). The cost breakdown
uses the same choice: one group per role, one per agent, both, or a single group of
all listed sessions when neither is on. It shows up to ten session cards per
page; **Older sessions** and **Newer sessions** move between pages. An opened
conversation starts with its two most recent messages. Load earlier messages
two at a time or choose **Load entire conversation** to see the rest.

Codex can also resume a selected ACP child in one call: `acp_send_child_task`
with `resume_child_id` and an empty `message`. The host reuses the saved
session's agent, model, effort, target, workspace, access, write scope and
settings where the current turn's grant permits them; the caller does not
restate the tuple. A retained writer's recorded scope is verified and reused,
so a writable resume needs no new `write_scope` or `intent_id`, and a supplied
scope that differs from the saved one is refused. A grant that no longer
permits the saved selection refuses the resume before any adapter starts. The
returned child ID is the original one, which a later follow-up can use. The
owner can also resume a council-owned session from the panel without a new
council assignment. A child that failed before its ACP session binding was
stored has no session to resume.

A saved model, effort or catalog that the current runtime no longer offers is
refused instead of being switched silently. A changed runtime revision alone
does not block an otherwise eligible resume: the host verifies the current
runtime, keeps the saved model and effort, binds the verified runtime revision
to the resumed session and records the previous revision on the resume attempt.
Model and effort selection changes still require a new linked replacement. The
same adoption applies to the Codex `acp_send_child_task` resume route when the
current turn grant still authorizes the exact saved tuple; a grant that no
longer matches the saved session in any field other than the runtime revision
refuses the resume.
After a confirmed unexpected failure, the host can reopen a resumable session
automatically without replaying its failed message. It attempts up to five
times, waiting 30–45 seconds before ordinary retries and five minutes after the
fourth attempt. MiniMax can probe its provider and back off on an outage.
The session's recovery status and attempt count are visible in
the activity panel and ACP observation tool. A retry is attempted only when
the preceding attempt is proven not to have dispatched; ambiguous contact or
cleanup stays held. Queued follow-ups wait for recovery and still require
their original authorization before dispatch. A deliberate cancellation or
unconfirmed cleanup does not trigger automatic resume. Recovery stops when the
originating authority ends; after a host restart, inspect the session before
continuing. A held or exhausted recovery leaves the conversation and worktree
available for inspection and an authorized replacement if needed.
Where a systemd user manager is available, new trusted-host launches use a
recorded per-session process scope, and a clean shutdown's transport
confirmation can prove that a finished session's process stopped. An abrupt
shutdown leaves a session held for review rather than assuming its process
stopped. See
[lifecycle and recovery](operating-reference.md#lifecycle-and-recovery).

Trusted full-host access is an explicit per-model choice. The Codex, Claude,
AGY, DeepSeek, Grok, MiMo, MiniMax Code, Muse, Pi, Qwen and OpenCode
direct-key source routes can run as the desktop user outside Bubblewrap, with
the files, commands, services and network available to that account. They do
not automatically run as root. A route is offered only when its installed
runtime and selected target are available. An isolated worktree identifies the
assigned working folder; it does not confine a full-host process to it.
OpenCode OAuth routes still require their own host route; they do not silently
fall back to a confined process. An owned process-group exit does not prove
that detached host processes stopped; host-writer output inventories therefore
remain unverified for acceptance.

DeepSeek defaults to standard mode. Agent Teamwork and its access boundaries
are described in the [operating reference](operating-reference.md#deepseek-agent-teamwork).

Trusted-host update recovery requires the adapter to verify both runtime
revisions and provide an identity for the parts of the route that stay fixed
across an in-place update. For new launches only Antigravity's CLI route
supplies this proof. A new Codex launch can follow an update when the granted model and effort
are still offered and only the CLI bytes changed at the same path under the
same owner. A changed path, owner, launch contract, companion runtime or adapter
source is refused with
`agy_runtime_rollover_refused`; refresh Antigravity models and grant again.
An open trusted-host session is never rebound. It keeps its process, recorded
runtime and workspace proof, and accepts follow-ups while the installed runtime
is proven to be such an update of the retained runtime it started from. A failed
route verification leaves the retained route in place: new starts and
follow-ups are refused until verification succeeds again. Disabling the route
ends continuation. Closed-session resume, confined (sandbox) AGY grants and
catalog-only changes are unaffected by this rule.

An open session also needs evidence that its account is unchanged. Claude Code
supplies it for host-access and sandboxed sessions. Antigravity supplies it for
host access, and only while its private sign-in file has not been replaced; a
token refresh replaces that file too, and the session then has to be started
again. Other adapters supply no such evidence yet: Codex, OpenCode, Pi, Grok
Build, Muse, MiniMax Code, MiMo, DeepSeek, Qwen and Mistral Vibe, plus sandboxed
Antigravity. For them the host compares the runtime a session was launched from
with the installed one before each follow-up. A different or unverifiable
runtime refuses the follow-up before anything is sent, and the session cannot
continue until that exact runtime is installed again; start a new session
instead. The adapter repeats the comparison before it prompts, except for
OpenCode host access, where only the host checks. Some adapters reuse a
successful check for up to 30 seconds, so an update inside that window is
noticed by the first check after it.

## Council And Ownership

A council is optional. Select agents without roles for direct ACP work. A
project without `.codex-council/` shows a warning and disables role controls;
no project shows no warning and offers a private workspace for writes.
Assigned roles need enabled selections. See the
[operating reference](operating-reference.md#council-and-ownership).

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

The turn picker's Auto-compact control is default-on for audited routes and
opt-out for the owner: a route is on by default only when the host's declared
measurement contract can serve it and an audited retained-history sample
substantiates that contract. `host-compaction.mjs` owns the static
`AUTO_COMPACT_ROUTE_EVIDENCE` registry; `auto-compact-route-evidence.json` holds
the aggregate-only audit behind it. Eligibility does not depend on the current
turn, a UI poll or a restart: only the audited route contract and the owner's
durable explicit decision change the checkbox.

Run the audit deliberately when retained history or a route contract changes:

```bash
node linux-features/acp-task-ui/audit-auto-compact-evidence.mjs \
  --json linux-features/acp-task-ui/auto-compact-route-evidence.json
```

The audit is read-only and bounded (default 2,000 journals, 256 KiB each,
64 MiB total), prints aggregate per-route counts only — never child/session
IDs, prompts or transcripts — and makes no provider call. Practical limits:
retained history is only this profile's local state, so a route with no retained
samples stays `unknown` (disabled) rather than inferred support; the 48-hour
fresh count describes current coverage, while route support itself uses the
historical audited samples plus the contract. Actual `/compact` scheduling still
requires a fresh verified occupancy (35%) or a valid labelled estimate (40%,
measured against the route's agent-reported window — a local model-catalog limit
alone never schedules) at a turn boundary, plus the existing queue, dedupe and
cleanup gates; a default-on route with no fresh reading simply waits. The
version-1 preference file recorded opt-ins only and had no explicit-off
representation; an old unchecked state was
indistinguishable from no preference, so the first run of this version applies
the new route default unless the owner turns the route off again (the new store
then persists that explicit off verbatim).

## Source Map

See the [operating reference](operating-reference.md#source-map).
