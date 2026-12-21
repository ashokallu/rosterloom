# Live Task List

A per-root-chat host-owned task list with native `desktop_task_list_read` /
`desktop_task_list_update` tools. The feature is disabled by default and can
be selected for a build. The opt-in fixtures below are not production
acceptance. Production host registration
is `host-desktop.js` → `installTaskListHost()` (real profile/root binding
via existing connection capabilities, no mandatory config gate), and
`readSnapshot()` is the scope-bound view host route. Like the
integrated-terminal route, the model tool route is enabled under feature
enablement plus the authenticated origin; no task-list-specific managed
restriction is enforced by an existing Desktop surface.

Rows can record an owner, a reported work location and a completion origin.
Changing an existing owner records a bounded handoff, marked as reassignment or
takeover. A reported commit requires its full Git hash; the list does not verify
that the commit contains the task's changes. Existing rows without metadata
remain readable.

The store binds its private state to a host-provided profile and task scope,
uses host-minted row IDs and revisioned operations, and keeps durable
idempotency receipts (≤4,096 per receipt page). The list holds up to 512
rows, with up to 2,048 UTF-8 bytes of text per row and a 512 KiB budget for
the serialized item array. The host-generated `createdAt`, `updatedAt`, and
`completedAt` timestamps are excluded from that budget so legacy lists retain
their capacity.
The complete stored record, including timestamps and receipts, is capped at
4 MiB. An update can contain up to 64 operations within a 64 KiB normalized
request budget.

**Rolling back.** Earlier builds hold at most 256 rows. A list with 257 or more
rows is intact, but an earlier build cannot display any part of it: it rejects
the whole ledger as `corrupt_state` on every read and update, before it
publishes anything. That build never truncates, resets or edits the ledger, the
receipts or the reason sidecar (it only removes its own abandoned temporary
files), so no row is lost and an older client cannot overwrite one. Opening the
list with this build or a newer one shows every row again. To read a list in an
earlier build, first bring it back to 256 rows with this build. There is no
supported way to view rows 257 and above in an older build. Status reasons
live in an advisory sidecar that an earlier build ignores, and drops when it
changes the row they describe.

The sidecar is sized from the largest reason entry that JSON can encode, for
every entry the reader accepts, so the entries of the stored rows and of an
update in flight always fit together. An update whose sidecar cannot fit is
refused as `reason_unavailable` before anything is replaced, so an interrupted
write cannot cost a stored reason its row.

Rows may record an ACP child link (`acpChildId`) with an optional `acpRole` and
`acpAgent`. The link records an assignment and grants no session access.
Older rows may lack these fields or timestamps.

Full snapshot pages default to 50 rows and allow up to 256; a 512-row list
is read through pages. Summary pages default to 8 rows and allow up to 20,
with task text excerpted to 180 Unicode code points. The host applies filters
and sort before pagination. Filtered
reads report `totalMatching`, and `nextOffset` is relative to that filtered
order. The response budget is 512 KiB plus 256 bytes for the
envelope, with the same timestamp allowance as the item budget.
Rows use the `pending`, `in_progress`, `blocked`, `completed`, or `cancelled`
status. The host must create the private state directory and provide
authenticated scope and synchronous lifetime checks. An interrupted
publication or a retained lock requires reconciliation; it is never silently
replayed. When a page fills, older receipts move into immutable, hash-checked
pages and remain available for retries. New updates are refused at 65,536
receipts or 32 MiB of archived receipt pages; reads and exact retries remain
available, and a new chat starts a separate list. Older builds cannot read a
compacted record. Recovery and
writes are serialized with util-linux `flock`; its
kernel lock is released on process or worker exit. Native packages declare
the dependency, while AppImage needs it available on the host. Network
filesystems are refused. State operations use an open
directory descriptor so replacing the state pathname cannot redirect a write;
an observed replacement after publication is reported as uncertain. This
does not isolate the files from another full-host process running as the same
user. A `not_applied` result describes that attempt only; it does not resolve
an earlier unknown outcome for the same operation. The Desktop host persists
the state-directory identity in a separate private
directory and checks it during use and on restart, refusing a replaced
directory (`state_identity_mismatch`) instead of starting fresh while the
identity record is retained. If task-list data remains but that identity record
is missing, installation is refused with `state_identity_missing`. The main
loader uses Electron's actual `userData`
path to partition Desktop profiles. An account switch retires in-flight calls,
but stored lists are keyed by Desktop profile and chat ID, not account ID. A
subsequent observed turn can use the same connection; retired turns and calls
remain fenced.

Disk work runs in a worker. The coordinator rechecks the host's lifetime and
policy at its publication admission point. Active operations and waiting
requests have shared limits across tasks. A retirement that arrives first
prevents publication; one that follows admission remains pending until the
worker settles. A worker retains its slot and task scope until it exits. A
lost worker's result remains unknown; a later request rechecks the durable
store and can recover a dead worker's lock without replaying the old request.
For new locks, the next worker verifies the published inode and record digest
and syncs the directory before releasing an uncertain publication.
If a direct store caller survives an uncertain publication, the same store
instance retains up to 2,048 in-memory proofs and may reconcile on a later request
only after syncing and matching the exact lock, published inode, and record
digest. Beyond that limit, an uncertain scope remains held while its owner is
alive. The original result remains uncertain; changed or unverifiable evidence
stays held.
New locks publish their owner atomically, including if a worker crashes during
creation. An ownerless or unverifiable old lock remains held for reconciliation.

The ingress binds every call to the actual local app-server connection,
root task, profile and active turn; a model-supplied ID is not authority.
Retired turn and call IDs remain fenced for the connection lifetime using a
fixed-memory, private temporary index. It holds at most one million records
(about 101 MB) per connection. If it fills or cannot be maintained, task-list
calls are refused rather than replayed; restart the app to create a fresh index.
At most four million records can be retained in one main-process context across
ACP and task lists. Tombstones remain for a connection's lifetime; a fresh
connection starts a new index rather than inheriting the old connection's fences.
It checks active local turns and a narrowly recognized root-thread shape
(`parentThreadId: null`, `sessionId === id`, `source: "vscode"`). The
production binder in `host-desktop.js` re-proves the origin it owns (exact
local connection, current account, active turn) as a live lease retiring on
`account/updated` / `account/login/completed`, connection death, or worker
admission. That lease is not a managed-policy witness: the owner
route-pause policy governs ACP routes, the plan-approval gate governs ACP
council plans, and the upstream `update_plan` gate belongs to Codex core
and is untouched. Main may supply a refining managed check later; by
default no additional restriction is enforced. The host composition
(`host.js`) binds the root lookup to
the same local connection and retains the profile lease through
publication. Main passes only its Desktop profile string (and
`getConnection`); everything else is host-checked.

`connection-shape.js` is the single adapter between the Desktop app-server
registry and this feature's connection contract. The registry hands out one
object per host id: older Desktop builds registered the raw app-server
connection, current builds register a public client facade that wraps it and
exposes the connection lifecycle instead of the raw connection's identity
surface (`isLocalAppServerConnection()`, `disposed`, `connection`). The adapter
projects either shape onto the contract the host needs (`hostId`,
`hostConfig`, `isLocalAppServerConnection()`, `disposed`, `connection`,
`captureRequestLifetime()`, `registerInternalNotificationHandler()`,
`readThread()`) and refuses anything it cannot prove. The facade never
publishes its transport, so its request lifetime doubles as the transport
identity: a retired lifetime means a replaced transport, and the host retires
the lease instead of serving a stale list. The adapter is idempotent, so the
main-bundle bridge and the staged runtime may each adapt at their own entry
point without changing the connection identity.
For native MCP calls, the main process binds the server's accepted socket to
the request and checks its kernel peer credentials against the live local
app-server process. The observed active tool item and its arguments must also
match. Calls are refused if either witness is unavailable or retires. The
list is distinct from upstream `update_plan` and neveroverrides an explicit upstream off setting.

The bind sits after upstream's request-token refusal on that pipe callback, and
the MCP hook requires the refusal's exact shape. Upstream can also serve app
tools to a Desktop-owned MCP socket behind its own gate. That route does not
pass through the bound callback, so task-list calls arriving on it are refused
as unverified rather than trusted.

Patch wiring: `live-task-list-native-tools` (order 20771) advertises the
catalog via the shared rspack native-tools patch; `live-task-list-core-hook`
(order 20772, after the ACP core hook at 20769) intercepts
`item/tool/call` in the main decoder. `live-task-list-mcp-hook` (20773)
binds and dispatches the native MCP route. These compose with terminal and ACP
tool families and insert before ACP, so unrelated tools keep their existing
routes. When the app server runs in a utility process, the MCP hook uses the
ACP native relay's local connection and bounded tool-item notifications. The
public client facade alone cannot establish the observed call or authenticate
the pipe peer. The direct local connection still works in the same-process
layout. Without `globalThis.__codexLinuxLiveTaskListIngressV1` the hook is
inert. The renderer cases refuse with `core_origin_required`; only the main
decoder performs authorized work.

Use **Archive all** to move active reminders into **Archived reminders** for
the current chat. Each archived item retains its text, attribution, and archive
time. **Restore** returns it to the active list. The archive holds up to 256
items, and only active reminders are included in the agent's reminder read.

Reminders: the same per-root-chat host store (a `reminders` kind with its own
state directory, so records never share filenames with the task list) holds
up to 64 plain-text reminders per chat, each at most 512 UTF-8 bytes, with a
host-stamped `source` of `owner` or `main`. The 512 limit is bytes, not
characters: the JSON Schema `maxLength` and the view input's `maxlength`
count characters, so multibyte text (CJK, emoji) is validated by byte length
in the view and the store, and the view shows an actionable message when bytes
exceed 512. The store's item budget is 48 KiB, which holds a full
64 × 512-byte list (~37 KiB with JSON overhead); pathological escaping still
hits `state_limit` as a backstop. Both actors mutate only through
revision-bound operations (`create` / `update` / `delete` / `reset` with
`expectedGeneration`, `expectedRevision` and a stable `operationId`, reusing
the task list's durable receipts, so an identical retry replays and a reused
ID with different content conflicts). Main edits through the
`desktop_reminders_read` / `desktop_reminders_update` native tools (actor
`main`, bound to the exact local connection and active turn like the task
list). The host stamps `source` on every edit from the authenticated writer.
The host assigns `priority` separately. Reminders whose text matches the
current packaged preset are Default. All other reminders are Owner, including
edited or older preset text. Both Tasks surfaces and the agent read tool show
pinned reminders first. Within each group, Owner reminders precede Default
reminders unless a manual order is saved. Owner reminders take precedence over
Default reminders within current instructions and grants. Load default
reminders adds missing packaged text without duplicating active or archived
rows. Shipped pins apply only to newly added rows with room under the five-pin
limit. Owners can unpin any row.
Owner routes (`linux-live-task-list-reminders-read` /
`-reminders-mutate`) act on the view's explicitly selected root chat. Both
sides require the authenticated local owner connection (the requesting
window's registry at request time) and a validated canonical root
(`readThread`: `parentThreadId: null`, `sessionId === id`, `source: vscode`),
with per-chat `generation`/`revision` and host-stamped provenance; the actor
is hardcoded host-side (`owner` mutations, no actor reads), never taken from
the renderer or the reminder text. Cross-task CRUD by the authenticated
owner on the same connection is explicitly allowed: matching the requested
root to the active WebContents route is not a requirement. The native Main
tools keep current-chat origin semantics (exact local connection + active
turn); agent handoffs with an explicit target task/session ID are a planned
separate feature, not introduced here. Reset clears only the selected chat's
reminders; other chats keep theirs.

Before the authenticated Main tool adds a task row, the host initializes a
pristine reminder list with the shipped defaults. It waits for the durable
reminder write before submitting the task-list update. An initialized list
keeps its existing edits and resets. Reminder reads remain read-only. A failed
or unconfirmed initialization leaves the attempted task rows unwritten.

When Desktop runs the composed Codex CLI and advertises this feature's native
reminder tools, native shell, patch, and shell-input calls in the root turn
check in with the authenticated task-list host before executing. The host
requires a complete active-reminders read, a subsequent task-list read, and a
committed task-list operation that records an in-progress item in that turn.
The agent can reuse a task by updating it. A fresh turn or connection needs
fresh intake. A denied check returns instructions to the agent before the
work tool runs. Chat-only turns can reply without creating a task.

Per-prompt context: no patch in this feature intercepts how the Desktop
builds the next prompt — the core hook only observes `turn/started` after
the prompt exists — and `turn/start` carries no non-user context field, so
direct reminder injection is not wired and is not claimed. What the feature
does guarantee: the `desktop_reminders_read` catalog description (advertised
by this feature's own native-tools descriptor at 20771, independent of ACP
enablement) carries a first-tool-call-of-every-turn instruction, and the
read is durable across compaction and restart. The composed CLI enforces the
read for the work tools described above. `prompt-context.js` formats the
same snapshot into a bounded payload (header + rows + guardrails, 4 KiB cap)
for a future seam. Full automatic injection would require a supported
app-server channel for non-user turn context (or an upstream protocol
extension), reviewed on its own — prepending reminders to the user `input`
items is not such a channel, since it would alter the user's message.

Visible view: task-list tool calls keep the upstream chat presentation. The
feature adds no inline card and no tool renderer to the chat. Its one webview
change is a notification tap that forwards each `mcp-notification` message to
the feature's notification bus. An open Tasks panel or Workbench tab refreshes
when a `desktop_task_list_*` item starts or completes, and at once on
completion. The renderer fails closed when the notification tap cannot be
matched uniquely; installed behavior still needs a package build and live
verification.

Design: each chat has one shared controller, and each open view (the Tasks
panel, a Workbench tab) is one listener. An emission repaints each open view
once, so repaint cost does not grow with the number of task-list tool calls in
the chat.

The task header also offers a **Tasks** button for the current chat. Its panel
shares the same scoped live controller and notifications as the Workbench tab for that chat;
closing the panel releases its subscription. It does not grant edit authority.
**Open in Workbench** opens the same live task list in a larger right-side tab,
with its own scroll and group state. The tab opens in the primary window. When
this chat is shown in another window, the primary window is first moved to this
chat so the tab can open there. The button is unavailable if the native
workbench integration cannot be identified in the current upstream bundle.

The view keeps content-free render counters: mounted views, renders, rows
rendered, time spent rendering, refreshes and host fetches. A view keeps the
rows it already shows when only its header changed, so the rows counter
counts the rows a render actually built and a refresh that does not change the
list adds renders without adding rows. An unchanged row also keeps its
serialised form, so the views of one chat do not serialise the same list once
each. That reuse compares a nested value by shape as well as by identity: a
handoff list edited in place is a change, and the view shows it again. The
host times its
own read and publishes both sides to `perf.json` in the feature state directory
(`$XDG_STATE_HOME/codex-desktop/live-task-list/perf.json`). That file carries
counts and durations only - never a row, a thread id or a path - and it is
rewritten in place, so an active chat cannot grow it without limit. The
counters are shared per renderer realm the same way the other live task list
globals are: the runtime is injected into several lazily loaded chunks of the
same webview, and those chunks share one global, so every copy of the module
counts into the same set. The host also records whether a renderer reported at
all, so a missing report is never read as an idle list. Read it after a busy
stretch to see what the list costs the renderer; the recipe is in
[Troubleshooting](../../docs/troubleshooting.md#the-renderer-burns-cpu-and-nobody-can-say-why).

A view that already shows the same list keeps its rows. The view compares the
content it is about to draw with the content it drew last time, and an
unchanged list is not rebuilt, so one changed row costs one rebuild in the view
that shows it instead of one rebuild in every view of the chat.

An opt-in test can exercise the ingress against a selected local Codex CLI in
an isolated profile with a mock model and mock policy. Set
`CODEX_TASK_LIST_CLI_PROBE` to the absolute CLI path when running
`node --test linux-features/live-task-list/real-app-server.test.js`. The test
does not establish the production Desktop or managed-policy boundary.
The same opt-in runs `real-mcp-app-server.test.js`, which exercises actual
app-server MCP events after a synthetic account update with a fixture peer
witness; it does not establish the installed Desktop peer boundary.
To check a selected installed app's decoder without modifying it, set
`CODEX_TASK_LIST_INSTALLED_ASAR` to its absolute `app.asar` path when running
`node --test linux-features/live-task-list/core-hook.test.js linux-features/live-task-list/mcp-hook.test.js`.
