# ACP Child-Task UI Operating Reference

This guide describes the source behavior of the optional ACP child-task
feature. Package, installed and live-provider behavior require their own
checks. The feature is disabled in committed configuration.

## Selection And Grants

In a new chat, the owner can choose a trusted-host route and automatic plan
approval before the first Send. The choice is bound to the task and accepted
turn returned by that Send; an unrelated or unconfirmed task does not inherit
the approval.

OpenCode model discovery runs the installed `opencode models` command as the
desktop user so it sees that CLI's local service and configuration. Desktop
requests that automatic updates and model fetching be disabled for this
listing; it does not start a prompt or login. Models listed by the CLI are
selectable only when the ACP adapter also advertises a usable route and effort.

Pi provider status comes from its current local configuration and its installed
CLI's model listing. A removed provider is not kept solely because an old
model cache mentions it. Configured providers without a usable ACP route remain
visible as unavailable; the listing itself does not grant access. Discovery
starts after the first readiness paint and reuses a short-lived snapshot;
refreshing models asks Pi for the current inventory again. Owner-configured
HTTPS API-key providers can use literal keys or `$NAME`/`${NAME}` references
to the desktop process environment. Command-backed keys are unavailable. A
changed provider configuration is checked again before a new session and
credential projection; existing children retain their original route.

Claude model discovery uses the installed CLI's headless ACP catalog and the
effort options it advertises for each model. Model-selection settings and
selected account and device identifiers are projected into a private,
temporary sandbox home; the owner's profile and history are not mounted. The
CLI fetches its account-aware catalog through the existing pinned Claude
proxy. This fetch requires Claude's nonessential traffic and telemetry to be
enabled; error reporting and automatic updates remain disabled. If no usable
account identity is available, the CLI may show only its built-in models.
When Claude advertises a main-agent persona for a configured custom agent,
the ACP session preserves the CLI's existing choice and checks that it stays
unchanged. Other unclassified session controls remain unavailable.

Qwen Code reads models from its configured token-plan route and obtains each
model's effort choices from the ACP selector. Effort names are not a packaged
list; the selected model and effort are checked again when the session opens.
If the CLI omits a selected effort from a request, the parent broker forwards
the selection; a conflicting effort is refused.
When Qwen's session telemetry includes a complete response and its duration,
the panel derives request speed from that measured duration, including on the
trusted-host route. The session's reported window and the last measured
request total are shown separately; the latter is an estimate, not current
context occupancy. Missing or inconsistent telemetry produces no speed.
The CLI's global effort menu can differ from its per-model ACP selector. Qwen
Code 1.0.0-preview uses a native executable that this sandbox launcher does not
yet support; Qwen Code 0.28.4 is the currently tested release for this route.
Vibe reads its supported wire efforts and default levels from the installed
CLI and SDK during its isolated runtime check, then combines them with the
account catalog. A catalog level the installed SDK cannot send is not offered.

Antigravity model and thinking-level discovery is dynamic: models and
efforts come only from what the live ACP `configOptions` advertises on the
wire, never from a packaged list. When the installed `agy` CLI supports ACP,
Desktop uses that CLI and its existing sign-in for new sessions. Otherwise it
uses the separately installed standalone ACP server. The selected executable
is checked again before launch; the CLI and server catalogs may differ.
Each confined session receives its own temporary credential copy, which is
removed when the session's process and network lease have stopped.

The panel selects an agent, model, effort and target for the next Send. The
host checks the current selection, runtime readiness and the owner-selected
access before starting a session. A stale catalog or runtime can require a
refresh; provider credentials must be available for the chosen harness.
When a workspace folder is assigned to a model and effort, selecting isolated
worktree writes switches that pair back to the default isolated target. The
folder and the choices for other model/effort pairs are not changed on disk.

### Panel selection and role controls

Selected council members can be assigned to roles or left unassigned. A
selection is a draft until the host commits current-turn access. Role and
parallelism controls do not start provider calls on their own.
For an active council, an enabled role needs at least one selected model, and
a model selected for a role needs that role enabled. The panel reports either
mismatch and blocks Send until it is fixed. Saved, unselected members remain
dormant; assigning a role to Main pauses its saved ACP members.

### Grant interpretation

A grant is scoped to the active task and selected agents. A read-only grant
cannot become a write grant. An isolated-worktree or current-checkout target
must be selected explicitly and supported by the adapter.

An owner-panel start derives its run target, process access, workspace and
send details from the current grant; the renderer supplies only the agent, the
prepared message and, when the agent has several granted model and effort
choices, the selected choice. The host still applies the same readiness,
route-pause, trusted-host and uncertain-delivery checks as an explicit owner
send, and a missing, revoked, superseded or ambiguous grant refuses the start.
The orchestrator's `acp_send_child_task` tool uses the same derivation for a
start and for a follow-up to an existing session. The exact selected access
and target determine scope for every role. A writable selection covering
the whole target can supply that default. A separately scoped selection
requires verified scope, and a retained session keeps its recorded scope.

An owner-panel follow-up to an existing open session can also be sent in one
click: the host derives the session's saved agent, model, effort, run target,
workspace and process access from the durable child record, and derives the
access the current grant still records for that exact tuple. The saved session
remains the follow-up authority, so a session from an earlier turn can still be
continued; a grant that no longer records the session's access refuses with a
process-access mismatch instead of silently widening it. The ordinary
follow-up path keeps queued, delivered, failed and uncertain receipts intact,
and an uncertain message is never replayed. A current-checkout follow-up uses
the current grant's recorded selection for that exact tuple instead of another
confirmation; without that current grant confirmation, the explicit
direct-branch acknowledgement is still required. Resumes keep their existing
explicit contract.

### Grant preparation bounds

The composer Send waits on the grant preparation, so the host's own bound on
that preparation has to stay inside the renderer's budget. The renderer
abandons a council preparation after 120 s and a plain preparation after 10 s.
A host that keeps preparing past that window can only turn a slow preparation
into a prompt the owner sees as lost, plus orphaned host work that competes
with the next Send.

The host bounds the two parts of the preparation that had no bound:

- The trusted-host route refresh is bounded at 20 s per selected kind. An
  explicit refresh no longer waits indefinitely for an automatic refresh that
  is already running: it waits only inside that bound and then starts its own
  attempt. The superseded flight cannot register a route, because the
  generation guard rejects a stale generation.
- The preparation itself is bounded at 70 s. A preparation that runs out of
  time reports `this ACP selection exceeded the host preparation deadline of 70
  seconds`, so the owner reads the real reason instead of one message that
  covers a superseded, an aborted and an expired selection alike.

Together the two bounds stay under the renderer's council budget, so the host
answers the preparation before the renderer gives up. The host's own
diagnostics keep the measured preparation duration and the renderer's preflight
duration apart, so a delay that was not the host's grant preparation is still
visible as such.

An owner-panel follow-up is an explicit owner action on that child session.
It is not authorized by the separate Codex turn grant, so revoking that grant
does not cancel a follow-up the owner already queued. A queued Codex follow-up
under an ordinary turn grant is rechecked against that grant before dispatch.
An Autopilot follow-up is instead rechecked against the owner's Autopilot
selection and switch. Route pauses apply to all three.

The optional Qwen protocol feasibility probes require a locally installed Qwen
CLI, Bubblewrap and socat. They use a synthetic provider and do not contact an
account. With a private disk-backed temporary directory whose path is at most
50 bytes, run them explicitly as follows. They are not CI gates; the
provider-free assignment and peer-verifier suites are.

```sh
CODEX_QWEN_PROTOCOL_TEST=1 node --test --test-concurrency=1 \
  linux-features/acp-task-ui/host-assignment-peer-feasibility.test.mjs \
  linux-features/acp-task-ui/host-assignment-qwen-feasibility.test.mjs
```

### DeepSeek agent teamwork

Enable agent teamwork applies to new sessions for the exact DeepSeek model and
reasoning effort on that choice card. Other choices default to standard mode.
Teammates share the lead's working directory, worktree, filesystem access
and selected model. Trusted full-host
teammates can reach the host, and extra model calls can increase cost. Resuming
a session preserves its Teamwork selection. With tool network disabled, the
Desktop project shell is currently available only to the lead, so teammates can
inspect files but cannot edit them directly. The ACP server waits for active
teammates before completing the prompt; the broker then closes provider access.

DeepSeek's real-CLI teamwork tests require the installed system harness,
Bubblewrap, the staged project tools and a short private disk-backed `TMPDIR`.
They use synthetic local providers, not account credentials. They are opt-in,
not part of the provider-free CI gate:

```sh
CODEX_DEEPSEEK_NATIVE_PREPARATION=1 node --test --test-concurrency=1 \
  linux-features/acp-task-ui/host-deepseek-teamwork.test.mjs \
  linux-features/acp-task-ui/host-deepseek-real-host.test.mjs \
  linux-features/acp-task-ui/host-deepseek-custom-trusted-integration.test.mjs
```

The real confined-runtime cases in `host-deepseek-runtime.test.mjs` additionally
need a pinned Desktop Node runtime. For an installed Community app, run them
with `CODEX_DEEPSEEK_RUNTIME_INTEGRATION=1` and
`/opt/rosterloom/resources/cua_node/bin/node --test --test-concurrency=1`.
Their fixture uses an empty home and a zero-request broker.

### Provider checks during recovery

After a remote failure, the five-attempt automatic resume can use a provider
health check when the adapter supplies one. MiniMax Code currently supports a
tool-free Messages request to its managed endpoint using the selected model,
effort and current managed credential. The request contains only `Reply OK.`,
has a small output bound, and carries no task prompt, workspace or tools. It
can consume provider usage. Other adapters retain the existing retry behavior
until they supply a compatible check.

A completed provider response permits the ordinary resume attempt. A confirmed
provider outage or rate limit increases the retry delay; an authentication
failure holds recovery. An inconclusive check is not labeled an outage and
keeps the existing resume behavior. A probe whose own cleanup is unconfirmed
holds recovery. The check does not replay the failed prompt or override the
existing grant, cancellation, delivery and cleanup requirements. If a resume
is waiting for the prior writer's checkout to be reconciled, later attempts
recheck that local condition without repeating the provider health request.

## Owner Route Pause Policy

The owner may withhold routes using
`${XDG_CONFIG_HOME:-$HOME/.config}/codex-desktop/acp-route-pause.json`.
The policy can pause entire agent kinds or restrict a kind to selected
model/effort pairs. The host rechecks it at dispatch boundaries. A missing file
pauses nothing; an unreadable or malformed file is reported as unavailable.
A policy edit cannot recall a prompt that has already been sent.

## Council And Ownership

Council is optional and specific to Desktop ACP sessions. Project configuration
is in `.codex-council/config.jsonc`; the shipped [setup guide](../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-setup.md)
describes setup. Main owns scope, acceptance and integration. Selected roles
and their grants do not make Main's own review independent.

Removing the project from a new chat clears its project council and reloads the
project-free agent inventory. New and project-free chats do not automatically
restore a previous council; use **Fill from previous** to choose it explicitly.
Reset stays effective across ACP off/on. With no project, an enabled writer
works in a separate private workspace; current-checkout writes require a project.

## Plan Approval Gate

Unassigned ACP work can proceed under the owner's request and current grant
without a council round plan. For role-assigned council work, automatic plan
approval lets the round proceed within that grant; otherwise, display the
`ACP round plan:` and obtain the matching structured decision. Pending decisions
and explicit refusals still hold dispatch. The host checks the current grant,
access selection and runtime readiness in either mode.

### Panel approval state

The panel's auto-approval setting applies to subsequent Sends; turning it off
does not cancel work already invoked.

## Responsive Follow-ups

**Queue follow-up** holds the message in a bounded, per-child ordered queue
until the session is free. **Steer running turn** is available when the exact
live turn is eligible and the adapter advertises steering. Steering also needs
the adapter to refuse a steer that arrives while idle, which no capability
reports. Desktop therefore requires stable Codex ACP 2.12.0 or later, or stable
Claude ACP 0.64.0 or later. The adapter injects the message into the active turn
or refuses it if that turn has already ended. A refusal leaves the message in the composer.

**Interrupt turn** requests cancellation of the active turn. Desktop confirms
the interrupt when the adapter reports cancellation and the same session is
available for a follow-up. **Close session** ends the session.

For Claude, Desktop reads the version the running adapter reports when it
connects. If that report is missing or differs from the verified installation,
neither **Steer running turn** nor **Interrupt turn** is offered. Without the
steering advertisement, only steering is withheld. The session and **Queue
follow-up** work in each case. Claude releases 0.61.0 to 0.63.0 advertise
steering but start a new turn instead of refusing an idle steer. Live idle
refusal and steering have not been checked on releases other than 0.113.0.

Claude **Interrupt turn** is limited to ACP 0.113.0. Cancellation is a standard
ACP method, but its reply does not show that the same session will answer the
next prompt correctly. Another version needs a live same-session check first.

A steering message that is injected, or whose delivery cannot be confirmed,
withdraws Claude **Interrupt turn** for the rest of that live session, including
later turns that were not steered. Claude Code can keep running a steered
message after reporting a turn cancelled, and the host cannot tell when the
session is clear of it. A refused steer that injected nothing does not withdraw
it. **Steer running turn** and **Queue follow-up** stay available.

### Recovery after startup or turn failure

- If a saved binding is available, reattach it without sending another
  prompt. Check the existing turn before sending further instructions.
- If startup never established a binding and Desktop proves the prompt was
  never dispatched, recover with a linked replacement after cleanup is
  confirmed. Reuse the saved assignment. Use the current write grant for a
  fresh isolated checkout when the failed startup has no saved scope to
  migrate. Keep the earlier checkout and failure history available.
- When delivery is uncertain, first check the turn and any observable
  effects. A repeated read-only assignment may cost additional time and
  tokens. For work that can change state, reconcile the earlier attempt
  before sending it again.

Relocated Codex resume requires provider CWD evidence for the exact checkout.
Production Antigravity uses linked replacement for relocated checkouts because
its runtime does not supply a relocated-session CWD verifier.

The send receipt says which path ran:

- Idle child with `completion: "settled"`: the historical path returns the
  agent reply. It does not create a queue entry or repeat unrelated startup.
- Idle child with `completion: "accepted"` (the installed Desktop default for
  follow-ups): the call returns after durable local invocation evidence, not
  after the model turn. The receipt says `completion: "accepted"`,
  `accepted: true`, `continued: true`, `delivery: "local-write-complete"`
  (or `"invoked-unconfirmed"` with `uncertain: true`), and `messageId`. The
  operation, output lease and writer lane stay fenced until settlement.
- Busy child, queued: `ok: true`, `queued: true`, `accepted: true`,
  `completion: "queued"`, `delivery: "queued"`, `messageId`, `queuePosition`,
  `queueLength`, `continued: true`. An explicit `completion: "settled"` waits
  for that queued turn to finish; explicit `"dispatch"` waits for its dispatch
  acknowledgement.
- Busy child, steered: `ok: true`, `steered: true`,
  `delivery: "delivered"`, `messageId`, `continued: true`.

Desktop defaults follow-ups to `accepted`; direct host consumers default to
`settled`. Writable sends keep their operation fence until settlement.

Queue dispatch is FIFO and happens only after the current prompt has fully
settled. Before any adapter prompt the host rechecks the exact turn grant and
plan approval, or the owner's current Autopilot selection. Both paths check
route pause, native origin, child status, target mode, project, session binding
and live session. A queued item that cannot pass those checks
is marked failed with its actual delivery class; the messages behind it fail
with `delivery: "not-dispatched"` rather than overtaking it. A message that was
not dispatched keeps its `messageId` and is appended with a
`failed-unconfirmed` activity record, so a reader can distinguish "failed
before dispatch" from "response observed". There is no automatic retry.
An accepted native follow-up retains a host-owned lease for the exact parent
turn and connection, so returning the tool response does not discard it. The
lease ends if that turn or connection retires, and current grants are still
checked before dispatch.

A queue acknowledgement is durably recorded before it is returned; a failed
write is refused. After restart, the record is reported without replay as
`interrupted-not-dispatched` when it was still queued, or as
`interrupted-uncertain` when dispatch may have started; the original text is
preserved in the queue view and transcript. Completed and definite-failure
records are removed; interrupted records remain for inspection. Cancellation or
shutdown fails the queue explicitly. If retirement cannot be recorded, shutdown
retains queue ownership and retries rather than claiming it is clear.

A same-child follow-up reuses the readiness captured by its live session
instead of launching another adapter probe. Grant, pause, target, origin,
binding, model/effort and session identity are still checked at every
admission and dispatch. Route timing rows separate child read, readiness
(fresh or reused), intent reservation, target authorization, route health,
admission, queue persistence/recovery and prompt write.

`read` returns a `followUps` view when this child has queued or recent
follow-ups: `{ schema, queueLength, draining, state, blocked, items, recent }`.
Each item reports `messageId`, `sessionId`, `state` (`queued`, `sending`, `sent`,
`delivered`, `failed`, `interrupted-not-dispatched`, `interrupted-uncertain`),
`delivery`, position, authority/source IDs, target and timing.
`list` returns only the bounded queue summary. `codex_grant` advertises
`dispatchCapabilities.followUps` with the queue state vocabulary, a host-wide
`steering` boolean and the selected `steeringKinds` that provide real steering.
The boolean does not establish steering support for an individual child.

### Follow-up delivery states

A follow-up's `delivery` is the evidence of what actually happened to the
message, and each value means one thing:

| `delivery` | Meaning |
| --- | --- |
| `queued` | Accepted into the queue and never handed to the provider. |
| `uncertain` | Dispatched, but the outcome was never confirmed. Never replayed. |
| `not-dispatched` | Proven never sent. |
| `invoked-unconfirmed` / `local-write-unconfirmed` | Invoked or written, no confirmation. |
| `response-observed` / `complete` / `delivered` | The agent answered. |
| `sent` | Handed to the adapter; no provider receipt observed. |

`queued` is a known state, not an unknown one: the message is safe in the
durable queue record and has not reached the provider. The view's `blocked`
field names what the queue waits on — `{ kind: "active-prompt" | "dispatching" |
"recovery" | "draining" | "none", messageId, since }` — and each queued item
repeats it as `waitingFor`, so a reader never has to infer delivery from
silence. `position` and `queueLength` are set on the live queued items, and
`waitingFor` is set only while an item is still queued. The
`acp_manage_queued_followup` read returns the same evidence (`state`,
`delivery`, `queuedAt`, `startedAt`, `settledAt`, `reason`, and `position` /
`queueLength` / `waitingFor` for a queued item) next to the exact message
text.

## Visible UI Contract

The panel distinguishes a next-Send draft from current access, shows child
state and results, and reports when a route is unavailable. The renderer does
not own credentials or execute commands.

### Panel refresh cost

The panel re-reads the host on a timer. A session that is working keeps the
fast cadence of one poll every three seconds. A conversation with no working
session falls back to the slow cadence of one poll every twelve seconds. A
turn that started after the last snapshot is watched on the fast cadence, so
a new session appears without waiting for the slow one.

A poll renders the page chrome every time, but it rebuilds only the session
cards whose content changed; the other cards keep the DOM they already have.
A user action, such as changing a filter, renders every card in full.

The host answers that poll from the store's list path. The store keeps the
summary it derived for a child and reuses it while the child's record, its
journal head and its genesis frame are unchanged, so a poll that finds no
change reads the record headers instead of every record. A changed child is
derived again from the journal, and the authoritative read path still
verifies every record it returns.

### What a poll reports

Both sides of a poll report their own cost, so a slow poll can be attributed
without profiling the renderer.

The store's list path counts how many child summaries it reused and how many
it derived again. The service records those counts as `reused` and `derived`
on the `list`/`store-list` route timing.

A cold poll reads each child's committed state instead of replaying that
child's journal. The child's record is the checkpoint of its journal and the
journal publishes a checksum-protected head, so a record that is that
committed head already carries the whole state. The poll ties the two
together — the head's checksum, the record's sequence and hash, the
committed frame's hash and the projection's digest — and reads the committed
frame directly, without deriving the head and without replaying the chain. A
record that is behind its journal, a journal that fails its checksum and a
projection that does not match its digest each fall back to the full derive.
The cost of a cold poll therefore grows with the number of children and not
with the length of their journals.

The poll shares the root journal lock with the agents' writers and waits for
that lock for a bounded time. If it remains busy, the default list fails with
`STORE_BUSY` rather than silently reporting an old session state. A stale
projection is available only to an explicit internal opt-in whose consumer
reports its age; authority-sensitive callers do not opt in. Overlapping
requests for the same parent share a locked snapshot. The service records how
long the poll waited as
`lockWaitMs`, a lock that stayed busy as `lockBusy`, a served projection as
`servedStale` with its age in `staleAgeMs`, and the number of operations
queued for the same root as `queueDepth`. The same row breaks the wait down
further: the time the poll waited its turn in that queue as `lockQueueMs`,
the time spent preparing the lock as `lockSetupMs`, the time spent waiting
for the file lock as `lockFlockMs`, the time spent inside the lock as
`lockBodyMs`, the whole wait and work as `lockTotalMs`, the queue depth
recorded with the lock as `lockQueueDepth`, and whether the poll joined an
in-flight poll instead of running its own as `listCoalesced`.

All sessions share that root lock, so output that only feeds the display is
batched while turns run:

- Tool progress reaches the panel from memory. The first update of a turn is
  written promptly and later updates at most every 15 seconds. The end of a
  turn writes its own final progress. A crash can lose only the newest
  progress title. A refused extension request is written promptly as its own
  record, and a later update does not replace it.
- Streamed text is flushed every 250 ms. The interval grows by 50 ms for each
  concurrently streaming session above five, up to two seconds, and a crash can
  lose at most the text that is not yet flushed. Text that pauses is still
  flushed after 250 ms, so the end of a turn does not wait for the longer
  interval.
- A flushed chunk is durable in the journal. The child's record is replaced
  once per 16 chunk frames, and every reader replays the frames after it.

Ordinary display reads reuse the chat's sibling list and a passing checkout
check for up to five seconds. A replaced checkout, replaced Git storage, a
switched branch or a new session in the chat ends the reuse at once. A resume
check, a complete-result read and every action check again. Expired evidence is
released while the host is idle.

Two provider-free benchmarks cover this. `host-session-scale-bench.mjs`
measures the list and read routes with many working sessions, and how long
streamed text waits before it is durable. `host-idle-retention-bench.mjs`
measures the host memory that idle sessions keep.

A claimed follow-up reads as `sending` with delivery `dispatching`. Its
completed local write changes that to `sent` with delivery
`local-write-complete` while the turn still runs. That is not a provider
receipt. A prompt that may have been contacted is never queued again.

The renderer measures its own poll: how long the host took, how long the
render took, how many cards the page shows and how many of them were
rebuilt. It reports those numbers with the next poll, and the service
records them as `panelRenderMs`, `panelListMs`, `panelCards` and
`panelRebuilt` on the `list`/`panel-render` route timing. The numbers are
durations and counts; they name no session and carry no content.

Both rows live in the route timings file and are read by the
`lifecycle-timing` diagnostic operation. A poll that reuses every summary
and rebuilds no card found nothing to do; a poll that derives many summaries
is paying for sessions that changed. When the renderer's own CPU is the
question, the DevTools profile recipe in
[troubleshooting](../../docs/troubleshooting.md#the-renderer-burns-cpu-and-nobody-can-say-why)
names the functions that owned the time.

### Activity display and measurements


The panel displays the selected agents, target, child states and available
results. It distinguishes a prepared selection from current access. Each ACP
reply can be opened as a rendered Markdown preview in the right-hand workbench,
including Mermaid diagrams. Rendering uses locally bundled libraries and a
private copy of the reply; the conversation still offers **Copy original**.

The panel refreshes on a timer: every three seconds while a session is
working, and every twelve seconds when the conversation is idle. A refresh
rebuilds only the session cards whose content changed, and the host answers
the poll from a summary it keeps per session, so a conversation with many
sessions stays cheap to refresh.

In ACP activity, the chat-turn filters **Current chat turn**, **Previous chat
turn** and **Earlier ACP turn** combine as an OR: checking more than one shows
the union of their sessions. **Current chat turn** is the host turn loaded for
this chat. **Previous chat turn** is the latest completed Codex turn; while a
turn is active it is the preceding loaded turn, and in an idle or restarted
chat it is the most recent loaded turn. **Earlier ACP turn** is the latest
loaded chat turn with recorded ACP activity, searched back from the latest
completed turn (so it can be that turn when the chat is idle), skipping turns
without recorded ACP sessions and reporting how many loaded chat turns back it
is. A session belongs to a turn when the host records it there (started, reused,
or followed up), so a follow-up counts in the turn it was sent. Each filter labels the
number of sessions the host attributes to that turn, and the explanation under
the row reports the relative age of the latest recorded ACP activity for each
checked turn. Changing a **Status** filter keeps the selected turn scopes and
recomputes the status counts inside the union. A chat-turn filter is disabled
when its turn is unavailable in the chat history; the panel never guesses an
unseen turn from session timestamps. **All retained turns** and the retained-turn
chips stay separate: selecting one replaces the chat-turn scopes and shows
exactly the requested retained turn.
**Last activity** filters the Sessions list by the session's recorded activity,
not by host polling. It offers Any time (the default), Last 6 hours, Last 12
hours, Last 24 hours and Older than 1 day. The compared time is the latest
semantic time the host stored: a journal activity or terminal event, then the
last stored prompt, reply or message time, then the session creation time.
Snapshot observation, progress-poll and detail-read metadata are excluded, so
polling cannot make an old session look new; a session with none of those
timestamps matches only Any time. A session exactly 24 hours old belongs to
Last 24 hours, and Older than 1 day is strictly older than 24 hours. The filter
intersects with Status and the chat-turn/source scopes and recomputes their
counts, while the Resume scope keeps its own independent turn selection.
Session shortcuts are collapsed by default and can be expanded when needed.
Their labels distinguish active, idle, closed, unavailable and stale states.
The control at the bottom of an expanded session collapses its display and
returns focus to its heading; it does not stop the session.

Cards label partial measurements `Tokens (live)` and `Speed (incl. reasoning) (Live)` without
replacing settled values. A running turn with no measurement yet reads
`Awaiting usage`, and an older count is labelled `Tokens (last measurement)`.
MiniMax and Qwen brokers report measured request rates once a request window
finishes, retaining history across turns. DeepSeek also reports prompt counts
during its first request, and MiniMax Code does the same for its own: both
brokers publish the running request beside their settled record. Working and
idle cards show elapsed time. Host-authority sessions read the child's artifact
from the owner's home. A Grok profile keeps one log for every session that
used it, so the Grok routes read that log by the session id and report the
tokens and the request rate of the session named. See
[in-progress measurement](operating-reference.md#in-progress-measurement).

Speed includes reasoning and shows average and median values. It is never
called billed.

When timestamps are available, a card shows request duration from the host's
prompt to the agent's reply, split into host wait and agent work. It is a
stored-timestamp duration, not a generation speed. The card also
reports the context the agent reported, with the meaning its route gives it,
beside the selected model's own advertised limit where the route names one.
The reported value is never shown as a share of the window, and a
reconstructed request size is labelled an estimate. See
[request duration](operating-reference.md#request-duration) and
[context window](operating-reference.md#context-window).

### The stored-message read

An expanded session card reads its stored conversation in two steps. The
foreground read asks the host's `read` route for the child itself, and the
verified messages paint as soon as that read answers. The timing metadata
follows in a separate background read, so a slow or busy timing page never
holds the message list behind it. The panel then walks the rest of the journal
one page at a time.

A timing page carries only the metadata that relates a prompt, its local
dispatch and its reply. It never carries a message or a tool body, and its
envelope is bounded, so a long journal is returned in several pages rather
than in one large response. The codex tool envelope keeps the small budget,
because that tool's whole envelope has to stay inside its own 12 KiB history
bound. The panel's own read route is not that envelope, so its pages may hold
more rows.

### A bounded foreground read

Every foreground read takes at most one bounded acquisition. A child-only read
asks the store for a bounded snapshot: a warm projection is served under the
store's verified shared lease when no writer is queued or holds the lock, so
the read does not occupy the writer queue in that case. A queued or held
writer refuses the shared lease and the read falls back to one bounded
exclusive acquisition, which can return `STORE_BUSY`. A cold or drifted
projection takes the same fallback. Two seconds bound the local queue and the
cross-process lock together. A timing read needs
the child's committed state and one timing page under one consistent lease, so
it takes one bounded exclusive acquisition instead. The parent binding is
checked before any history is read.

The recovery a mutable route owns - the restart reconciliation, the worktree
state write and the orphan settlement - stays off the foreground path, so a
foreground read takes no second journal lease. That recovery runs on the status
route that owns it, and a foreground read reports the committed status instead
of a reconciliation it did not perform.

A journal that another operation holds is a typed result, not a failure of the
child. The read answers `STORE_BUSY`, the bridge carries that code, and the
panel keeps its previous snapshot and marks it `stale`. A stale snapshot is
not evidence, so the resume action stays gated until a read answers with fresh
evidence. A timing page that could not be read is reported as incomplete
instead of failing the whole read, and the stored messages still paint.

### The learned timing page size

The host asks the store for the number of journal frames the envelope budget
actually covered, so a page that the budget trimmed is not read again by the
next one. Only consumed frames are counted: the frame the budget rejected
belongs to the next page, so counting it would ask the next page for a frame
it cannot use. A page that fitted entirely may hold more frames, but only when
the store returned every frame it was asked for and the journal has more to
give; a page cut by the journal's own byte bound is not evidence that a larger
page would fit.

The hint belongs to the walk that measured it. A continuation page teaches the
next page, and a foreground read never overwrites that measurement, so a
foreground refresh cannot replace a measured page size with a guess. The page
size is learned per child and per envelope budget, so a journal with denser or
thinner metadata is measured on its own.

The background timing walk reuses a complete cache for the same journal head,
stops when the card is collapsed or retired, and is bounded in pages. A walk
that is interrupted or reaches its budget publishes partial timing rather than
a complete history. The last complete snapshot is retained separately, so a
failed or partial walk cannot replace it with an incomplete result.

A collapse, a retirement and an ACP epoch change invalidate the walks a card
started, so a late reply from an invalidated walk cannot publish. The reopen
restarts the work that did not finish, and the raw history walk stops with the
card instead of paging in the background.

### History completion is scoped to the journal head

The journal sequence and the position inside a frame are the ordering
authority for the stored conversation. A wall-clock rollback or an imported
timestamp does not reorder the original messages. A merged list has one order:
a projection row without a journal position of its own is anchored to the
journal-ordered rows around it by their message IDs, so the projection keeps the
order the host supplied instead of competing with the journal order through a
second rule.

The observed head and the completed head are tracked separately, and a head is
identified by its sequence and its frame hash, so a rewritten frame at the same
sequence is a different head. A card that exhausted its history has completed
the history of one journal head, not of every later head. When the head
advances, the completion is void, the paging reopens at the new head and the
walk restarts from that head, so a walk that read an older head cannot report a
complete conversation with a gap in it. The completion is claimed only when the
known message IDs cover the freshest reported total.

The measured effect, on the maintainer machine, for a 74-turn session with a
445-frame journal: the first read fell from 52.5 ms to 39.1 ms, a warm read
from 42.3 ms to 28.1 ms, and the whole walk from 363.2 ms over 10 pages to
166.1 ms over 4 pages. The journal frames the walk read fell from 1,042 to
413. The measurement is `host-stored-messages-bench.mjs`; it is local and
provider-free.

That measurement is uncontended. It runs on a warm page cache with no other
operation waiting for the root journal lock, so it shows what the read path
costs when the lock is free. It does not establish a fix for the
multi-second or minute-long waits a contended lock produces, and it is not a
measurement of the installed app. The bounded acquisition is what answers a
contended lock: the read gives up with a typed busy result instead of waiting
without a bound, and the panel says so honestly.

## Host Bridge And Evidence

The host owns ACP transport, child identity, cancellation, results and
bounded diagnostic metadata. A dispatch acknowledgement is not a completed
result. Source tests do not establish installed or live-provider behavior.

## Token Usage Evidence

A child task records token usage next to its USD cost. Cost stays in
`usageUsd` with its own provenance contract; token counts live in a separate
`usageTokens` record so the two never become competing sources of truth.

For a native DeepSeek Flash or Pro session whose provider response contains a complete
token split but no charge, the session card can show a **model-token cost
estimate** using [DeepSeek's published prices](https://api-docs.deepseek.com/quick_start/pricing/),
checked on 2026-11-06. It uses a range when the session could include peak
requests. The estimate excludes search/fetch fees and account-specific
discounts; the provider dashboard remains authoritative. A provider-reported
charge takes precedence, and incomplete token splits stay unreported.

The record keeps two evidence tiers apart, because they are not comparable.

The **agent-reported** pair comes from the ACP `usage_update` session
notification. Its meaning is defined by the agent, and the agents disagree:
Claude Code reports the turn total, Codex ACP reports the last request total,
AGY reports a context delta that resets when a turn reports nothing, and
OpenCode reports the session token count. These are stored as
`agentReportedTokens` and `agentReportedWindowTokens` precisely so no consumer
can read them as a shared context occupancy. The panel shows the value with
the meaning its route gives it.

The **artifact** buckets come from the agent's own session artifact inside the
child task's sandbox home and are normalized across agents into `inputTokens`,
`outputTokens`, `reasoningTokens`, `cacheReadTokens` and `cacheWriteTokens`.
Providers that report an inclusive prompt count alongside a separate cached
count are normalized to the uncached remainder, so `inputTokens` means the
same thing for Claude Code, Codex, Qwen, Grok, Pi and OpenCode.

Rules that the record keeps:

- Absent stays absent. A bucket the agent never reported is not zero and is
  not rendered as zero.
- The per-agent row sums only the buckets that were reported. A bucket that no
  child of that agent reported stays absent in the group row as well, so a
  group never claims a measured zero it never received. The agent-reported
  pair carries its own presence flag for the same reason: a group where no
  child reported a count reads `Not reported`, never `0 reported`. Because
  the sum is over partial children, the row reports coverage for each
  displayed bucket, and the cache-read share is pooled only over children that
  reported both the cache read and the uncached input.
- A count that is not a finite non-negative number is not a measurement. It is
  dropped, never repaired and never summed.
- Cumulative artifact buckets never decrease when both observations report
  them. A newer artifact that omits a bucket withdraws its stale value.
- The agent-reported pair is last-observation-wins, because delta semantics
  legitimately drop between reports.
- Cost and token counts are independent. An agent can report tokens without a
  cost, and the other way round.
- The observed moment is always a parsed timestamp or absent. An artifact
  whose stamp cannot be parsed loses its observed moment instead of failing
  the write, because the store refuses a malformed record and a refused write
  would turn a finished child task into a reconciliation case. Its measured
  counts are preserved.

The panel renders the compact summary on the child card and the full bucket
list in the expanded child detail. A child task with no usage evidence reads
`not reported`, exactly like the cost field, so a missing measurement stays
distinguishable from a measured zero.

The cost breakdown shows one combined agent and session card when an agent has
one session. For multiple sessions it keeps the agent's pooled row and adds a
card per session behind it. A session card names the session and the model that ran it, and
shows that session's own cost, tokens, rate, request duration and context. Two
sessions of one agent can run different models and pay different prices, so a
pooled row alone cannot say which session a number belongs to. The session
card shows the session's own measurement even when the pooled row leaves it
out, because the card is about one session and the row is about a sum that
must not count a resumed measurement twice.
A pooled row for more than one session does not calculate or show aggregate
context, because a context value is a last observation rather than an amount
that can be summed; each session card keeps its own context. That pooled row
puts Known cost and reporting coverage together in their own column, once,
and leaves the agents-and-models column to the model names. A single-session
agent keeps the full cumulative grid with its context column.

Each cost card is a disclosure. Its summary names the agent or session and
shows its cost, and the measurements sit beneath it. Expand all and Collapse
all act on every cost card, including each session card behind a multi-session
agent. A card's open state is kept for the task across refreshes, and a card
that appears later follows the last Expand all or Collapse all. Keyboard focus
stays on the same summary or copy control when the panel refreshes.

### Which agents reach the artifact tier

The artifact tier needs the child's own sandbox home on the host. The runtime
owns that home, exposes it to the adapter, and the adapter names it in the
result. The host resolves the session artifact inside that home — the session
file for the agents that write one, the session directory for the legacy
OpenCode message store, and the `opencode.db` message table for the pinned 2.x
OpenCode — parses it and derives the request-rate summary from the same read.
Resolution realpaths the home and every chosen path, so a symlink cannot point
the read outside the child's own home.

| Agent | Artifact home | Reachable |
| --- | --- | --- |
| Pi, Pi API key | the run root bound to `/sandbox-home` | yes |
| OpenCode OAuth | the run root holding `data/opencode/opencode.db` (2.x) or the legacy JSON message store | yes |
| Qwen Code | the run root bound to `/sandbox-home` | yes |
| Grok Build | the run root holding `grok-home` | yes |
| Codex CLI | the per-launch usage root whose `.codex/sessions` subtree is bound into the sandbox | yes |
| Claude Code | the per-launch usage root whose `.claude/projects` subtree is bound into the sandbox | yes |
| AGY | the lease's own session home holding `gemini/antigravity-acp/conversations` | yes |
| plain OpenCode | the run root holding `data/opencode` | yes |
| MiniMax Code | the run root bound to `/sandbox-home` holding `data/v2/sqlite`; the live companion is in a separate host-only `mc-live-*` home | yes |
| DeepSeek | the host-only usage directory beside the run root, holding the broker's `usage/usage.jsonl` and its `usage/live.json` companion | yes |
| Cursor | a working directory that dies with the sandbox | no |

A trusted-host session has no private home: the agent runs with the owner's
own login and writes into the owner's own store. Those sessions read that
store instead, and the session id picks this child's own rows out of it.

| Agent | Owner's store | Read as |
| --- | --- | --- |
| MiniMax Code | `~/.minimax/v2/sqlite/runtime-state.sqlite` | the CLI's own per-call token rows, the duration of each provider request, and the context each call held |
| DeepSeek | `~/.dsh/sessions/<workspace>/<session id>/session.v4.jsonl.zstd` | the harness's own per-answer usage, the model's window and the window around each of its steps |
| OpenCode | `~/.local/share/opencode/opencode.db` | the message table of that session, with the tokens each answer used |

The owner's stores are far too large to copy for every sample, so they are read
where they lie: the database and its write-ahead log are bound read-only into
the SQLite sandbox and only the shared-memory index is writable, because
SQLite needs it to read a write-ahead log. The rows are selected by the
session id inside the query, so the owner's other sessions are never read. The
DeepSeek transcript is compressed, so it is handed to the system decompressor
and bounded like every other artifact.

The MiniMax CLI records the duration of each provider request and the context
each call held on the message the call produced. That duration is the same
quantity the broker measures from the host where the CLI's traffic passes
through the host's proxy, and a trusted-host route has no proxy in the path.
It therefore carries its own method name: the two measurements are the same
quantity observed by different observers, and neither replaces the other. The
context fields are also carried by the CLI's usage update. Store and wire
snapshots taken at different times may describe different calls. A newer
partial context observation is not combined with an older value.

The Codex usage root is created per child launch as its own
`codex-acp-usage-*` directory under the system temporary directory — beside
the bridge root, never inside it — and is removed with the run. Only its
`.codex/sessions` subtree is bound into the
namespace, so the credential stays a read-only bind of the owner's file and the
workspace mount is unchanged. The ACP session id is the Codex thread id and the
rollout file is named after that thread, so the child's own rollout is selected
exactly and a native subagent thread's rollout is not a candidate for it.

The Claude usage root follows the same shape, with `.claude/projects` bound in
place of `.codex/sessions`. The DeepSeek usage directory is a host-only
sibling of the run root: the run root itself is mounted writable at
`/sandbox-home`, so the broker's own record is kept where the harness cannot
reach it and the host never follows a path the harness replaced. The broker
also records what the provider billed when a request fails or the client
leaves mid-stream, so a cancelled turn is not reported as no usage at all. The
MiniMax Code broker keeps its live companion in a host-only sibling of the same
shape (`mc-live-*`), because that route's settled artifact is the CLI's own
store inside the writable home.

**The artifact tier is the child's own evidence, not an integrity-protected
meter.** Every harness except DeepSeek writes its artifact inside the child's
own home, because that is where the harness keeps its session. A child can
therefore write its own counts, and the panel shows what the child's store
says. This does not change permissions, spending or isolation: the
provider-reported `usageUsd` tier is separate, every artifact root belongs to
one child and is removed with the run, and no session is read but the one the
panel names. On a trusted-host route that session is the owner's own, and the
read selects exactly its rows: the owner's other agent history is never read.
The DeepSeek record is the one artifact the host writes
itself, outside the child's reach.

An agent whose artifact is not inside a per-child home stays on the
agent-reported tier. The reader never falls back to another session: a named
session that is not there is no artifact. A directory-style agent resolves to
the session directory that owns its messages and never to the directory that
holds every session of the run. The Grok log belongs to the run rather than to
a session, so the Grok locator names the run's own home and no session id.
AGY names no session either, so more than one trajectory in its lease home is
ambiguous and yields no artifact rather than the newest one. Every resolved
path is realpathed and required to stay physically inside the
child's home. Reads are bounded to 64 MiB, one million records, 4,096 visited
entries and candidates, and five directory levels. A truncated scan or an
artifact above a bound yields no evidence rather than a partial count. The
loaded host service allows one capture at a time, with a bounded queue and deadline;
the capture's own 2.5 s budget starts when it owns the slot and the wait for a
slot has a separate 2.5 s budget, so a queued capture is not charged for the
capture it waits behind. Parsing
and request-rate sorting run in a worker that is joined before cleanup.

### Request rate

The panel also reports the request rate of the child task: the tokens one
request generated over the window the agent measured for that request.

The numerator is every token the model generated in that window. A provider
that counts its reasoning inside its output count — Anthropic's
`output_tokens`, OpenAI's `completion_tokens` — already carries it there, so it
is not added a second time. A store that reports the two sides separately
(OpenCode, Pi, AGY, MiMo Code and Muse) has them added, because the reasoning
is tokens the model produced inside the measured window. A request whose
reasoning count was never reported keeps its output count: an absent side is
not a measured zero.

The activity and cost cards label the section `Speed (incl. reasoning)` and
show `Average` and `Median`. It is never labelled "billed": billing is a
provider-side concept that neither the ACP wire nor the session artifacts carry.

The host also calculates a **non-reasoning** rate where the route's own counts
allow it; the activity and cost cards currently hide it. The split depends on how a route's reasoning count relates
to its output count, and each relationship is read from that route's own
source rather than assumed:

| Route | Relationship | The non-reasoning count |
| --- | --- | --- |
| Claude Code, Codex ACP, Grok | inclusive | `output − reasoning` |
| AGY, Pi, OpenCode, MiMo Code, Muse | separate | the output count |
| DeepSeek, Qwen Code, MiniMax Code, Vibe | unknown, or no reasoning subset | absent |

A route that folds its reasoning into the output count needs its reasoning
subset to subtract it. An inclusive route that never reports that subset has
no non-reasoning count either, because the subtraction would be a guess. The
result counts generated output, not visible text: output tokens can carry
tool calls and formatting as well. The split is pooled over the requests that
carry it and never over the ones that do not.

The mean and the median are both reported, with the number of timed requests.
The mean describes the average request, the median describes the typical one
and resists the tail of slow requests, and the count travels with them because
a rate over one request is not a distribution.

The window is the agent's own recorded bound for the request where one exists.
OpenCode stores the exact start and end of the request it answered, and Grok
records `model_elapsed_ms` for the inference. The other agents record one
timestamp per event, so their window is the gap from the previous recorded
event to the response that produced the generated tokens. Codex records one
entry per model response, so its window is the gap from the previous response.

This is a **request rate, not a decode rate**. The window includes time to
first token, provider queueing and any tool time between the recorded events,
so it always understates the generation speed of the model itself. A request
that generated no tokens has no generation rate and is left out; it is never
counted as a zero rate. The expanded detail labels the rows `Generation speed
mean` and `Generation speed median`, because the numerator is the generated
total and not the visible output alone.

The per-agent row reports the pooled mean and the total number of timed
requests. The pooled median is not derivable from per-child medians, so the
group row does not show one.

### Request duration

The panel also reports how long a request took, from the prompt the host sent to
the reply the agent returned. That is the wait the owner actually experiences,
and it is measured for every ACP agent because it comes from the host's own
records rather than from an agent's artifact.

A request is one prompt and the reply that answers it. A reply is paired with
the prompt whose **own** activity record says its reply was observed, because
that identity is exact. The oldest unanswered prompt is only the fallback for
a record whose activity evidence is missing.

Not every prompt is a request of its own. A prompt that was steered into a
live turn and a prompt whose write was denied never left the host, so neither
is measured and neither may absorb a reply. A prompt that settled with a
failure and never produced an observed reply must not absorb a later reply
either: that is the recovery case, where a turn fails without a reply, the
session is reopened, and a queued follow-up is delivered and answered.
Pairing the oldest prompt there would measure the failed turn and hide the
follow-up that actually ran.

A prompt with no reply yet is a request in flight: it is not counted, and
the panel reports the running turn through the activity line instead.

The total is split where the host's own evidence splits it. The request leaves
the host at the local write that hands it to the adapter, so the time before
that is the host's own wait and the time after it is the agent's work. A
request whose dispatch marker was never recorded keeps its total and reports
no split, rather than a split that was guessed. A split that would run
backwards is dropped and the total is kept, so the panel never reports a
negative wait.

This is a **stored-timestamp duration, not model-generation time**. It includes
the provider's queueing and the agent's tool work, so it answers a different
question from the request rate above: the rate asks how fast the agent
produced tokens inside its own measured window, and the duration asks how long
the request took end to end.

The duration is derived, never stored. `requestTiming` recomputes it from the
durable messages and activity of the child task, so there is no second record
of the same fact and the store format does not change. The card reports the
request time as one measurement per line: the wait a running turn has run so
far while the turn is still working, then the last completed request as
`total`, `host wait` and `agent time`, and finally the two moments that bound
that request, `Started` and `Ended`. The per-agent row reports the pooled
mean, the pooled mean host wait and the number of
requests. The pooled mean is exact: every child's own mean is weighted by its
own request count, so the group mean is the mean over the requests the agent
ran and not the mean of per-child means. The host wait is pooled only over the
requests that carry the split, and the group's median is not derivable from
per-child medians, so the row does not show one.

The duration carries its own accent, orange, because it measures time rather
than tokens. The total wears the accent and the split stays neutral: the
split qualifies the total rather than measuring something of its own.

### Context window

The panel reports the context information of a child task: the value the agent
reported, the meaning its route gives that value, and the limit the selected
model advertises.

**The reported value is not a context occupancy.** Two numbers arrive in the
ACP session's `usage_update` notification — the tokens the agent is holding and
the size of the window it holds them in — but the first number means something
different on every route. Claude Code reports the turn total, Codex ACP the
last request total, AGY a context delta that resets on compaction, and
OpenCode the session token count. Dividing one of those by the window and
reporting the result as a filled context reports a number the agent never
measured: Pi's cumulative session count against its window is not a share of
the context, and it renders as more than a thousand percent.

So the panel reports the value with the meaning its route gives it and derives
no percentage from it. No route currently shows a context share. A route that is not
listed defines its own meaning, and the panel says `agent-defined` rather than
borrowing another route's.

The host verified the pair against the agents' own session artifacts for the
routes it could check. Claude Code's reported value equals the prompt plus the
reply of its last assistant message, and Codex ACP's equals the rollout's last
request total beside the model's own context window. Other agents report the
same two fields under the protocol, but the host has not checked each one
against its own artifact, so the panel presents the pair as the agent's own
report.

**The model's own limit.** The window the agent names is the limit of the
model it is running. Where a route's own catalog names a limit **per model**,
the panel publishes it as `model limit` beside the reported value. A single
hardcoded route constant is never used as a per-model limit, because one limit
cannot describe every model. A catalog that offers several windows publishes
the largest of them: the smaller window is the one a session happens to run
with, not the limit of the model.

| Route | The model's advertised limit | State |
| --- | --- | --- |
| Grok Build | the largest window the agent's own catalog offers for that model, per model | published |
| Muse | `context_limit` in the owner's model-catalog rows, not in the ACP model options | published: joined from the owner's model catalog |
| MiMo Code | `contextLimit` in the CLI's model catalog, not in the ACP model options | held: needs a source join |
| Qwen Code | one route constant, `QWEN_CONTEXT_TOKENS` | held: not a per-model limit |
| DeepSeek | `context_window` in the official `GET /models` response | held: the harness exposes no model-list call |
| MiniMax Code | a 1M plan context | held: not a per-model limit |

**The reconstructed size is an estimate.** The host can reconstruct the size of
the last request the agent measured — its prompt plus its output — from the
artifact tier. It is labelled `estimate` wherever it is shown, because a
request's prompt and output are not the agent's current context after a
compaction or a run of tool calls. It is a different evidence tier from the
agent-reported pair and never replaces it. It can appear without an
agent-reported pair; incomplete prompt buckets do not form an estimate, and a
later measured request with incomplete prompt data retires an older estimate.
Antigravity's trajectory uses implicit-presence proto3 counters: when a step
has a prompt bucket, a missing zero-valued input or cache counter can be
included as zero in that request's estimate. The public token breakdown still
leaves omitted buckets absent, and a step without prompt evidence supplies no
estimate.

The card shows the reported value with its meaning, the window or the model's
limit beside it, and the estimate when the host has one. A single-session
agent's row shows its **most recent** context evidence, including a labelled
last-request estimate, because these are last-observation quantities. The row
says how many of the agent's sessions have context data. A row covering more
than one session does not present aggregate context; each session card carries
its own evidence. There is no tightest context any more: a share of the window
would be a number the agent never measured.

Absent stays absent. A route that sends no usage update — the DeepSeek and
MiniMax Code brokers, Muse, Grok Build, Qwen Code and MiMo Code report no
context pair — has no reported value, and the panel says `Not reported` instead
of guessing a window the agent never named. A window of zero tokens is not a
window and is dropped; a reported value of zero stays, because AGY's context
delta resets to zero.

The context window carries its own accent, indigo, because it measures a
window rather than a token bucket. The reported value, the window and the
estimate wear it; the meaning stays neutral, because it qualifies the value
rather than measuring something of its own.

### In-progress measurement

The tokens and the rate are published while the turn is still running. The
host reads the child's own session artifact every four seconds during the
turn and writes what it finds to the `usageLive` record beside the settled
`usageTokens` and `usageSpeed`. A line-based artifact is read incrementally in
a separate thread: each sample parses only the lines added since the last one.
Before it continues a changed file it compares a digest of everything it
already parsed, so a replaced, truncated or rewritten file starts again.
Sessions take turns on one reader, and an artifact that is slow to read is sampled less often, at least every 30
seconds. The settled measurement always reads the whole artifact.

The in-progress measurement is a partial view of the same tier, so it carries
the same units and the same method label as the numbers that replace it. It
never replaces a settled measurement: the panel shows it only while it is
newer than the settled observation, and once the turn settles the settled
measurement takes its place. The card labels it `Tokens (live)` and
`Speed (incl. reasoning) (Live)`, and the expanded detail adds `Measurement: in progress; this
total is partial`. The per-agent row says `Tokens (live)` when one of its
children is still running.

The sampler reads on its own bounded capture lane so it never delays the
turn or costs the child its end-of-turn measurement, it retires with the
turn, and a settled child task refuses a live sample. An agent that names no
per-child artifact home and no independent live measurement keeps the settled
measurement only.

A card whose turn is running but whose route has produced no measurement yet
says `Awaiting usage` in its token row and keeps the existing active-time
indicator, so the panel never presents an older number as if it described the
running turn. A settled count that predates the running turn is labelled
`Tokens (last measurement)`, because it describes the previous request.

That awaiting state is the answer for Codex ACP, and no proxy or second
sampler was added for it. The existing sampler already reads the child's own
rollout roughly every four seconds, and a rollout that holds no token record
yet cannot yield a count, so another sampler would not close the gap. A
host-owned proxy would close it by putting the host in the provider's request
path for every turn, which is a provider-contract change this measurement does
not need.

A route that measures the provider request itself — the MiniMax Code and Qwen
brokers — reports the rate it has observed while the turn is still running.
The child's own store records the token counts of every request but no request
duration, so the artifact tier can never carry that rate; the host asks the
route for the rate it has measured and validates it exactly like the settled
one. A route that has measured no completed request yet reports nothing rather
than a zero rate, so the first provider request of a session has no rate to
show. Later turns retain the same broker's earlier request measurements.
An adapter offers that measurement through the optional `liveUsage` seam; an
adapter without it keeps the artifact-only measurement.

A route whose own artifact only appears when a request ends has nothing to show
while that request runs. The DeepSeek broker is such a route: its record is
written when the provider request ends, so the first request of a session could
leave the panel blank for the whole run. The MiniMax Code broker is such a
route too, because the CLI writes its own accounting when its turn ends. Both
brokers therefore publish a **live companion** holding the request that is
still running. Only the prompt side of that request is published, because the
provider reports the completion count when the request ends and a count read
before then is a placeholder rather than a measurement. The companion is a
separate file from the settled record, so a running request can never change
what a settled capture reads, and the request leaves the companion before the
response ends, so one request is never counted on both sides.

The companion has one owner: `host-live-usage-companion.mjs`. Every broker that
proxies a provider request writes it through that module, so the file format,
the atomic replacement and the containment rules are defined once. The
companion is written into a host-owned directory the harness cannot reach, and
it leaves that directory as soon as no request is running.

Where that directory lives depends on the route. The DeepSeek route has no
artifact of its own, so its companion sits beside the broker's settled record in
the same host-only usage directory. The MiniMax Code route's settled artifact
is the CLI's own store inside the child's writable home, so its companion lives
in a separate host-only home (`mc-live-*` beside the run root) that the locator
names as `liveRoot`. The harness can write into its own home, so a measurement
it could have written is never read from there. A route that names no live home
has no in-progress measurement and keeps the settled one.

The panel also reports how long a working turn has been running, the same way
it reports how long an idle session has been idle. The prompt starts the turn,
so the age of the prompt is the age of the work; a turn with no indexed prompt
has no age to report.

A host-authority session has no per-child artifact home: the agent writes into
the owner's own home, where every session lives. The measurement is read from
there, and the session id names this child's own artifact inside it, so one
child's measurement never shows another's. An artifact that is not named by
the session id is located by its private home alone, because that home holds
exactly one artifact. An agent that writes nothing the host can read has no
measurement at all, live or settled.

A route that runs as the ordinary desktop user therefore publishes the
owner's home as its measurement root and its own session id beside it. Pi
does this on both its subscription and API-key routes, and Codex ACP and
Qwen Code do it on theirs. Pi's session store is
`~/.pi/agent/sessions`, the Codex rollout is `~/.codex/sessions` and the
Qwen chat is `~/.qwen/projects`; every one of those files names the session
id in its own name, so the host resolves this child's own file and refuses
to read another session's.

The rate a host route can report still depends on what the agent records.
The Codex rollout records the boundary of each request, so the host-authority
Codex route reports a rate from the same artifact that carries its tokens.
The Qwen chat records token counts but no request duration, and the host
route has no broker to measure one, so that route reports its tokens and no
rate. It never shows a rate it did not measure.

The measurement home belongs to the session, not to the turn, so a follow-up
turn on the same session measures that session again. A private home is
released with its session; the owner's own home is never the child's to
release.

### Cache read share

The panel reports the cache-read share of the prompt as a percentage next to
the cache-read bucket:

    cacheReadTokens / (cacheReadTokens + inputTokens)

`inputTokens` is the uncached remainder, so the denominator is the whole
prompt. The Pi session breakdown the owner supplied is the reference shape:
13,872,640 cached over 13,872,640 cached plus 434,774 uncached input is
97.0%.

The share needs both sides of the ratio. It stays absent when the agent never
reported the uncached input or the cache read, and when the denominator is
zero. An absent share is never rendered as `0%`.

The cache-read and cache-write buckets stay separate metrics. The share
describes the cache read only, so a card that reports a cache write shows
`cache 14M (97.0%) · cache write 20k` rather than folding the write into the
cached amount.

### Metric colours

Each measured metric keeps one accent, so the numbers stay separable at a
glance. The accents use the panel's existing
`color-mix(in srgb,<accent> 65%,CanvasText)` idiom and therefore stay legible
in both themes.

| Metric | Accent |
| --- | --- |
| Input (uncached) | `#60a5fa` blue |
| Output | `#4ade80` green |
| Reasoning | `#c084fc` purple |
| Cache read | `#22d3ee` cyan |
| Cache write | `#2dd4bf` teal |
| Cache read share | `#fbbf24` amber |
| Request rate | `#f472b6` pink |
| Request duration | `#fb923c` orange |
| Context window | `#818cf8` indigo |

The agent-reported pair is a different evidence tier rather than a measured
breakdown, so it keeps the panel's neutral tone and carries no metric accent.

Coverage follows what each agent actually reports. Claude Code, OpenCode,
Cursor and Pi have reported both cost and a token pair over ACP. AGY and Codex
ACP report a token pair; the host also accepts an AGY USD cost if one is
reported. A previously inspected AGY build did not provide one. Codex also
reaches the artifact tier, so it reports a measured breakdown and a request
rate beside its agent-reported pair. DeepSeek reaches the artifact tier as
well, and the host's own broker records what the provider reported for it, so
it carries a token breakdown of its own. Muse can report token counts through
session usage updates; the adapter publishes those counts during a running turn
and again at settlement. Missing cache splits remain unknown.

Artifact readers only ever read the child task's own sandbox home, never the
owner's personal agent history. A child task's transcript is that child's
data, in that child's scratch directory, and it is removed with the run. The
one exception is the DeepSeek broker's own record, which lives in a host-only
directory beside the child's home because the child's home is writable by the
child; it still holds nothing but this child's own provider record.

True token speed is deliberately absent. ACP carries no timing, and the agent
artifacts record message boundaries rather than first-token boundaries, so a
time-to-first-token figure would be a fabrication. A request rate is reported
only where the source measures the request itself: the AGY step carries the
server's own window, Muse reports its request duration, and the DeepSeek broker
times the provider request from before it is sent. The MiniMax Code store
records only when a turn finished,
so the gap between turns carries the owner's idle time and no request rate is
reported from it. `host-usage-tokens.mjs`
owns the record, the parsers and the merge; the renderer keeps its own
formatting so the panel stays self-contained. The cache-read share and the
metric accents are repeated inside the two renderer factories because those
factories are serialized into the preview page and cannot import a module;
`host-usage-tokens.mjs` holds the canonical definition.

## Project Context And Confinement

A confined project-bound read-only session mounts the selected project
read-only; writable sandbox scratch or session storage is separate. An
isolated writer uses the selected worktree. Current checkout access is
available only for adapters that support that target and when the owner
selects it. The host verifies target identity and applies the chosen
operating-system boundary; the agent's promise alone is not the boundary.

Trusted full-host access is an explicit selection. Supported host routes run
outside Bubblewrap as the desktop user, with that user's host access; they do
not automatically grant root. A read-only target is not a filesystem boundary
for such a process, and an isolated worktree is its starting workspace, not a
limit on the other host files it can access. See [access modes and sandbox
files](../../docs/acp-access-and-sandbox.md).

Grok Build's trusted-host route uses the installed Grok CLI and the owner's
login with an app-managed profile. Grok can update its own marketplace
bookkeeping there; the host still checks the selected provider endpoint.
**Refresh trusted-host routes** retries registration if Grok was unavailable
when the app started.

Mistral Vibe's trusted-host route uses the installed CLI and the owner's Vibe
credential. It checks the ordinary discovered model selection and the trusted
runtime again when opening and continuing a session. Project `.agents/skills`
and `.vibe/skills` are supported. Other entries under a project or ancestor
`.vibe` directory hold the trusted route because the CLI could load their
configuration or code with access to the owner's credential. For a keyring
credential, the scoped launch retains the selected desktop session bus when it
matches the user runtime bus. Other session-bus layouts are not verified.

The panel can assign an existing folder or Git worktree to a selected tuple.
Read-only, supported writable, and trusted full-host routes use the chosen folder
in place. See [assigned folders](../../docs/acp-assigned-folder-workspace.md).

For an idle isolated writer, a native ACP follow-up can set
`refresh_workspace: true` with a fresh `intent_id`. Before the message is sent,
the host fast-forwards the existing workspace to the current committed project
revision and keeps the same provider session and workspace path. The revision
must descend from the old one; tracked edits must already match the project
revision. An untracked file is moved aside only when its contents and mode match
the incoming version; unrelated untracked files remain in place. A Git backup
is retained, and conflicts or uncertain
interruptions hold the follow-up instead of overwriting work. This is a native
tool option; the owner-panel follow-up control does not offer it.

## Project Shell And Search

Project tools use a host-owned service where the adapter supports them. The
package carries their pinned dependencies and static client; first use extracts
and verifies them in a private user cache without manual staging.
The selected target and its access mode determine what the tools can reach.
Configured MCP servers depend on the harness and mode.

For sandboxed model choices, tool networking defaults to enabled. The managed
web tool can retrieve public HTTPS pages in a project session. Disabling tool
networking preserves the model connection, blocks project-shell network
syscalls, and removes managed web search, external MCP servers, and host
diagnostics. For DeepSeek, native filesystem tools are disabled so they cannot
rewrite the harness policy; the isolated project shell remains available for
reading and, when selected, writing the workspace. Qwen retains its native
filesystem tools, with native shell and web tools excluded; the isolated project
shell provides commands. Both routes use a fresh, read-only policy on each
launch while retaining the session's conversation data. Trusted full-host sessions do
not offer this sandbox option; they run outside the sandbox, so the panel says
why tool networking is unavailable there. The choice is recorded per model and
effort. A DeepSeek choice whose verified sandbox is waiting for a model-list
refresh can record the policy; Send still waits for the refresh, and the policy
applies when the sandboxed session starts.

## Diagnostics And Tools

Host diagnostics are available only through the host's granted diagnostics
path. Every ACP-enabled Send requests all five categories, including in chats
with previously saved narrower selections. The category selector is hidden.
Each later committed ACP Send supersedes the prior turn's diagnostic authority
and cancels its diagnostic leases. The result is bounded and should be reviewed before
sharing. Availability depends on the running build and adapter wiring.

Resource, process and network collectors report host-wide facts even when a
child runs in a sandbox. Session timing is scoped to the selected child;
access events are scoped to the task. These are not complete per-sandbox or
per-process network diagnostics, and timing alone cannot prove that a provider
accepted a prompt or explain a stalled response.

The `codex-project-tools` `host_diagnostics` MCP tool is intended for the
owner-selected read-only categories when a task needs host evidence. Agents
should use the granted operations requested by the task and summarize relevant
results without exposing credentials, session identifiers, or unrelated private
data. Denied or unavailable categories remain explicit results. Process
inventory contains bounded process metadata, not command lines or environment
variables. Diagnostics do not grant arbitrary host commands or host writes.

ACP session lists and observations include a content-free lifecycle phase,
elapsed time and the scope of the evidence when the host can establish them.
A local prompt write is not provider acceptance; streamed session activity can
be unverified for the current prompt. A restarted host can report an unknown
phase when its in-memory startup milestones are no longer available.

For multiple sessions, `acp_observe_child_task` accepts up to eight `child_ids`
and returns when any prompt finishes, fails or changes. Read a ready child's
complete result, then wait again on the remaining IDs. The wait subscribes to
host events; it does not poll session transcripts or return full replies.

`acp_get_session_startup_status` is a separate, journal-free view of this
turn's in-flight sends. It can show grant checking, host admission and startup
before a child is visible in the session list. It reports elapsed time and,
once assigned, the child ID. An empty result is not proof that no child exists;
use the normal list or observation for established sessions. The shared ACP
read-only review checkout capture reports snapshot, physical identity check,
and record persistence separately; a failed identity check remains unverified.
The shared ACP
core reports initialization, authentication, session opening and model
configuration when an adapter uses it. DeepSeek additionally reports runtime
verification and transport launch; adapters that do not use the shared core
may report the broader session-creation stage. While adapter startup is in
progress, the status can also show CPU and event-loop activity for the host
process during the current phase. These are shared process measurements, so
overlapping launches and unrelated host work can contribute to them.

For an owner-granted `lifecycle-timing` diagnostic, `detail: summary` returns
the latest stage and elapsed time without the stage list. The existing default
still returns the bounded stage list and, when available, correlated
`routeStages` for that exact child. `routeTimingStatus` distinguishes missing
or unavailable route records from an available trace. Aggregate route timings are written to
`route-timings.jsonl` in the child-task state root without prompt content or
provider session identifiers. Send-attempt rows include a random attempt ID,
agent family and, once a child is bound, a hash of its host child ID.
These join the grant, routing and host-admission durations to that child's
startup milestones and per-phase host CPU and event-loop measurements. The
after-child and settled receipt timings can include
time spent waiting for the agent; they are not startup-only measurements.
Timing files start a fresh bounded trace when full and retain a
`timing-history-truncated` marker; lifecycle diagnostics report truncation.

For an ACP tool send, `resume_child_id` requests the bound session of a failed
or cancelled child. It is mutually exclusive with `child_id` and
`reopen_child_id`; a linked replacement is a new session. An empty `message`
reopens it without a prompt, and the host reuses the saved session's agent,
model, effort, target, workspace, access, write scope and settings where the
current grant permits them. A retained writer's recorded scope is verified and
reused instead of restated by the caller; a supplied scope that differs from the
saved one is refused. The host checks the stored selection, target and, for
trusted-host read-only sessions, the original workspace identity before
launching. Confined routes that store sessions in a per-child home also require
that original home to exist. A missing home or missing or changed identity, or
a current grant that no longer permits the saved selection, is refused.

For a failed predecessor, the activity panel offers a one-click **Start linked
replacement**. The authenticated orchestrator can request the same admission
with `reopen_child_id` plus `recovery_first:true`; its `message` is ignored.
The renderer sends only the exact child ID and an idempotency key. The host
first re-reads the original and its last delivery receipt, refuses replacement
during an active attempt, automatic recovery in progress, a blocking recovery
hold, provider cooldown, a paused exact route or ambiguous delivery, and reports
a resumable original as **Resume session** instead of enabling replacement. A
transient provider failure remains retryable while the original is resumable and
its automatic retry budget is not exhausted; a non-resumable adapter or an
exhausted budget can proceed only after the remaining gates pass. The host
attempts only safe host-local route/scope repair before reporting availability;
an unrepairable reconciliation stays refused with its exact reason. A council
child needs a current grant for its exact agent, model, effort, target and
project. The host then checks the saved selection against the current catalog,
proves terminal cleanup and checkout ownership, and starts a new linked child
only after the original is truly unrecoverable. Only one successor may exist per
predecessor, including explicit `reopen_child_id` sends. The newest submitted
prompt is replayed only when the host journal positively proves it was never
dispatched. An observed, uncertain, fenced or otherwise unsafe prompt is blocked
with a specific reason; the existing composer remains the explicit route for a
new replacement prompt.
The predecessor keeps its conversation and worktree evidence. A replacement
card links back to its predecessor, and the original card links forward to its
successor; both actions reveal the exact session in the same chat regardless of
the current page or status filter.

New Muse sessions retain their native conversation in a private per-child
home. A prompt-free resume reopens that exact session without replaying a
message; the host checks cleanup and the stored selection first. Muse sessions
created before durable homes were added cannot be restored from the old ACP
identifier alone and need a linked replacement.

Grok, Antigravity and OpenCode keep non-secret cleanup records for projected
logins in durable session homes. If the host crashes after a launch may have started,
the copies and records remain held until process cleanup is proven or a host
reboot makes the old process impossible. Recovery runs on a later launch of
that agent. This is a cleanup limitation, not proof that the previous session
has stopped.

DeepSeek, Qwen Code, MiMo Code, Muse and MiniMax Code have no fixed provider-request
count per prompt by default. An explicitly configured request limit still
applies, and requests remain bound to the current prompt and its credential,
concurrency and output limits.

Production ACP turns have no fixed host prompt or idle deadline. Their
diagnostic event summaries are compacted when necessary; output persistence
failures still leave a turn incomplete. Provider limits, output bounds,
cancellation and transport failures still apply, and uncertain prompts are not
automatically replayed.
When the optional background supervisor is enabled, it keeps disconnected
sessions until explicitly stopped unless a retention limit was configured.
The per-turn update and output budgets remain finite: 65,536 distinct updates
or 16 MiB of update/output data can still stop a turn. Diagnostic compaction
does not raise those separate limits or establish unlimited output capacity.
Adjacent Codex text chunks are combined even when their observation timestamps
differ; their complete text and latest timestamp are retained.
While a core job remains retained, its individual redacted permission-decision
records remain available in memory even when diagnostic events are compacted;
the record is not a durable ledger of the original permission requests.

The source registers the assignment read/report lane for `trusted-full-host`
sessions through `startAdapterTrustedAssignment` and for confined Qwen sessions
through the verifier-gated relay (`/opt/qwen-socat`). The trusted route uses a
host socket and a 256-bit token. Reports belong to one child and cannot
complete a parent task: `reported_done` asks the parent to verify the result.
The trusted session keeps its token across prompts; a peer holding it can
report for that same session during a later active prompt.
Offline tests exercise the adapters, restricted Qwen server, and peer verifier.
They do not establish that an installed provider accepted the tools.
Confined Qwen stores assignment reports in a private, host-only state directory,
independent of `TMPDIR`; resume reuses the original assignment scope. If its
retained state is missing, assignment tools stay unavailable instead of
starting an empty report history. Assignment storage requires `flock` from
util-linux and a supported local filesystem; native packages declare the
dependency, while AppImage users must have it on the host.
By default this state is under `$XDG_STATE_HOME/codex-desktop/qwen-assignments`
or `$HOME/.local/state/codex-desktop/qwen-assignments`; it is separate from the
ACP child-task root and has no automatic retention cleanup. Preserve it while
the session or its reports are needed. Older sessions without retained state
cannot restore assignment tools.
For confined Qwen, the host runs the peer verifier asynchronously before
report publication and readback, then checks the pinned socket and job again
at admission. A verifier timeout or a retired peer refuses the operation.

Per-harness assignment route:

| Harness | Route | Boundary |
|---|---|---|
| qwen-code, confined | Source route, verifier-gated | `/opt/qwen-socat` relay, `/sandbox-assignment/agy-connect.sock` and pidfd lineage. Offline tests exercise the route; the store is outside the writable sandbox mount. |
| qwen-code, trusted-full-host | Source route, token-gated | The child runs as the desktop user; the host socket, token and scope do not provide kernel isolation. |
| agy, claude-code, codex-acp, cursor, deepseek, grok-build, mcode, mimo, muse, opencode, pi, vibe — trusted-full-host | Source route, token-gated | Adapters use `interceptAdapterTrustedAssignment`; offline tests exercise child-scoped reads and reports. |
| Other confined sessions through `startAdapterTrustedAssignment` | Not offered | That route requires trusted-full-host access; confined Qwen uses its separate verifier-gated route. |

## Writable Sessions

Write access is a target and runtime capability, not a signed model/effort
qualification. The host checks the current grant and selected target before
starting the writer. Worktree reuse and cross-agent handoff depend on the
running host's advertised capabilities and a completed prior writer lifecycle.

## Sandbox versus Isolated Checkout

An isolated checkout (cloned worktree or writable copy) is not itself an OS
sandbox; it is a directory boundary and Git-identity proof (stable, complete,
in-scope inventory) only. A sandboxed writer proves isolation through the
actual confinement (cgroup, pid-namespace, or equivalent) and its scope record;
an isolated checkout without that confinement proves only its directory and
inventory, not that a child could not have touched the host. Evaluate
output through the actual confinement and the stable scoped inventory for the
requested scope, not through unrelated host-wide proof where confinement already
establishes the boundary. For `trusted-full-host` the writer is explicitly not
sandboxed. Handoff checks the session's recorded systemd scope, output and
retained checkout; this does not prove that processes delegated outside that
scope have stopped. Apply any needed broader host scrutiny separately.

## Lifecycle And Recovery

The host records task state, output, failures and cancellation. It bounds
requests and reports cleanup. A transport error or cancellation does not prove
that a prompt completed, and the host does not automatically replay an
uncertain prompt. Existing task history is retained across the runtime revision
field change; an old history entry does not grant a new session access.

The runtime revision is a verified compatibility observation, not a permanent
session pin. An otherwise eligible owner resume may adopt the current runtime
revision when the current runtime is verified and the saved model, effort and
catalog are still offered; the resumed binding records the previous revision.
The Codex ACP tool/orchestrator resume route uses the same adoption, but the
current turn grant must still match the saved session in every granted field
except that runtime revision. A model, effort or catalog change still refuses
the resume instead of switching the saved selection.

For a trusted-host Codex session, an authority refusal before project and owner
tool leases are activated leaves the prompt unwritten and retains the idle
session for a later, currently authorized follow-up. It is not retried
automatically. A failure after broker activation or an uncertain transport write
still goes through cleanup and reconciliation.

Where a systemd user manager is available, new trusted-host launches use a
recorded per-session process scope. The host can stop and verify that scope,
including descendants that detached from the original process group, before
reopening the same provider session. This does not prove that work delegated
to an unrelated host service has stopped or reconcile unrelated output or
writer holds. Older sessions without a recorded scope, and systems without a
usable user manager, retain the existing unconfirmed-cleanup hold.

When a clean Desktop shutdown confirms that a completed read-only session's
transport stopped, the session remains available for resume. After an abrupt
shutdown, a completed reply alone does not prove the old process stopped; a
session without matching cleanup evidence remains held for review. An exact
recorded trusted-host scope can also establish process cleanup after a host
restart without replaying an interrupted message. An interrupted, prompt-free
resume that is durably proven not to have launched a transport can return to
its previous failed or cancelled state. A second live host cannot adopt or
cancel the first host's session.

## Validation

Run focused provider-free tests for the changed lifecycle and access mode.
Build/package and installed behavior are separate checks. Provider calls are
not implicit in test commands.

## Source Map

- [host-runtime.mjs](host-runtime.mjs): adapter registration and runtime setup.
- [host-child-task-service.mjs](host-child-task-service.mjs): grants, targets,
  child lifecycle and dispatch.
- `host-<agent>-adapter.mjs` and `host-<agent>-runtime.mjs`: harness-specific
  lifecycle and operating-system boundaries.
- [child-task-store-v2.mjs](child-task-store-v2.mjs): durable child history.
- [child-task-store.mjs](child-task-store.mjs): the durable child record and the
  derived request duration that both store formats publish.
- [host-live-usage-companion.mjs](host-live-usage-companion.mjs): the live companion every
  broker that proxies a provider request publishes for the request that is still running.
- [stage.sh](stage.sh) and [acp-core-files.txt](acp-core-files.txt): staged ACP
  sources and the helper output.
- [host-route-timing.mjs](host-route-timing.mjs): the bounded route timing rows
  that carry what a list poll cost the host and the renderer.
- [host-renderer-bridge.js](host-renderer-bridge.js): the renderer to host
  bridge, including the panel's poll report.
- [renderer/](renderer/): the code the app runs.
  - [renderer/task-inline.js](renderer/task-inline.js): the persistent ACP
    activity row, its session cards and the activity overview.
  - [renderer/task-ui.js](renderer/task-ui.js): the ACP task panel of the
    local conversation page.
  - [renderer/turn-picker.js](renderer/turn-picker.js): the council picker in
    the composer, including the Next Send preview.
  - [renderer/workbench-runtime.js](renderer/workbench-runtime.js): the
    Workbench request helper and the tab component that renders an ACP
    surface again in a right-hand Workbench tab.
- [patches/](patches/): the build-time slices that publish that code.
  - [patches/task-panel.js](patches/task-panel.js): publishes the ACP task
    panel into the conversation page bundle.
  - [patches/inline-activity.js](patches/inline-activity.js): publishes the
    persistent activity row into the conversation thread bundle.
  - [patches/home-task-ui.js](patches/home-task-ui.js): publishes the ACP
    entry point on the Codex Home composer.
  - [patches/composer.js](patches/composer.js): publishes the council picker
    into the shared composer bundle.
  - [patches/thread-menu.js](patches/thread-menu.js): keeps the recorded
    thread menu stable.
  - [patches/workbench.js](patches/workbench.js): binds the ACP surfaces to
    the right-hand Workbench tab.
  - [patches/markers.js](patches/markers.js): the markers and helpers the
    slices share.
- [patch.js](patch.js): the composition root: the descriptor list and the
  public API the feature's tests import.
- `scripts/diagnostics/renderer-cpu-profile.mjs`: the renderer JavaScript CPU
  profile, used with the opt-in DevTools port described in
  [troubleshooting](../../docs/troubleshooting.md#the-renderer-burns-cpu-and-nobody-can-say-why).
- [host-stored-messages-bench.mjs](host-stored-messages-bench.mjs): the local,
  provider-free measurement of the stored-message read path.

## Journal Reader And Rollback Compatibility

Task history is durable data. A source reader or a successful build alone does
not establish that a different installed version can resume a session. Resume
adopts a changed runtime revision only after the current runtime is verified and
the saved model, effort and catalog are still offered; it never substitutes a
model or effort.

## Versioned Dispatch Source Contracts

The host records dispatch intent, target and result metadata separately. A
recorded intent does not itself mean a provider prompt was sent or completed.

## Unassigned Writer Call Preflight

An unassigned writer still needs the owner's current grant, a selected
writable target and an adapter that supports it. Council role labels are not
needed for an unassigned contribution. When an unassigned writable call omits
its scope, the host binds the whole selected target (`.`) and derives its
intent from the native call; a caller can instead provide a narrower scope.

Projectless trusted-host sessions retain a private per-task working directory
so cancelled sessions can resume with the same workspace identity. It can
contain user work and is not automatically removed while those sessions may
be resumed.

## Council draft details

A saved council draft is a preference, not current-turn access. The host checks
the active selection when Send prepares the grant.

## Shared Browser Project Tool

The shared browser is an optional project tool. An owner grant names the exact
agent tuples that may use it, and the grant is rechecked on every call: a
revoked grant removes the tool at its next operation. Without the grant the
tool is absent and cannot be called. The browser runs outside the agent's
sandbox, in its own confined namespace with Chromium's renderer sandbox
active, a disposable per-session profile and no exposed debugging endpoint.
It has no external network access. It can inspect inline HTML, authorized
workspace fixtures, host-derived synthetic local sites, or a development
server running inside its confined network namespace. It does not accept
arbitrary host paths outside the session's authorized workspace inputs.

The host probes namespace support before launch. It uses direct `unshare`
when available. If direct user namespaces are blocked, it considers
bubblewrap's user namespace, but it admits that route only after a
pre-admission probe starts Chromium inside the exact production plan and
proves an active renderer sandbox. The probe covers the same mount table and
seals as the direct route: a read-only root, `noexec,nosuid,nodev` scratch
and session mounts, a synthetic `sandbox` passwd/group entry, a private
read-only device tree without `/dev/pts`, loopback-only networking and a
nested uid 1000 layer for Chromium's own sandbox. If any item fails, the
route is refused before a browser process starts, with
`BROWSER_SANDBOX_UNPROVEN` naming the failed item and a remedy. If no
namespace route is available,
`BROWSER_NAMESPACE_UNAVAILABLE` asks the operator to enable user namespaces
or configure an AppArmor profile that permits bubblewrap. Neither route ever
falls back to unsandboxed Chromium, and `--no-sandbox` and
`--disable-setuid-sandbox` remain forbidden.

Both routes hide the setuid `chrome-sandbox` helper from the bound browser
tree. A setuid helper cannot work inside a user namespace: its host-root
owner is unmapped there and a setuid file is not privileged, so Chromium
aborts instead of choosing its namespace sandbox. The helper is absent from
every plan, and the renderer proof must still show a seccomp-filtered
renderer in its own user namespace before the browser is used.

The typed route refusals are `BROWSER_SANDBOX_UNPROVEN` when the plan or
renderer proof names a failed item (the message carries the item and a
remedy), `BROWSER_NAMESPACE_UNAVAILABLE` when neither namespace route can be
used (enable user namespaces or the AppArmor profile), and
`BROWSER_DEV_ROUTE_UNAVAILABLE` when the admitted route cannot host the
development server (use a host where direct user namespaces work). An
admission probe that cannot prove its own browser exited or its root gone
refuses with `BROWSER_CLEANUP_UNCONFIRMED` and preserves the root and its
probe-owned parent for inspection instead of deleting them recursively. An
unclassified launch failure stays `BROWSER_LAUNCH_FAILED`; the broker logs a
bounded, redacted stderr tail for diagnosis.

The grant travels with the turn submission itself. The panel collects the
browser selection beside the agent selection and sends it in the same
request: `browserAgents` names the exact agent, model and effort tuples for
the sandboxed route, and `sharedBrowser` on a trusted-host selection names the
same grant for that route. The host fixes the selection when it prepares the
turn and refuses a commit that would change it, so a browser grant cannot be
widened after the owner has seen the selection. A malformed selection is
refused in the renderer and never reaches the host.

The sandboxed browser capability is bound to one exact turn grant and to the
one child that holds it. Its revocation channel is keyed by that grant, not by
the thread: a thread has one current turn at a time, and a later turn replaces
the earlier one, so a channel that was keyed by the thread would either stop a
browser that the newer grant authorized or leave the earlier grant's browser
running. The owner revoking the grant, a later turn replacing it, the retained
grant expiring, the child being cancelled, or the child being fenced for an
unconfirmed cleanup all abort that channel, and the broker closes the browser
and its development server at once instead of at the next browser call. A
revocation is scoped to the grant it names, so the browser of another turn or
of another child keeps running. The capability is spent once its grant is
gone: the browser does not start again under that capability.

The operations cover what an offline UI test needs. `open` takes either inline
HTML, a fixture named relative to the session's own workspace, or a local site
named the same way; `snapshot` lists the elements a test can address; `click`
and `fill` act on one element by a bounded CSS selector; `screenshot` captures
the page or one element; `text` and `title` read the page. The agent never
supplies code. It names a selector, a value or a path, and the broker names
every protocol method and evaluates the page functions itself.

A local site is served from the same workspace over one synthetic origin that
the host answers itself. The page loads its own stylesheets, scripts, fonts,
images and JSON, so a test may drive a real local interface rather than a
single inline document. The agent still never supplies a URL: it names a file
in its own workspace, and the host derives the origin from it. A request for
another origin is refused, the browser's namespace has no route out, and
nothing listens on the port, so the page reaches nothing but this session's
workspace. A local site is a static workspace, though: the files are the
files in the workspace, with nothing running behind them.

`open` also takes a development server: the command to run, the directory to
run it in, the port it listens on and the path to open. The server runs
beside the browser, in the browser's own network namespace and in a mount
namespace of its own that holds the workspace. The browser therefore reaches
the live server over that namespace's loopback, and the server's own view is
the same narrow root the browser gets, with the workspace in it. The browser
never sees the workspace itself, the server sees no host files outside its
authorized mounts, and neither has a route out: the page cannot reach an
external network, and the host cannot reach
the server. The agent names a command and a port; the host derives the URL.
A server that needs a build step, a database or another machine is out of
scope: the server runs in the session's own workspace without external network access.

The bubblewrap route refuses the development server at route selection with
`BROWSER_DEV_ROUTE_UNAVAILABLE`, before it starts a companion or a new
browser. That route has no second mount namespace to settle the companion in
and cannot bring its loopback up, so refusing is safer than starting a server
the browser could never reach. The staged Playwright executor, digest helper
and configuration are bound read-only through the same staged root, so the
Playwright transport uses the same mount plan on every route that is admitted
for it; a route that cannot carry the plan refuses it before launch.

The server runs with the session's own write authority, never with more. The
broker is told the session's effective mount table over its workspace: the
workspace mount, and every mount the session puts over it, in the order the
session applies them. The server's table is that table and nothing else. So a
read-only session gets a read-only workspace, a writable session keeps the Git
entry read-only over it, a session that mounts a read-only directory over part
of its workspace keeps that directory read-only, and a restricted session may
write only inside the paths it was granted. The order matters as much as the
modes: a read-only mount the table forgot, or moved, would leave the server
able to write where the session cannot.

The table is read from the session's own sandbox arguments, and it is the
effective table rather than the argument list: a later mount at a destination
replaces what was under it, and a seal applies to the mount at its
destination. An entry the table cannot reproduce — a device, a descriptor,
inline data, an entry the sandbox created inside the workspace — refuses the
development server instead of being approximated. A mount point with a
symbolic link in its path is refused too, because the kernel resolves a
destination through the mounted tree and would otherwise put the mount
somewhere the session never granted. The narrow root around the workspace is
read-only as well, so the server cannot write the broker's own state either.
A browser grant therefore never widens what the session may write: the server
can only do what the session could already do itself.

The broker mirrors that table; it never synthesizes an entry. A linked
worktree's common Git directory is part of the server's table only when the
session's own sandbox mounts it. If the session does not mount it, the broker
does not add a `.git-common` overlay, because the server must not see more
than the session's own sandbox grants.

A fixture is read by the host from the session's workspace and handed to the
browser as content, so the browser never receives a path. The fixture must be
a workspace-relative `.html`, `.htm` or `.xhtml` file, inside the workspace
and reached without a symlink; anything else is refused. A session therefore
cannot read a host file it could not already read, and it cannot see another
session's workspace.

The fixture is read through a descriptor, not through a pathname that is
checked and then read again. The workspace root is opened once, each
directory component below it is opened relative to its parent descriptor
without following a symlink, and the file is read from its own descriptor
with a bounded read. A workspace the agent owns may therefore swap a
component for a symlink between any two checks: the descriptor still names
the file that was opened, so the read cannot leave the workspace. A fixture
that cannot be proven safe is refused rather than read.

The browser can be driven by two clients. The route's own DevTools client
starts Chromium itself, and Chromium is then a direct child of the confined
process. The Playwright transport instead runs Playwright inside the same
confinement and lets it start Chromium, because Playwright cannot attach to a
running browser: it needs a DevTools WebSocket endpoint, and the route
publishes none. Either way the browser is the same system Chromium in the
same two-layer confinement, with the same renderer sandbox, the same
disposable profile and the same fixed operation set, and both are checked by
the same isolation proof before every operation.

Both clients are admitted the same way. The Playwright transport waits for the
same admission decision as the DevTools transport, so a route that could not
prove its renderer sandbox is refused before the transport stages its
executor, and the transport runs on the route that was admitted rather than on
the one the host would have picked. A development server is refused on an
admitted route that cannot host it, with `BROWSER_DEV_ROUTE_UNAVAILABLE`,
before a companion or a second browser starts, and the development server
command is inspected in full — including shell and interpreter wrappers — so a
browser binary or an unsafe sandbox flag anywhere in it refuses the route.

The Playwright transport is disabled in the committed configuration. Its
[pin file](browser-playwright.json) names the content digest of the staged
Playwright runtime and stays `enabled: false` until an owner turns it on. The
pin also records the source package, `playwright-core@1.49.1`. To derive the
tree digest, fetch that package into an empty scratch directory, extract it,
and run the repository's tree-digest function from the repository root:

```bash
npm pack --ignore-scripts --pack-destination /absolute/path/to/scratch playwright-core@1.49.1
sha256sum /absolute/path/to/scratch/playwright-core-1.49.1.tgz
# Compare with tarballSha256 in the pin file before extracting.
tar -xzf /absolute/path/to/scratch/playwright-core-1.49.1.tgz -C /absolute/path/to/scratch
node --input-type=module -e 'import { piTreeDigest } from "./scripts/acp/pi-tree-digest.mjs"; console.log(await piTreeDigest(process.argv[1]));' /absolute/path/to/scratch/package
```

Compare the result with `sha256` in the pin file before staging. The
staged tree is the only code the host executes inside the confinement, so it
is pinned the way the browser executable is trusted: a tree that does not
match its digest is refused. The pin is mandatory. A tree that is not named
by a 64-character digest is refused by the host
(`BROWSER_PLAYWRIGHT_INTEGRITY`) and by the executor, so there is no
unpinned fallback and no root-ownership exemption.

The browser loads a private copy of the staged tree, and that copy is proved
after it was taken: the digest that matched the pin is the digest of the
bytes the executor loads. The executor proves the mounted copy again from
inside the confinement, immediately before it loads the module, so a tree that
changed after the host's check is refused instead of executed.

The owner puts a host into the Playwright transport in one of two ways. The
committed pin can name a root that holds the tree, with `enabled: true`, or
the deployment can select the transport with `CODEX_PLAYWRIGHT_MODULES`,
which names the staged tree directly. The override is a deployment act by
the operator: the agent runs inside its own sandbox and cannot set the host
process's environment, and the tree still has to match the committed pin.
Neither path relaxes the pin, and neither falls back to the other client
when the tree is absent: the browser refuses to start instead.

`scripts/stage-playwright-runtime.mjs` stages the tree. It copies a source
tree the pin names, proves the copy against the same digest, and publishes it
by rename, so the destination never holds a half-written tree. A relative
symlink is copied verbatim, so the published tree keeps the link text the
pin covers. Run as root the published tree is owned by root and the agent
cannot replace what the browser loads, which is the production shape. The
helper reaches no network: the source tree must already be on the host.

`--replace` is a transactional replace, not a refusal. Without it, an
existing destination is refused with `PLAYWRIGHT_DESTINATION_PRESENT`. With
it, the helper stages and proves the new tree first, moves the previous
destination aside, publishes the new tree by rename, and restores the
previous destination if the publication fails. A destination that the helper
cannot prove it still owns is left alone.

Reproducible staging: the committed pin is
`linux-features/acp-task-ui/browser-playwright.json` (`enabled: false`,
`package: playwright-core`, `version: 1.49.1`,
`derivation: npm:playwright-core@1.49.1`,
`sha256: 21092658c9c34bad6bcda162e229027feab30bac6f630be7c29f05f0619a141e`,
`tarballSha256: fc7544a2dbc24341dfc63c4a67c62ce593bc2e7e3257690f2d12d2f7d2b2d636`,
`integrity: sha512-BzmpVcs4kE2CH15rWfzpjzVGhWERJfmnXmniSyKeRZUs9Ws65m+RGIi7mjJK/euCegfn3i7jvqWeWyHe9y3Vgg==`,
`tarballUrl: https://registry.npmjs.org/playwright-core/-/playwright-core-1.49.1.tgz`,
`moduleRoots: [/opt/playwright-core, /usr/lib/node_modules/playwright-core]`).
The digest is the whole-tree `piTreeDigest` over the `playwright-core` tree
(`scripts/acp/pi-tree-digest.mjs`), verified by the staging helper itself.
With a tree already on the host, stage it with:

```bash
sudo node scripts/stage-playwright-runtime.mjs --source /path/to/playwright-core
```

or, for a development tree, with `--allow-unprivileged` and a custom
`--destination`. The helper fails closed (`PLAYWRIGHT_SOURCE_PIN_MISMATCH`)
when the source digest differs from the pin.

The provenance of the pinned tree is the committed pin itself: the package
name, version, tarball digest and integrity are recorded in
`browser-playwright.json` and are checked against those committed values by
`scripts/acp/browser-playwright-production.test.mjs`. Inspecting the
published npm tarball itself needs the tarball on this host, so that test
reads its cache directory from `PLAYWRIGHT_PIN_CHECK_DIR`. Without that
variable the test reports a named skip; with it, a missing or partial cache
fails instead of silently reducing the assertions.



When the shared runtime cannot be used, the refusal names the exact reason
and adds one bounded sentence the owner can act on, instead of reporting that
the browser is simply unavailable: a missing sandbox tool, a browser that is
not the root-owned shared install, a client tree that does not match its pin,
or an isolation proof that did not hold. The browser is never silently
replaced by another client.

See [Diagnostics And Tools](#diagnostics-and-tools) for the assignment channel.
