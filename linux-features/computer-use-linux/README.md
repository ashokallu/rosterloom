# Linux Computer Use

On this baseline, the host-services module advertises native task tools, the
execution module owns polling, app-initial reduces notifications, app-shared
retains results, and a dedicated follow-up module owns steering. Patches bind
those owners through verified native imports and commit related writes together.
The custom native backend tracks standalone v0.7.38 and retains the existing
Community task, terminal, and human-control lease contracts.

Disabled-by-default Linux Computer Use integration. It owns the Linux
ASAR descriptors and the native MCP backend staged only when explicitly enabled.
Immutable Nix packages receive their bundled-marketplace staging permission
repair from the separate internal `nix-store-bundled-marketplace-permissions`
feature.

The native task relationship, completion readback, and archive convergence
patches target the signed `26.1021.22027` split renderer chunks. They validate
unique owning functions and shared exports before writing; missing, duplicate,
or mixed patch state rejects the build. Independent byte-exact excerpts from
that signed bundle are retained in `fixtures/native-contracts-26.1021.json`.

Task-bound native service and client paths use a content-addressed copy of the
three native JavaScript modules under
`$CODEX_HOME/.community-cua-runtimes/<sha256>/scripts/`. Plugin reconciliation
can replace its cache without invalidating those retained task configurations.
The unified plugin's cache version includes a digest of the staged payload.
Changes to the staged scripts, editor adapters or binaries select a new cache
entry even when the upstream version stays the same. Existing tasks keep their
pinned runtime generation.
The copy validates ownership, permissions, canonical directories and existing
generation contents; it never substitutes a newer generation for an old path.
Generations are retained, with no automatic pruning. This protects tasks
configured by the repaired runtime; it cannot recover already-deleted plugin
generations referenced by older tasks. The native host and its request/lease
checks remain owned by the running application.

Plugin setup also retains the verified runtime root in its connection's cached
selection. Per-thread configuration, including existing-task resume, consumes
that same pin rather than requiring the plugin-cache directory to survive.
The patch validates both config-builder callers and rejects missing, extra or
partially patched runtime bindings before packaging.

When GNOME is paused and no lease is active, prelaunch sync may stage updated
extension files while leaving the loaded extension and native pause untouched.
It reports `generation_staged_shell_reload_required` and remains quarantined
until a new Shell session loads the expected contract. Active leases and
unavailable activity state still prevent staging. File parity alone is not
proof of live activation; logout/reboot and live identity verification remain
necessary before AppShot acceptance in this state.

The backend exposes a cross-process UI lease with a required closed purpose
code. Every headed focus, window, pointer, accessibility-write, or keyboard
operation requires the calling MCP process to acquire it first, so parallel
Codex tasks cannot race for global desktop input. On GNOME, acquisition also
requires the installed Shell activity monitor authenticated as the current
GNOME Shell D-Bus owner. Security-sensitive calls stay on one persistent bus
connection, target that exact unique owner, and bind the extension-side lease
to the caller's unique bus identity. Another task cannot borrow, end, replace,
or mutate through a live caller's lease. Physical or unknown-source pointer activity,
out-of-order/late pointer events, or unexpected focus changes immediately latch
and persist a private session-scoped pause before a critical resident native notification.
Select `Resume Computer Use` in the notification or use the resume shortcut on
the unlocked GNOME desktop to authorize one resume for the exact pause. In
**Settings → Appshots**, the default is **Super+Shift+F12**. GNOME keeps the
current binding if it cannot register or save a replacement. The shortcut
works when the notification is missing. A task answer, timeout,
default, pause ID, MCP argument, D-Bus setter, terminal, or CLI cannot resume.
While paused, the owning backend checks for the native decision every five
seconds for as long as the pause remains active. The agent also waits in
five-second intervals through `resume_ui_after_human_control` on that same
backend. Without the native decision, the pause remains unchanged.
The agent must not ask the user to type `resumed` or send another task message,
because that physical input can immediately create a new takeover pause.
`ui_lease_status` observes the pause but does not consume the native decision.
Keep waiting while the task remains active; do not hand off merely because
the user has not resumed yet. No headed action is allowed while paused.
`Keep control` keeps that native surface resident, visibly confirms that the
user retains control, and permits a later native `Resume Computer Use` click to
supersede the pending Keep choice without an agent round trip.

The returned `expires_at_ms` is a hard mutation deadline. Broad accessibility
and target discovery completes before acquisition. A runtime that can compose
tool calls keeps acquire, a lightweight request-bound identity recheck, the
bounded action sequence, evidence reads, and release in one invocation without
an intervening model-reasoning boundary. Acquisition itself is not a UI
transition and does not invalidate the exact element discovered immediately
before it. An action started after expiry is an expired transaction, not proof
that another process stole ownership; caller binding is never relaxed to cover
agent latency.

Ordinary lease-status polling never destroys a still-live notification. If
GNOME retains the resident notification object after its visible banner is
gone, `recover_human_control_notification` performs one explicit recovery that
destroys and recreates that same pause notification without replaying sound or
changing pause identity. It cannot clear the pause or mint user consent.

A pause remains bound to the D-Bus unique-name sender that latched it. Another
backend can re-show the exact pause notification without taking ownership or
consuming the decision; it cannot present a different pause or consume Resume
while the owner is alive. Source backends record a private owner sidecar next
to the pause record, including when GNOME persisted the pause first. A different
backend reports a live owner when attempting to consume the decision. Continue by invoking
`resume_ui_after_human_control` through that already-open owner backend. Do not
open a new backend, kill the owner, edit the pause, or ask for another Resume.
If the live owner has no reachable MCP/control channel, there is no supported
cross-process caller transfer and that is the exact blocker.

If the app process restarts after native Resume but before the required fresh
lease, the GNOME extension retains the latch while the backend pause file is
already cleared. The next exact lease may reconcile this split state only when
the old D-Bus caller is dead, the login-session marker matches, and the
extension still holds the one-time native Resume authorization. A restart,
dead caller, missing pause file, task answer, or timeout alone never clears
human control.

A takeover latch must not outlive the pause record it stands for. The backend
retires a pause by renaming its record to `computer-use-ui.pause.cleared.json`,
and it only does so after the native Resume decision for that exact pause was
consumed. The extension therefore releases an orphaned latch - a latch whose
pause record is gone while the in-memory latch survived an app restart or a
Shell reload - as soon as that cleared tombstone names the latched pause and
no pause is pending on disk. The release rests on file evidence alone: it adds
no decision surface, and it never fires for a Keep decision, for a missing
pause file without a tombstone, for a tombstone that names another pause, or
while a pause is still pending.

Autonomous `type_text`, global Enter/Return, and global Ctrl+V paste chords
(including Ctrl+Shift+V) are disabled. The key-chord guard blocks these paste
shortcuts through `press_key`; it does not govern other applications or tools.
The separate `set_value` tool can replace an editable field's contents without
checking its existing draft or conversation destination; it is not a safe
automatic fallback for a refused typing request. Short `set_value` text,
printable `press_key` chords, and non-fresh `submit_text_transaction` calls are
refused for the protected Community conversation window, not only payloads
above a size threshold. `submit_text_transaction` performs a submission, not
just text entry. The independently governed integrated terminal route is not
used by this bulk text path.

For ordinary text fields, `cua.type_text(app, { text, element_identifier,
snapshot_id })` uses the exact `linux-window:<id>` and field identifier from
the same fresh window-scoped observation. Acquire a `semantic_app_action`
lease and leave the field focused with a caret. The helper uses AT-SPI
`EditableText` for bounded literal characters and verifies complete readback.
Selections, control characters, secret fields, and protected conversation
windows are refused.

The source-only bulk-text staging module is now packaged behind the
host/tool boundary, not registered as an independent model tool. The
`cua.bulk_text_inspect`, `cua.bulk_text_prepare`, `cua.bulk_text_append`,
`cua.bulk_text_commit`, and `cua.bulk_text_discard` operations bind a staged
operation to host-supplied task and turn metadata plus an exact
`linux-window:<id>` target and distinct destination-context/editor selectors.
Chunks are at most 64 KiB and 128 KiB encoded, a whole operation is at most
1 MiB of UTF-8 text, and the commit is one retired attempt per operation.
One backend connection permits up to 2,048 active task turns and 256 operation
IDs per turn; at most 64 operations can be pending through the host at once.
Staged payloads expire after ten minutes. Retired turn identities remain
fenced for that connection to prevent replay.

The host does not yet receive a verified native turn-completion event. It
retires prior bookkeeping when another bulk turn starts for the task or when
the backend closes; an already queued commit can still reach the backend after
the original turn ends if its target and lease remain valid. The host retains
at most 65,536 turn identities and 4,096 targets; `host_turn_capacity` requires
restarting Computer Use, and `host_target_capacity` requires an active turn to
finish before opening another target.

A commit first resolves one exact destination context and one unique editor in
the selected accessibility window, refusing incomplete or ambiguous trees. It
checks the complete draft digest, character count, caret, selections, and fixed
authorized range. If the editor advertises
`org.codex.ComputerUse.TextTransaction1`, the target performs the
compare-and-swap edit itself under the `bulk_text_insert` lease. Otherwise an
ordinary editor that exposes AT-SPI `Text` and `Component` uses the practical
route under the `semantic_app_action` lease: require the exact field already
focused (use a verified pointer action to focus it), set and verify the
authorized caret/selection, recheck window/field focus and the
complete draft immediately before delivery, send the replacement with one
exact private clipboard payload and a bounded opaque text snapshot/restore,
then verify full readback. The practical route
preserves shifted ASCII, Unicode, multi-byte characters, combining marks, and
newlines. Before replacing the clipboard it verifies that every offered
supported plain-text representation is complete UTF-8 and agrees with the
others. Image, HTML, URI-list, unknown, unreadable, or inconsistent selections
are refused before any clipboard write. Restoring plain text can re-offer
equivalent aliases rather than the identical original MIME list. The previous
and payload contents are never returned or logged. A clipboard change detected
before restoration is left intact. After clipboard setup, `clipboard_restore`
reports `restored`, `restore_failed`, `cleared`, `concurrent_change`, or
`delivery_unconfirmed`. The last two mean restoration was skipped because
ownership or paste consumption, respectively, could not be confirmed. If
clipboard ownership cannot be confirmed, the current offer is left in place;
the temporary payload may still be on the clipboard.
Clipboard operations are not atomic, so a change between checks can still be
overwritten. It never presses
Enter or Send, falls back to `set_value`, or retries an uncertain delivery. It is explicitly not atomic and the target can
race after the final check; a readback mismatch is reported as uncertain.
The host initializes and caches the portal keyboard backend during practical
staging (`bulk_text_prepare`), before the `semantic_app_action` lease; read-only
inspection does not prompt. The commit consumes that cached session and never
opens a portal permission prompt under the lease, so legitimate
permission-dialog focus is not mistaken for human takeover. Complete staging
before acquiring the lease and revalidate the exact window and field afterward.
`set_value` rejects text beyond its 4096-character single-field limit.

Chrome/Chromium text fields, textareas, contenteditable, iframe, and shadow
inputs expose the practical `Text`/`Component` route on this host. When system
Chrome has same-title windows, focus the page in the exact target window and
send `Ctrl+L` using Computer Use. The address bar's focus transition binds the
native frame for up to one minute. Then focus the intended field and begin
bulk inspection. An unverified frame is refused. Slack is deferred because it
is not accessible here. The Community conversation composer remains protected.

### Exact VS Code and Sublime buffers

Install the optional adapter in the editor profile you intend to target. The
packaged `unified-computer-use` plugin includes the same `editor-adapters`
directory as this feature.

- **VS Code** uses the unpacked extension in
  [editor-adapters/vscode](editor-adapters/vscode). An isolated Extension
  Development Host can load it with
  `code --new-window --user-data-dir <private-profile> --extensionDevelopmentPath=<absolute-adapter-directory>`.
- **Sublime Text** uses the package in
  [editor-adapters/sublime](editor-adapters/sublime). Open **Preferences →
  Browse Packages** and copy the directory, including `.python-version`,
  under `Packages/CodexEditorBuffer`. The package selects Sublime's modern
  Python API environment using its `3.8` compatibility setting.

With the intended tab active, choose **Codex: Bind Current Editor Buffer**
from the editor's context menu or Command Palette, then return focus to the
buffer. The adapter
ties its short-lived buffer ID to that tab and its current revision. The
host requires an exact focused compositor window and verifiable adapter
process ownership. The editor process must expose one compositor window.

For a single caret with no selected text, call `cua.editor_write(app, { text })`
on the exact focused `linux-window:<id>`. The host discovers and pins one binding
from that editor's process, claims the write lease, checks the draft and caret,
and verifies the full result. The one-call route accepts up to 1 MiB of UTF-8.
An uncertain result requires fresh inspection before any subsequent write.

For explicit range edits, use `provider: "editor_buffer"` and the displayed
`buffer_id` in both `bulk_text_inspect` and `bulk_text_prepare`. Pass the
inspection's draft and range proofs into prepare, then append and commit through the normal
staged workflow under a `bulk_text_insert` lease. Rebind after an edit or
revision change. Both adapters support untitled buffers, compare the
complete draft and selection before editing, and check the resulting text
inside the editor. They insert or replace the authorized range without
reading the clipboard, sending keys, or saving. VS Code's AT-SPI route still
supports observing the editor. Writes use the adapter.

### Sublime saved-file route

Sublime build 4215 exposes only window/menu chrome through AT-SPI. The same
host-staged `bulk_text_inspect`/`prepare`/`append`/`commit` path accepts
`provider: "sublime"` and an absolute `file_path` instead of context/editor
selectors. It requires the exact already-focused Sublime frame whose title
names the intended file, rejects a dirty-title buffer, and matches the complete
on-disk baseline. Another Sublime window may remain open: the source resolves
`Select All`, `Paste`, and optional `Save` menu actions uniquely beneath that
target frame's accessibility object, so it does not call the global `subl`
CLI or guess an active window.

The staged replacement is passed through a private 0600 file. For append and
insert the source constructs the complete on-disk baseline with the replacement
spliced at the authorized range, writes it to a private clipboard payload,
selects all in the exact target frame, and pastes once; replace uses the
replacement alone. It never puts payload text in
a process argument, environment variable, diagnostic, or tool result, never
presses Enter or Send, and never saves unless `save_for_readback=true` is
explicitly set in prepare. Without that save, selection and in-memory buffer
content are not independently readable, so the result is reported as
delivered-but-unverified. With it, the saved file is compared exactly. Neither
case is atomic, and the accessibility tree does not prove the in-memory buffer
matches the on-disk baseline beyond the clean-title check.
After sending Paste, the host waits up to three seconds for Sublime's modified
document indicator before saving or restoring the previous clipboard. If the
indicator is not observed, the outcome is uncertain and the clipboard offer is
left in place, because a delayed paste might still consume it. The indicator
does not itself prove the inserted text; live Sublime behavior still needs
verification on the target desktop.
The optional target-owned capability is the D-Bus interface
`org.codex.ComputerUse.TextTransaction1` on the same AT-SPI object that owns the
editor, with one method `Commit(s request_json) -> s response_json`. The
request carries `schema_version`, `operation_id`, `task_id`, `turn_id`,
`expected_text_sha256`, `expected_character_count`, `expected_caret_offset`,
`expected_selections`, `range_start`, `range_end`, `replacement_base64`,
`replacement_sha256`, `replacement_character_count`, and
`replace_authorized`. The target must atomically compare the complete draft,
caret, selections, and authorized range, apply exactly one edit without
sending, and return `schema_version`, `committed`, the post-edit
`text_sha256`/`character_count`, and optional `caret_offset`/`selections`.
Any other result is treated as unavailable, rejected, or unknown; none is
retried.

### Community composer provider seam

The Community conversation composer is a real, already supported target, but
the current renderer host-services module exposes only `appActions` and the
legacy-thread service, not the composer service. The real main-process
composer service is `appServices.composer`
(`composer.state.getSnapshot().drafts`, `composer.text(roomId, text,
selection)`). A host route that can call it is not present in this checkout.

The provider-side engine is implemented in `composer-transaction.mjs` but is
not staged until a production adapter consumes it. A
renderer-side adapter owned by the `acp-task-ui`/host-services owner must
supply exactly:

```text
window.__codexLinuxCommunityComposerTransactionV1({
  operationId, taskId, turnId, targetId, mode,
  expected: { text_sha256, character_count, caret_offset, selections, range_sha256 },
  range: { start, end }, replacement, replaceAuthorized
}) -> {
  target_id, target_token, target_owned: true, text,
  text_sha256, character_count, caret_offset, selections, range_sha256
}
```

and a synchronous write callback that calls
`appServices.composer.text(targetId, nextText, selection)` and returns true.
Both callbacks must run in one renderer task, with no asynchronous gap between
the compare and the write. The host then needs one broker/app-action route to
that adapter. Until that adapter and route exist, the protected Community
composer remains unavailable for bulk insertion; this is not a completed
external insertion tool.

Browser Use was also investigated. Its public `PlaywrightAPI.evaluate` and
`PlaywrightLocator.evaluate` are explicitly read-only, and
`PlaywrightLocator.fill` replaces a value without an expected-state
compare-and-swap. Raw `tab.cdp` is not a documented public capability and using
it would bypass Browser Use's own URL policy and consent boundary. The
integrated browser uses the ordinary AT-SPI `Text`/`Component` route when the
context resolves to a network document nested in the local application shell.
Chromium's accessibility Document interface supplies the URI. Pass the
inspection's `browser_document_sha256` as `expected_browser_document_sha256`
on prepare. The helper rechecks the document before delivery and keeps the
conversation composer protected. The optional editor adapters above provide
range edits through VS Code and Sublime's in-memory document APIs.

The existing composer submission uses a PID/window/context-bound AT-SPI
transaction with readback and no fallback. The readback and submission are
separate operations, so readback alone does not prove that the destination
and contents stayed unchanged through the send. It requires the editor to
expose AT-SPI
`EditableText`; an `editable` state alone is insufficient. Chromium and
Electron composers in the current build do not expose that interface, so
`submit_text_transaction` and staged-compatibility `fresh_task_bootstrap`
refuse them without mutation. A future renderer-side attested composer action
would be a separate owner design decision, not a reason to weaken this gate.
Global click, scroll, and drag require an exact
already-focused window and one source-checked sequence. Click uses the
authenticated GNOME virtual pointer with exact compositor-position proof,
then clears a pending motion delivery only when GNOME's sampled compositor
pointer exactly matches that motion target. Exact button-delivery
acknowledgement and bounded release-cleanup proof remain mandatory; when GNOME
omits captured virtual-button events, its sampled compositor button mask
supplies the press/release acknowledgement. Drag retains the named Codex
uinput pointer.
Scroll uses one compositor-authorized
RemoteDesktop portal session prepared for the exact XWayland parent before a
UI lease is acquired. XTest, ydotool, replay, retry, focus reclaim, and
multi-click are disabled. A single already-committed sequence has an
explicit 250 ms maximum in-flight residual before takeover observation.
Non-Enter key chords use one bounded portal sequence with the same residual.
The absolute device uses Linux's indirect `INPUT_PROP_POINTER`
classification. `INPUT_PROP_DIRECT` is intentionally rejected because Mutter
treats it as a touchscreen and ignores motion without touch contacts.
Its inclusive ABS maxima are `logical_width - 1` and `logical_height - 1`, so
requested logical pixels round-trip exactly through libinput and the GNOME
position poller instead of appearing one pixel short.
The named uinput device remains the drag pointer. For scroll, the helper
first resolves one exact XWayland toplevel for the already-verified compositor
window and passes its `x11:<hex XID>` identifier to the portal. Because native
portal consent may require user interaction, `prepare_pointer_scroll` must run
while the global UI lease is idle and sends no pointer input. After it returns,
the caller must rediscover exact task/window state, acquire one
`pointer_scroll` lease, and call `scroll` once. The backend moves the pointer
through the authenticated GNOME extension, authorizes exactly one portal
direction/source event, emits one discrete portal wheel pulse, and confirms
that exact authorization. Every other captured or polled event remains subject
to takeover checks. The same tool call takes
exact PID-scoped accessibility snapshots before and after the pulse and returns
success only when multiple stable nodes move in the requested direction. This
keeps consumer proof inside the operation, before a tool result can trigger
chat auto-scroll. A failed portal session is invalidated and no alternate
transport or retry is attempted.

The GNOME owner also samples compositor pointer position while a lease is
idle. This detects client-window motion that does not reach Shell's captured
event signal; exact armed uinput sequences still require their named device
events and are never accepted from position sampling. Pause persistence does
not retain the pause lock while waiting for an active operation guard, and
pointer arming consumes metadata from its already-held guard instead of
re-entering the lease manager. After emitting an armed event, the backend
allows only a bounded propagation wait while the same action, lease,
generation, and event count remain safely armed and strictly behind the exact
expected index. It never replays input; wrong, extra, late, replaced, or
takeover-latched progress fails immediately.

Activity-state reads refresh the compositor pointer sample, and lease binding
performs one final synchronous refresh before ownership begins. If that refresh
fails, acquisition is rejected. This prevents physical input completed before
the lease, including the click that selected an AppShot, from arriving later as
a false post-acquisition takeover. The private `appshot_capture` native purpose
is available only to the root-owned packaged helper whose direct parent is the
exact same-uid, root-owned ChatGPT Community main executable in that same
immutable application tree. It is a user-requested, observation-only transaction:
pointer events neither
authorize input nor create a human-control pause, while an unexpected focus
transition still cancels that capture immediately. The public
`screenshot_capture` purpose and every other agent-input purpose retain the
native takeover pause unchanged.

Read-only discovery remains available before acquisition. The bundled
`desktop-task-coordination` skill builds a live capability map across
native tasks, exact task terminals, installed capability skills, automations,
and headed UI. It chooses and revises the strongest authorized completion
route, while preserving task ownership and the global headed-input lease.
Its router lazy-loads a separate native Codex UI-navigation reference when an
agent must move between task, Settings, Home, profile, composer, modal, or
another product surface. That runtime contract requires an exact ready
task/window checkpoint, a fresh accessibility tree after every transition, an
explicit task-bound destination for secondary surfaces, and a unique semantic
return to the source task. The first task-bound destination tree proves binding,
not return-control readiness. The agent must take exactly one immediate
additional context/tree checkpoint under the same unexpired lease and invoke
only the fresh unique actionable return control from that second tree, with no
delay, loop, replacement lease, first-tree action, or late action. After that
single return action, one immediate restoration read may still show the exact
bound destination while its asynchronous route transition completes. In that
case the agent takes exactly one additional immediate restoration checkpoint
under the same lease and requires the original source there, without sleeping,
looping, reacquiring, or invoking the return control twice. It does not
expose or infer Electron patch, trace,
build, or package mechanics; those remain repository workflow concerns.

For the visible task-reference picker, the exact supported task renderer also
exposes one fixed open action, one fixed clear action, and one secret-safe
status marker. The actions can only insert one literal `@` into an empty current
composer or remove that exact action-owned trigger. They reject arbitrary text,
submission, task mismatch, an unfocused document, ambiguous or non-empty
composers, and cleanup of user-owned text. Agents must bind them to the exact
current task under one `semantic_app_action` lease, require a fresh generated
request identity and matching applied status after each action, then
independently prove the unified picker below one bounded popup ancestor: the
actionable `Files and folders` item, `ChatGPT conversations` with at least one
actionable conversation result, and the `Files` section with its search hint.
The current task may be excluded from self-reference results. The user owns any
query text and selection, while native task operations remain the preferred
non-interactive task-resolution route. Global typing,
clipboard input, and direct accessibility mutation of the ProseMirror node
remain disabled. Bridge-owned body mutations are excluded from sidebar-identity
invalidation. The observer reacts only to identity attributes whose value
actually changed and to added or removed nodes that carry the active sidebar
row, so the upstream sidebar re-rendering unrelated nodes no longer
invalidates the binding. The canonical route heartbeat still re-reads the
route every 5s. When a hosted renderer has no
route-shaped browser location, an action may reuse only the exact
generation-bound route that mounted its still-connected action pair and status
surface; an explicit current DOM route always wins and a mismatch still
rejects before composer mutation. The native semantic-action backend also waits
for one bounded name transition on this exact status object before returning;
it never repeats the action or generalizes that acknowledgement delay to other
controls.

Because Electron otherwise exposes only outer frames to Linux AT-SPI, this
feature alone stages `--force-renderer-accessibility`. It also stages
`--ozone-platform=x11`: desktop-context readiness and the protected portal
scroll flow require the exact XWayland toplevel for the Community window. This
feature-owned selection suppresses the generic launcher's automatic native
Wayland choice; builds without Computer Use retain the generic policy. Do not
override it with a native-Wayland command-line argument while this feature is
enabled, because readiness remains fail closed when the exact window and
renderer context cannot be bound.

The renderer publishes one noninteractive desktop-context marker containing
only route/task identity and lifecycle fields. The backend accepts it only from
the exact PID-scoped tree after validating every marker-shaped node and
selecting exactly one whose top-level app-frame bounds exactly match the
already-verified compositor window. The opaque context cursor binds a versioned
canonical form of those exact bounds to the validated marker as a drift
detector, not authentication; its raw preimage is never returned. Missing
compositor coordinates, pending, malformed, unmatched, same-window duplicate,
moved, resized, or spoof-shaped markers never authorize input. The
request-bound caller identity comes from the exact live NodeREPL active-exec
record matched to the trusted worker's parent and kernel PIDs, not a tool
argument. Raw turn metadata, marker nonce, cursor preimage, prompt, title,
and account data are neither returned nor logged. Valid markers in a distinct
auxiliary app frame are ignored only after their full closed signature and
ancestry validate.

The exact `/settings` route family may retain the last canonical task identity
as `task-settings`, updating when the one active sidebar identity changes. A
renderer's `show-settings` request reaches the main process as the `showSettings`
app-service method, which carries only that validated canonical identity after
validating a fresh exact marker claim attached by the dispatching renderer. The
claim is shape-checked, expires after five seconds, must describe a ready
canonical task, and is accepted only after the calling web contents, focused
surface, and target window pass the existing ownership topology gate. It carries no task content.
If the renderer does not supply a claim, the main process retains a fail-closed
fallback that searches for exactly one ready desktop-context marker among the
IPC sender, outer target, focused surface, and WebContents proven to share either
the hosted ancestry or Electron `BrowserWindow` owner of the exact source
window. The main process reads the accessibility marker through its exact DOM
node rather than a renderer-global object because Electron's execution world
can differ from the world that installed the marker. The DOM node must be
unique, connected, have the exact closed signature, and carry renderer-instance
and generation attributes matching its encoded payload. Every frame in the
already-accepted source WebContents subtrees is checked through Electron's
`WebFrameMain` API because the visible app renderer may install the marker in
a child frame; frame URLs are neither trusted nor logged. This covers
Electron-owned content surfaces whose supported window ownership is not
represented by `hostWebContents`; zero or multiple validated markers still
fail closed.
The profile menu's Profile and General Settings entries, plus its signed-out
Settings footer, use that same request path instead of bypassing it with a
renderer-only route transition. Missing, duplicate, mixed, or partially
matching entry contracts remain byte-identical rather than guessing at a
minified call site.
The marker heartbeat refreshes the emitted and in-memory route together so a
consumer never sees two different identity snapshots. The target renderer
consumes it once through a transient in-memory handoff before committing the
Settings route; the desktop context marker validates and deletes the handoff,
then retains the identity only for the exact Settings route family. Home,
projects, and new-task routes clear it. The Settings route is accepted only
for request-bound source validation; it is never a canonical created-task
result and no other neutral route inherits task identity.

The `legacy-thread-parent-pull` descriptor is retired on the current signed
upstream. Its required host-services contract no longer matches, and its older
turn-store integration had already been skipped rather than installed. It is
no longer registered as an optional degraded patch: every remaining Computer
Use descriptor must fail the enabled build on drift. Historical bridge tests and broker-state
contracts remain for regression evidence; they do not establish an available
legacy route in the current app. Use only tools actually present in the task's
live schemas; absence of both planes requires an owner-created fresh task.

Native `create_thread`, `get_created_threads`, `send_message_to_thread`,
`read_thread`, and `wait_threads` remain the primary
fresh-task route whenever the complete plane exists in the current task's live
callable schemas. An older task whose fixed inventory lacks one or more members
of that plane may use
the complete target-free legacy quartet: `bootstrap_legacy_thread`,
`continue_legacy_thread`, `read_legacy_thread`, and `wait_legacy_thread`.
When the additive `recover_legacy_thread` tool is present, it is a separate
acknowledgement-only repair for one terminal-unknown continuation. It accepts
no prompt, task, host, project, title, or lifecycle target and never decides
whether the old prompt ran. Recovery is not Continue and never sends input.
If Recovery returns `recovery_unsafe`, its required `unsafe_reason` is one
closed, content-free predicate classification. Report that exact reason and do
not repeat Recovery until current evidence proves that predicate changed; the
reason is diagnosis evidence, not retry authority.
When the additive `unarchive_legacy_thread` tool is present, it is the only
legacy lifecycle operation. It accepts exactly
`acknowledge_unarchive=true`, derives the durable child internally, and is
valid only when the user explicitly authorizes that exact bound coordinator's
unarchive. It calls the official native lifecycle and reports success only
after exact `archived_before=true`, `archived_after=false`, and
`prompt_dispatched=false` evidence. `bound_thread_not_archived` is
pre-dispatch; `lifecycle_commit_unknown` is terminal and never authorizes a
retry, Recovery, Continue, replacement, private-state adoption, or headed UI.
Source identity comes only from
authenticated request metadata. Create accepts only a prompt and optional
title; Continue accepts only a prompt; Read and Wait accept only bounded
operation-tagged cursor/limit values. Read cursors are valid only for Read and
Wait cursors only for Wait; switching operations omits the prior cursor and
starts a fresh bounded observation. A cross-operation cursor is rejected as
`invalid_cursor` before any native call. No caller can
supply a child, host, project, path, action, method, service, or lifecycle
target. Unarchive resolves only the existing private binding.

Legacy Read joins every returned persisted turn with the renderer's public
merged visible-turn selector by exact turn ID. A completed visible turn whose
persisted item list is still empty therefore retains its public final answer
instead of being downgraded to in-progress. Cursor pages preserve the native
page order and never prepend the newest turn; on the first page, an as-yet
unpersisted newest visible turn is added only when the requested page has spare
capacity. The projection never reads private task or session storage.

Legacy Create resolves the authenticated local source's exact project from the
app's public assignment, conversation-CWD, project, and workspace-CWD selectors;
the source need not own the foreground route. This lets a persistent coordinator
with an incomplete native plane but a complete legacy quartet bind one fresh
current-generation worker while the original old source continues to pull that
coordinator. Each parent pulls only its own child, so the bridge adds no callback,
foreground-UI dependency, private task-state adoption, or mutation to the
original binding.

The Rust broker persists one content-free source-to-child binding below
`CODEX_LINUX_APP_STATE_DIR/legacy-thread-parent-pull/`. Its private directory is
0700; its lock and atomic ledger are 0600, same-UID, non-symlink, single-link,
schema- and size-bounded files. The broker holds a cross-process `flock`, fsyncs
a `dispatching` reservation before Electron can create, and atomically commits
only a confirmed child. A timeout, disconnect, or ambiguous result becomes a
durable `uncertain` state that blocks every replacement. There is no eviction,
historical/recent-task adoption, callback recovery, or in-band repair. The
1,024-binding ceiling fails with a deterministic content-free error.

Create failures after broker dispatch retain that quarantine while exposing one
closed, content-free `dispatch_failure_stage`. The stage distinguishes a native
create exception, invalid native receipt, Electron host exception, bridge
timeout/invalid response, lost authenticated parent, ledger commit failure, or
missing broker response. It contains no task, prompt, title, project, account,
or route data and never authorizes retry, replacement, recent-task adoption, or
private-storage inspection. Pre-dispatch endpoint failures continue to use the
separate `broker_failure_stage` and remain provably `not_dispatched`.

Recurring commands use a separate `continuations.json` journal so the original
`bindings.json` schema remains readable by alpha21 fallback. The broker fsyncs
`dispatching` before Electron may send. The private renderer requires a
verified inactive bound child, snapshots its latest turn, and invokes native
`Jaa` with the fixed local host and source/bound identities. The patch
propagates the exact turn ID returned by the underlying
`sendFollowUpMessage` call through `Jaa`; delivery is accepted only when that
ID is safe, non-empty, and different from the snapshot. Cursor polling,
elapsed time, and a later unrelated turn never define delivery. The broker
then fsyncs `confirmed(turn_id)` before replying.
A response-loss retry returns `pending_confirmation` with
`prompt_dispatched=false` and never sends the new prompt. Any ambiguity before
confirmation persists `uncertain` and permanently blocks retries.

An explicitly acknowledged recovery can retire that block only after the old
dispatch generation is proven dead, the exact bound child is observed twice
through a content-free archived/idle/settled probe, and the unchanged journal
record is moved into a bounded audit. New continuation records carry boot,
Electron, broker, start-tick, and executable identity. The schema-v1
compatibility path is restricted to one uncertain record whose whole-file
identity predates the sole live authenticated app/broker generation.
Recovery first persists a pending audit, establishes file and parent-directory
durability, then certifies that exact audit. A post-rename ambiguity returns
`recovery_commit_unknown` and keeps Continue blocked. Repeating the same
acknowledged recovery may certify or return the same audit with zero new audit
and zero prompt dispatch. Every successful or reconciled result reports the
same audit identity, `outcome_unknown=true`, and
`prompt_dispatched=false`.

The bound coordinator remains dedicated to this source and must not receive
concurrent native writes during Continue acceptance; the journal prevents
concurrent legacy writers, while the exact low-level return identity prevents
an unrelated turn from satisfying delivery.

Confirmed state survives broker and app restarts. It is retired only when a
bounded Read or Wait observes the exact confirmed settled turn. `failed` and
`interrupted` are terminal by exact status. `completed` additionally requires a
non-empty final assistant result from the same post-wait/read snapshot;
commentary remains progress. A transient
`turnCompleted` wake, idle thread, or completed turn with `items=[]` stays
blocked. In-progress, other, unknown, absent, unreadable-result, or mismatched
evidence also stays blocked. Truncation after a non-empty final result does not
change its identity. This permits recurring commands
without treating transport success or a premature native status as parent
acknowledgement.

Reusing a confirmed binding returns `disposition=reused` and
`prompt_dispatched=false`; the new prompt was not sent. A newly confirmed first
turn returns `disposition=created` and `prompt_dispatched=true`.
`thread_confirmed` deliberately omits prompt delivery state. Read and Wait
resolve the child privately, validate local host/project continuity without
requiring either task to be visible, and return closed projections with at most
five turns, four items per turn, 8 KiB per content string, and a 256 KiB total
frame. The projection overlays the official in-memory latest-turn selector onto
paginated persisted history, preventing live final answers from depending on an
app restart without reading private task files. Wait has a 120-second caller
bound plus private response margins.

The Electron patch owns one private
create/continue/unarchive/recovery-probe/read/wait service and never
exports it through the ordinary app-action registry. Calls for one bound source
are serialized. A long Wait retains its source lock while yielding the single
private Electron control channel between at-most-500-millisecond wait slices;
a different authenticated source can therefore progress without overlapping
the first source. Create may spend at most nine 25-millisecond sleeps across ten
attempts to acquire a briefly contended ledger lock before any request is
dispatched; if that bound is exhausted, `busy` remains terminal and is not a
parallel-retry signal.
Children never send unsolicited callbacks. If the native plane and the complete
legacy plane are both absent,
the user creates the fresh task; Computer Use, headed UI, terminal injection,
callbacks, and private task storage are not coordination fallbacks.

Cold Desktop startup gets a 20-second Electron-to-broker control-handshake
budget while ordinary requester authentication retains its five-second bound.
The main process atomically writes only the latest content-free lifecycle or
request stage to the private 0600
`CODEX_LINUX_APP_STATE_DIR/legacy-thread-parent-pull/runtime-status.json` file.
The record contains event, time, Electron/broker PID, bound state and a closed
operation/failure outcome or exit identity; it never contains task IDs,
prompts, titles, cursors, account data or binding contents. This distinguishes
broker startup from renderer dispatch and broker-response loss without reading
the private binding ledger or task storage.

The packaged MCP launcher restores only the canonical `/run/user/<uid>` XDG
runtime directory when Codex's sanitized child environment omits it and sets
the fixed Community app ID. It walks at most eight live `/proc` ancestors to
find the exact bundled Codex child whose direct parent is the canonical
`ChatGPT` executable, then derives that running app root and `exec`s the
app-owned Rust helper. This covers the trusted-worker and Node REPL process
layers without trusting a caller-supplied path. It also prevents a retained
same-version plugin cache from presenting a byte-different rebuild to the
broker's executable-identity check. Non-Desktop callers retain the cache-local
helper fallback. The launcher never accepts a caller path or uses `/tmp`;
Rust still validates the runtime owner, modes, socket, peer credentials,
pidfds, executable identities, and ancestry.

Client and broker authentication completes before any task request bytes cross
the Unix socket. After authenticating the requester with bounded symmetric
identity retries, the broker returns one strict `helper_authenticated` frame
bound to its PID and start ticks. The client verifies that frame against the
broker identity it already authenticated and only then writes Create,
Continue, Unarchive, Recovery, Read, or Wait. A rejected, closed, invalid, or
timed-out mutual
handshake is therefore provably pre-dispatch `peer_authentication`; it cannot
be mislabeled as ambiguous task delivery. Once request bytes are written, the
existing `dispatch_unknown` quarantine remains unchanged.

Before a legacy Continue writes prompt bytes, the renderer queries the exact
local manager's merged native archived-task inventory. That public projection
combines the default interactive sources with every non-interactive source kind
advertised by the bundled app-server protocol; it is not limited to native
subagent-spawn tasks. An archived durable child
returns pre-dispatch `bound_thread_archived`; a lifecycle query that cannot be
proven returns pre-dispatch `bound_thread_unavailable`. The feature never
unarchives or replaces that child implicitly. An explicit
`unarchive_legacy_thread` call first proves the implicit bound child is in the
exact native archived inventory, calls the official local manager's native
unarchive lifecycle once, and then proves the same identity is absent from the
archived inventory and readable through the native manager. Long read-only
Waits tolerate at most two isolated unavailable renderer slices while
preserving the same public cursor. Every write remains single-attempt, and
archived, invalid, or uncertain states remain terminal.

When this feature is enabled, its launcher hook also binds `CODEX_CLI_PATH` to
the exact bundled `resources/codex` executable before Electron starts. An
inherited user shim or global Codex installation therefore cannot insert a
Node/mise process between the bundled app server and Electron. Builds without
Computer Use keep the launcher's ordinary CLI-path behavior.

Native creation records a content-free parent-to-child relationship under the
caller's canonical host string, not the resolved target object, before its
result returns. Direct creation records the canonical task immediately;
asynchronous worktree creation records its provisional `clientThreadId`.
`get_created_threads` is scoped to the authenticated calling parent. With an
exact provisional ID and one bounded `waitMs`, it consumes the app's existing
client-to-canonical binding and returns the stable task ID, host ID, first-turn
ID, and initial cursor or terminal `relationship_unresolved`. Without a client
ID it rehydrates that parent's durable child set after a turn boundary,
compaction, or app restart. Successful `wait_threads` reads advance the stored
cursor. The ledger stores identities and cursors only, never task content.

Relationship-bookkeeping exceptions preserve the original creation receipt and
return `relationship_unresolved` with `relationship_recording_failed`, rather
than hiding a created task behind a tool exception. Preserve that receipt and
stop further task mutations, including retries and fork fallbacks. Reconcile
read-only; missing list entries never prove non-creation. An unchanged terminal
relationship result does not open another binding wait.

Native parents then join up to eight canonical targets with bounded
`wait_threads` calls. Children do not send unsolicited callbacks. This makes
simultaneous completions a deterministic parent-side join instead of a race in
the parent conversation. An unresolved relation never authorizes a duplicate,
recent-task adoption, sidebar inference, Computer Use, private task storage, or
worker callback.

The native completion projection subscribes before `send_message_to_thread`
starts the target turn. Its bounded tap observes raw app-server notifications
before follower filtering, resume buffering, or unloaded-thread deferral can
hide a background task's completion from the normal renderer event bus. It
assembles `item/agentMessage/delta` notifications for the latest assistant item
and prefers the exact `item/completed` payload when one arrives. It then
combines that message with the matching `turn/completed` notification and
binds the buffer to the exact turn identity returned by the dispatch. This
retains a fast same-turn assistant even when persisted completed items remain
empty, the turn completes before the dispatch call returns, or the parent
cannot start `wait_threads` in time. The collector rejects other hosts, tasks,
and turn identities and removes itself after the bound result is complete,
after dispatch failure, or at its timeout.

The wait projection independently retains the exact same-turn completed
assistant from a public `item/completed` notification before a later empty
`turn/completed` payload arrives. Both paths preserve a non-empty live or
cached same-turn completion result when an immediate persisted
`itemsView=full` snapshot still has an empty item list. The `full` label alone
is not proof that the items have materialized. A non-empty persisted full turn
remains authoritative; two empty sources stay unreadable; a different turn is
never merged; and neither the snapshot nor completion-notification path emits
`turnCompleted` for a completed turn until its assistant result is readable.
This closes dispatch, completion-event, and persistence races without
fabricating content or requiring a redundant immediate `read_thread` after an
exact wait final.

Enable it in `linux-features/features.json`:

```json
{ "enabled": ["computer-use-linux"] }
```

In Settings → Computer use, **Any App** controls native access. Use that row to
install or enable it on a fresh profile. Browser access is configured separately,
and existing opt-outs remain respected.

See the [Linux Computer Use guide](../../docs/linux-computer-use.md) for supported
desktops, dependencies, permissions, and troubleshooting.

## Supported operations

The embedded backend incorporates changes from standalone computer-use-linux
v0.7.77 and applies the Community input controls described above. GNOME scaled
pointer sessions use portal EIS regions when available and retain the legacy
route when negotiation fails. Selkies containers can configure `PIXELFLUX_CU`
and `PIXELFLUX_CU_TOKEN` for screenshot capture. Pixelflux is capture-only in
Community. Input with an uncertain outcome is reported without automatic replay.
On Umbriel, all-output screenshots use the largest output scale. Window bounds
and pointer coordinates account for the captured output position and scale.
KWin window IDs fit in 53 bits, so JavaScript clients carry them exactly.
When an app or window target is supplied, element actions check the element
against that target. Without a target, an object identifier does not establish
which app or window owns the intended edit. The `set_value`, `click`, and
`perform_action` results' `received` metadata omits selector text, and
`set_value` reports the value's length rather than its contents. Requested
observations and other result messages may still contain application content. MCP
`get_app_state` returns compact nodes by default, accepts `interactive_only`,
and scopes multi-window Chromium and GTK 4 apps to the targeted window. Its `typing`
block reports observed focus separately from the recommended typing field.
The recommendation stays absent when browser chrome cannot be distinguished
from the intended field. Wlroots compositors without a dedicated backend list
windows through
`zwlr_foreign_toplevel_manager_v1`. The i3 backend also lists and focuses native
Wayland and Xwayland windows on Sway through `i3-msg` or `swaymsg`, with
bounds scaled to capture pixels when every output has the same scale.

Use `get_app_state` with `visible_only=true` to limit web content to
on-screen controls and headings plus text fields. Read the screenshot for
page text. When Chromium or Electron exposes only its window frame,
`wake_page=true` asks for page accessibility. This remains enabled until
the application exits and may slow pages with frequent updates. Without
page evidence, the browser's typing target is omitted to avoid suggesting
the address bar. If GNOME reports an outdated screenshot extension, load
version 5 or newer before retrying.

The in-app API supports window listing, accessibility inspection, screenshots,
and bounded input subject to the Community controls above. Semantic text entry
requires a compatible accessibility target. `cua.listWindows()`
is an exact alias of `cua.listApps()`; pass either function's string IDs to
`cua.getApp()`. Numeric `windowId` objects are unsupported because they cannot
preserve Linux's exact 64-bit window identity. The upstream `cua.computer`
surface is not bridged on Linux and fails closed with an explicit message.

Click and scroll coordinates are window-relative; use the coordinate dimensions
reported with screenshots. Accessibility bounds are screen coordinates and must
not be passed directly to input methods because display scaling can differ.
Accessibility observations retain `window_context` for geometry inspection.
Element-index actions, drag, rich-text paste, selection editing, and secondary
accessibility actions are not exposed by the in-app API.

`getApp()` emits one compact accessibility observation. Select a window through
`getApp({windowId: window.id})` after
`listWindows()`, or retain the string app ID API. Window IDs exceeding JavaScript's
safe integer range are returned as decimal strings and must remain strings.
The adapter combines native inventory with upstream's public browser APIs so
`getState()` can discover browsers without calling missing native methods.

Compact observations are limited to 32,768 UTF-8 bytes, including JSON metadata.
Focused nodes take priority, followed by editable and other actionable nodes;
emitted nodes retain their backend indices and order. Descriptive fields and
errors longer than 1,024 Unicode code points carry a `*_clipped` marker.
`projection_complete` is false when this projection omits nodes or clips fields;
it does not establish that backend traversal or text readback was exhaustive.
`nodes` reports emitted and returned counts, available backend raw counts, and
explicitly requested traversal limits. `omitted` reports omitted node and
priority-node counts, and `clipped_fields` counts clipped emitted fields/errors.
If mandatory window context cannot fit, `overflow: true` reports an incomplete
overview without that context; retrieve it before relying on geometry or focus.

Full backend data remains available without printing it into the conversation:

```js
const full = JSON.parse(await app.getAXState({compact: false, emit: false}));
const node = full.accessibility_tree.find(node => node.index === wantedIndex);
// Emit only the detail needed for the current action.
```

This bypasses the projection budget, within the backend's traversal and text
limits. Budgeting does not modify the backend snapshot or traversal defaults.
Changes to omitted nodes or clipped text still invalidate unchanged suppression.

Later `getAXState()`
calls omit an unchanged compact projection; pass `disableDiffing: true` for a fresh
compact tree or `compact: false` for the complete backend node metadata. Bound
tree traversal with `maxNodes` (1–10000) and `maxDepth` (0–64). The equivalent
`max_nodes` and `max_depth` spellings are accepted for direct backend parity.
Compact nodes expose `editable_text: true` only when AT-SPI `EditableText` is
actually available. An `editable` token in `states` does not imply that text
mutation is supported.
When the backend returns a large tree as its leading nodes, the host service pages
the rest from the backend's cached snapshot with `get_tree_page` and returns the
whole tree. Each page names the result's `snapshot_id`, so pages from a newer
snapshot are refused. If the tree would not fit the host bridge, or a newer snapshot
replaced it while it was paged, the result keeps what it has, sets
`accessibility_tree_truncated`, and says so in `accessibility_tree_note`.
`accessibility_tree_truncated` is also set when traversal itself stopped early.

Screenshot methods emit their image, so do not emit the returned bytes again.
They accept `maxWidth`, `maxHeight`, `maxBytes`, `scale`, `format`, and `quality`;
`getAXStateAndScreenshot()` accepts both the accessibility and screenshot option
sets. Use these limits to request more detail deliberately instead of repeatedly
loading a large default observation.

Native control retains OS permission requirements and target-window focus
checks. Consequential-action approval remains the host/model's responsibility;
Linux does not provide saved per-app approvals through this integration.

## Implementation and validation

The adapter and native helpers are packaged together inside the upstream
`unified-computer-use` plugin. A feature-owned host service starts the native
backend outside the code-mode sandbox and the trusted adapter reaches it through
NodeREPL's native-pipe bridge; the agent JavaScript kernel remains sandboxed.
The separate `computer-use` component stores the Any App setting and exposes no
MCP tools. Upstream owns browser control. Missing or ambiguous bundle contracts
abort an enabled build.

The backend integrates standalone v0.7.38 without replacing the Community
task/terminal identity and human-control contracts above. The activity indicator
is a required packaged helper, not an access grant or a way to resume a paused
lease. A new helper or extension generation still needs installed acceptance;
source tests and file parity do not prove native activation.

The official renderer is an rspack build whose lazily loaded chunk names carry
no meaning, so the webview descriptors find their owners by content: the
Settings → Computer use page, the `computer_use` availability reducer's host
platform check, and every copy of the Plugins presentation filter that hides
the native `computer-use` component (rspack duplicates that module into several
chunks).

The current signed app's `nativeApplications` service supplies the native app
picker. On Linux this feature uses the running-window backend and desktop-entry
icons. It returns at most 20 running apps. Default and usage ordering put focused
apps first; display-name ordering sorts that inventory alphabetically. It does
not provide an installed-app catalog, usage history, or date-based filtering.
The service preserves its array, nullable lookup, and icon-size contracts.
The macOS and Windows implementations remain upstream-owned.

`make install-native` builds `codex-computer-use-linux` and
`codex-computer-use-cosmic` and `codex-computer-use-indicator` once before staging the package. Direct
`./install.sh` builds may provide binaries in `target/release/` or set
`CODEX_COMPUTER_USE_BINARY_SOURCE`, `CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE` and
`CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE`.
Updater rebuilds reuse the packaged artifacts and never invoke Cargo.

Validate descriptor ownership and artifact-only staging with:

```bash
node --test linux-features/computer-use-linux/test.js linux-features/computer-use-linux/*.test.js
node --test computer-use-linux/gnome-shell-extension/activity-policy.test.mjs
cargo test -p codex-computer-use-linux
cargo clippy -p codex-computer-use-linux --all-targets -- -D warnings
```

## Catalog subfeatures

The community feature catalog lists these user-facing capabilities separately:

- **Native computer control** (`native-control`): Ship the native computer-use bridge and backend; Any App access still requires runtime enablement and OS permissions.
- **Running application picker** (`running-app-picker`): Populate the native application picker with running Linux windows and desktop-entry icons.

These declarations use `enabledWhen: "parent"`: all are included whenever this
feature is built. They add no independent configuration switches and do not
report runtime activation, permissions, external dependencies or backend health.
