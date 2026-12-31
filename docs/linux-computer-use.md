# Linux Computer Use

Linux Computer Use is an opt-in UI surface backed by a native Rust MCP backend,
`codex-computer-use-linux`. The official Linux package is the baseline, and the
community integration is disabled until the `computer-use-linux` feature is
explicitly enabled. Enabling it stages the Linux backend/plugin and the
feature-owned UI descriptors; none of them are default core patches.

In Settings → Computer use, **Any App**
controls native access independently of browser access. Use that row to install
or enable native access on a fresh profile.

The backend's capabilities are listed below. The in-app API exposes a subset;
see [supported operations](../linux-features/computer-use-linux/README.md#supported-operations)
for its limitations.

The current integration deliberately runs the app through XWayland. Enabling
the feature stages `--ozone-platform=x11` because desktop-context readiness and
protected portal scrolling require the exact XWayland toplevel for the
Community window. Builds without Computer Use retain the launcher's normal
native-Wayland selection. Do not override this feature argument with a
native-Wayland command-line argument; readiness fails closed when the exact
window and renderer context cannot be bound.

It supports:

- app listing and accessibility trees through AT-SPI
- screenshots through pixelflux when configured, then GNOME Shell DBus, the
  Codex GNOME Shell extension, XDG Desktop Portal, native X11 or
  `gnome-screenshot`, and through `grim` in Hyprland background mode
- window listing and focusing on GNOME, KWin/Plasma 5 and 6, Hyprland, Niri,
  Umbriel, COSMIC, i3 and Sway, labwc with Selkies IPC, other wlroots compositors through
  wlr-foreign-toplevel-management, and generic X11/EWMH window managers; GNOME
  extension and X11 windows can also be moved and resized
- bounded pointer and keyboard actions and semantic text entry when the target
  exposes the required AT-SPI interfaces, subject to the Community controls
- pointer-direction feedback for the built-in V2 pet after successful click,
  scroll, and drag actions

The in-app adapter returns a compact accessibility projection and suppresses an
unchanged compact projection on repeated reads. Use `disableDiffing: true` for a
fresh compact tree, or `compact: false` for complete backend metadata.
`maxNodes`/`maxDepth` bound accessibility traversal; screenshot calls accept
`maxWidth`, `maxHeight`, `maxBytes`, `scale`, `format`, and `quality`. Screenshot
methods already emit the image and should not be emitted a second time.

Community disables autonomous `type_text` and global Enter/Return. Exact
composer submission requires semantic AT-SPI readback; if the target does not
expose the required interface, the operation refuses without mutation.

The embedded backend tracks Computer Use 0.7.66. On Umbriel, screenshots capture every output through `dms screenshot all` when DMS is installed, and the uinput pointer covers the whole output layout when a capture is one output of several. A `screenshot` with `monitor` (a 0-based index in reading order) captures one monitor at its own resolution and reports its origin as `monitor_x`/`monitor_y`. WebKitGTK AT-SPI socket children are resolved through their well-known bus names, and bounded indexed action reads avoid stalled `GetActions` calls. Native action matching uses stable machine-readable `GetName` values, including for Qt controls. Failed desktop actions and intentional refusals map to MCP `isError: true`; a successful action remains successful when only its post-action observation fails.

PointerRoot focus cannot be monitored because pointer motion can redirect
keyboard input without a focus event. It follows the same single-dispatch path
with an explicit monitoring warning. A no-fixed-focus session can still dispatch
without that PointerRoot warning.

The embedded backend incorporates Computer Use 0.7.78. Community pointer
actions use fresh window bounds, an exact target, and the input lease
described above. Relative clicks and scrolls are measured from the target
window's screenshot and checked against its current bounds. `get_app_state`
can report a `typing` summary for the observed accessibility tree, including
the focused field or a single identifiable page field.

Use `get_app_state` with `visible_only=true` to limit web content to
on-screen controls and headings plus text fields. Buttons with the AT-SPI
role `push button menu` are left out because the query cannot ask for them.
Read the screenshot for page text. When Chromium or Electron exposes only
its window frame,
`wake_page=true` asks for page accessibility. This remains enabled until
the application exits and may slow pages with frequent updates. Without
page evidence, the browser's typing target is omitted to avoid suggesting
the address bar. If GNOME reports an outdated screenshot extension, load
version 5 or newer before retrying.

On Wayland compositors with wlr-screencopy, `grim` is tried before the DBus
screenshot routes when installed. On Umbriel, `dms screenshot all` captures
every output when DMS is installed. A `screenshot` with a zero-based `monitor`
index captures that monitor at its own resolution and reports its origin as
`monitor_x` and `monitor_y`.

WebKitGTK AT-SPI socket children are resolved through well-known bus names.
Bounded indexed action reads avoid stalled `GetActions` calls, and native
action matching uses machine-readable `GetName` values. Failed actions and
intentional refusals map to MCP `isError: true`. A successful action stays
successful if only its post-action observation fails.

Explicit `x/y` clicks use screenshot capture pixels by default. On KWin Wayland, `coordinate_space: "atspi"` accepts a global AT-SPI screen point together with `element_index` or a semantic selector. Unsupported backends and ambiguous window ownership return an error before pointer input. An already-running desktop portal does not need an activation service file.

The standalone upstream backend also offers optional Hyprland background
features. Community input continues to require the task, lease, and focus
controls described in the feature guide. The focused Hyprland window is the
one `hyprctl activewindow` names. With none, for example on an empty
workspace, `get_app_state` and `screenshot` with `raise_window: false` refuse
a window's picture outside Hyprland background mode.

MCP discovery probes are supported before initialization, including metadata-bearing discovery requests. Agent activity appears through the native GNOME indicator or the Wayland overlay helper. Captures hide the indicator before reading the screen. Portal captures clean new Pictures files and preserve existing images. Set `CODEX_COMPUTER_USE_INDICATOR=0` to disable action indicators; capture exclusion remains active. `CODEX_COMPUTER_USE_AGENT_NAME` (standalone alias `COMPUTER_USE_LINUX_AGENT_NAME`) overrides the agent name the indicator shows. GNOME extension version 5 supports Shell 45 through 51. Existing Shell sessions need a logout and login to load refreshed extension files.


## Runtime Dependencies

The Community backend is v0.7.78-community.1 and retains its native
task/terminal plane, exact task identity and human-control lease gates. The
upstream activity-indicator helper is staged alongside the backend and COSMIC
helper; its presence does not grant desktop access or replace a native Resume
Computer Use decision. The in-app adapter's supported operations remain the
contract linked above, rather than every tool offered by standalone releases.

Source and package checks do not establish installed desktop acceptance. After
installing a changed backend or GNOME extension, verify readiness and a bounded
native task/terminal and human-control resume flow on that installed build.

The embedded backend supports scoped AT-SPI trees and native actions, compositor
window targeting, keyboard and pointer input backends, and bounded screenshots. Setup verifies
GNOME's saved toolkit-accessibility key even when
runtime AT-SPI is ready, and warns when the saved key cannot be verified.
Other accessibility tools can change the key later; setup does not hold it on.

`get_app_state` returns screenshots as a structured image content block followed
by the JSON report. The JSON `screenshot` value contains dimensions, scale,
format, and byte counts without an inline base64 `data_url`; callers should read
the image block for pixels. Mutating tools (`click`, `press_key`,
`scroll`, `drag`, `perform_action`, `set_value`, `activate_window`,
`move_window`, and `resize_window`) also accept optional `screenshot_after`
(`true`, `"screen"`, or `"window"`) and `include_tree=true` to return
post-action observation in the same result.

Since the v0.7.52 sync, `screenshot`, `get_app_state` and every
`screenshot_after` capture also take `screenshot_file_path`, an absolute path
where the image is saved instead of returned as image content. The result
keeps the screenshot metadata and adds `file_path`: in the caption for
`screenshot`, and as `screenshot.file_path` for the other tools. The parent directory must
exist, and the extension must match `format` (`.png`, or `.jpg`/`.jpeg`).
File output only creates a new file: an existing entry is refused, and the
image moves into place from a temp file in the same directory. A bad path is
refused before any capture or input. A failed write is the `screenshot`
error, `screenshot_error` on `get_app_state`, and `screenshot_error` with `ok`
kept on a mutating tool; the image is never returned inline instead. Over
HTTP (`mcp --listen`) the parameter is refused. The in-app adapter does not
pass it.

The standalone v0.7.52 fallback for `type_text` is not enabled in Community.
Use the target-bound bulk text route for supported editors; it never submits
the text on its own.

`doctor` reports an XDG portal interface only when the portal exports its
methods: Screenshot needs `Screenshot`, ScreenCast needs `CreateSession`,
`SelectSources`, and `Start`, and InputCapture needs `GetZones`, `Enable`, and
`ConnectToEIS`. `busctl introspect` exits 0 with only a header line for a
missing interface, so exit status alone was a false positive. Readiness reports
`can_capture_screenshots` and a blocker when no screenshot route is detected;
that is detection, not a test capture.

On a native X11 session (never XWayland), screenshots can use one root-window
`GetImage` after GNOME Shell, the Codex GNOME Shell extension, and the portal,
and before `gnome-screenshot`. Pixels are device pixels. `doctor` reports it as
`platform.x11_display` and the `x11`
screenshot capability; `CODEX_COMPUTER_USE_SCREENSHOT_BACKEND=x11` (standalone
alias `COMPUTER_USE_LINUX_SCREENSHOT_BACKEND`) pins it.
X11/EWMH window origins come from the X server instead of `wmctrl -lG`, which
counts the frame offset twice, so window crops and relative clicks line up
with the client area.

Native X11 connections and replies share a transport deadline; a stalled server
closes the query connection instead of leaving a blocked worker behind. Unix
sockets, literal IP addresses, and `localhost` need no resolver helper. A remote
hostname in `DISPLAY` requires `getent ahosts` for bounded name resolution;
missing or failed resolution reports the X11 route as unavailable.

Since the v0.7.48 sync, every tree result carries a `snapshot_id`:
`get_app_state`, an `include_tree` observation and `get_tree_page`. The backend
caches one tree, and each new tree replaces it. `click`, `scroll`,
`perform_action` and `set_value` take the `snapshot_id` with an
`element_index` (or, except on `scroll`, a selector), and `get_tree_page`
takes it too. A call that names a replaced snapshot is refused before any
window is raised or input is sent, since the index could name another element
by then. Without `snapshot_id`, the element resolves in the latest tree. An
`element_identifier` and a full capture-space `x`/`y` point are not checked; a
`coordinate_space: "atspi"` click is, since it maps through the element. Each
backend process has its own id prefix, so an id from before a restart is
refused. The host bridge pages a large tree with the snapshot's id, so a tree
replaced while it is paged comes back marked partial instead of mixing two
trees.

Element-targeted `click`, `scroll`, `perform_action` and `set_value` refuse an
`element_index` or `element_identifier` from another app or window and ask for
a snapshot of the target. When the snapshot was narrowed to one window of an
app that shares a pid across windows (Chromium), a target that names a
different window of that app is refused too. A narrowed snapshot that recorded
no window, or one another window backend listed, cannot show which window it
holds, so an exact window target is refused. A post-action tree records the
window it was taken for, so its indices pass the check on that window.
`window_id` values are integers up to 2^53-1, which JavaScript clients carry
exactly; a larger value is refused with a prompt to re-run `list_windows`.
`perform_action` and `set_value` do not raise the target, so they refuse `screenshot_after:
"window"` for an unfocused window; use `"screen"` or the `screenshot` tool. On
tiling layouts this also refuses a visible window beside the focused one.
When the window listing is unavailable, as on GNOME without the Codex Shell
extension, `perform_action` and `set_value` with a window target and a `pid`
check ownership by the pid; without a `pid` they refuse. On GNOME
Wayland with a scaled monitor, portal pointer input multiplies the stream point
by the monitor scale, matching mutter's logical layout mode.

Community `press_key` permits one non-Enter portal chord for an exact,
already-focused target under the required UI lease. An unavailable or denied
portal does not trigger an alternate keyboard backend or a retry.

For an explicit foreground hold-open, run `codex-computer-use-linux guard-accessibility`.
It holds a passive AT-SPI listener and watches/reasserts the saved toolkit setting
for the current user. It is never started by MCP, setup, or observation. Stop
with Ctrl-C or SIGTERM before disabling accessibility. Stop cancels pending
work and releases the listener without disabling other clients or restoring
an old setting. Applications launched during a reset/reassertion interval may
still need restarting.

`get_app_state` returns compact tree nodes by default: null, empty and default
fields are left out and actions are listed by name. `verbose=true` returns full
nodes and the full diagnostics dump. `interactive_only=true` keeps only nodes
with an action, editable text or a value, plus headings, status and live
regions, windows and dialogs, with the same `element_index` values as the full
tree. A `title` or `window_id` target narrows the tree to one window matched
across the candidate AT-SPI roots. Some toolkits expose associated popups and
dialogs alongside the matched window. GTK 4 windows exposed with the
`application` role are limited to the matched subtree. A missing, ambiguous,
or unreadable match returns an empty scoped tree with a diagnostic. A
compositor title that decorates the frame name, such as `PlanetScale - Chromium
(Profile 1)` for the frame `PlanetScale - Chromium`, narrows to that frame.

Scope `get_app_state` with `app_name_or_bundle_identifier` or a window target
(`window_id`, `pid`, `app_id`, `wm_class`, `title`). Without one it returns the
whole desktop AT-SPI tree, reports `tree_scoped=false`, and appends a warning to
`message`, which can exhaust a small context window. `app_id` matching is
case-insensitive and accepts a full reverse-DNS desktop ID or its final
dot-separated segment. Exact matches take precedence, ambiguous aliases are
rejected, and an unresolved explicit `app_id` returns an empty scoped tree
rather than falling back to the desktop. An app name selects the application
that has it as a word of its AT-SPI name, then one that has it inside another
word. Only when no application has it do window titles count: the tree then holds
just the windows with that title, and `message` names the application found. A
window whose process owns no AT-SPI application, such as a Flatpak app behind
xdg-dbus-proxy, or that has no pid can be found by a conventional window role
with exactly its title. GTK's `application` role is insufficient for this
cross-process lookup. An explicit untitled window ID has no usable title to
bind to an accessibility subtree and returns an empty scoped tree.
`accessibility_tree_truncated=true`
means the node, depth, read, or time budget stopped traversal with unread
elements left; recover by scoping to a narrower target and raising `max_nodes`
or `max_depth` (hard caps 10000 and 64), not by lowering `max_nodes`. A large
page in the embedded browser can use up the default budget before the
composer. A snapshot stops reading at 10 seconds and returns what it read,
marked truncated. When a result would pass 32,000 bytes, the tree comes back
as its leading nodes plus `accessibility_tree_spill`: a private JSON file
(under `$XDG_RUNTIME_DIR/codex-computer-use-linux/trees`, or `~/.cache`)
holding the whole tree with the same `element_index` values. `get_tree_page`
pages through the same cached tree for hosts that cannot read files. The file
lasts until the next snapshot or until the server exits.


Community click uses the authenticated GNOME virtual pointer, drag uses the
named Codex uinput pointer, and protected scroll and non-Enter key chords use
an authorized RemoteDesktop portal session. These operations also require the
task, window, focus, and lease evidence described in the feature guide. A
missing capability holds the operation; XTEST, `ydotool`, `wtype`, alternate
input transports, and automatic replay are not fallbacks for these paths.
Portal pointer support requires the RemoteDesktop pointer methods, a
monitor-capable ScreenCast source, and matching advertised device types.

labwc window listing uses the Selkies IPC patch's `labwc.sock` when it exists.
The IPC and Wayland sockets must belong to the same compositor. Stock labwc and
other wlroots compositors without a dedicated backend (phoc, river-classic) use
`zwlr_foreign_toplevel_manager_v1` instead, which reports no pids or bounds.
Activation requires a unique app-id/title match. Window IDs include the title,
fit JavaScript integers, and require a fresh list after title changes. Bounds
are omitted until output scaling can be verified.

The i3 backend lists and focuses windows through `i3-msg`, or `swaymsg` when
i3 is not installed, over the i3 or Sway IPC socket. The socket is the first
of `I3SOCK` and `SWAYSOCK` that names a socket file, then the newest i3
socket, then the newest `sway-ipc.*.sock` in `XDG_RUNTIME_DIR`. On Sway it
covers native Wayland and Xwayland windows, with pids from the tree. Sway
reports bounds in layout coordinates; when every active output has the same
scale they are scaled to capture pixels (never below 1, as grim captures)
with edges rounded outward. With mixed scales, or when the outputs cannot be
read, bounds are left out, so window crops and window-relative clicks are
refused. X11
windows keep their X11 id; a native Wayland window gets 2^32 plus its Sway
container id, so the two never collide. On i3, pids come from the optional
`xprop`; without it the window reports no pid, and an element action on it
needs a snapshot taken for that window. A window counts as hidden while it
sits in the scratchpad. Without `i3-msg` or `swaymsg`, or without a reachable
socket, Sway windows come from wlr-foreign-toplevel, with no pids or bounds.

The Wayland RemoteDesktop portal asks for consent on every new process by
default. Set `CODEX_COMPUTER_USE_PERSIST_REMOTE_DESKTOP=1` (standalone alias
`COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP=1`) to request `persist_mode=2` on
`SelectDevices` and reuse the single-use restore token that `Start` returns.
Tokens are stored per device kind, mode `0600`, under
`$XDG_STATE_HOME/codex-computer-use-linux/` or
`~/.local/state/codex-computer-use-linux/`. The first grant still shows the
dialog; later processes restore until the desktop revokes the grant. This needs
RemoteDesktop interface version 2.

Portal packages are needed when your desktop relies on XDG Desktop Portal input
or screenshots:

- KDE Plasma: `xdg-desktop-portal-kde`
- sway/wlroots: `xdg-desktop-portal-wlr`
- Hyprland: `xdg-desktop-portal-hyprland`
- GNOME: usually available by default

`doctor` evaluates pointer and keyboard portal capability independently. A
keyboard-only or pointer-only RemoteDesktop implementation remains useful when
its supported modality is complete, but pointer-only support does not make
keyboard readiness green. The keyboard check is reported as
`portals.remote_desktop_keyboard`. `doctor` does not list `wtype` as an input
backend when keyboard input goes elsewhere: with `*_FORCE_PORTAL_KEYBOARD=1`, or
with `*_FORCE_XDOTOOL_KEYBOARD=1` when `xdotool` and `DISPLAY` are available.

Niri window listing and exact focus prefer `niri msg` and fall back to direct
JSON IPC over the active session socket. The Computer Use backend hydrates
`NIRI_SOCKET` for GUI starts. If it is unset, socket discovery requires a
unique socket matching `WAYLAND_DISPLAY`; ambiguous or stale sockets are
refused. The `niri` binary is optional when the direct socket is reachable.
Portal pointer input on niri maps coordinates with niri's logical output
layout, read the same way, before it falls back to wlr-output-management.
Window positions account for output origin, window offsets and a uniform known
scale. If niri omits a position or output scaling is unknown or mixed, bounds
are absent or keep null coordinates rather than guessing. Listing and exact
focus remain available in those cases; use fresh full-screen screenshot
coordinates for input.

Umbriel window listing and exact focus use the `umbriel` CLI (`umbriel
windows --json`, `umbriel msg window-focus`), which needs `UMBRIEL_SOCKET`. The
backend reads it from the session's environment for GUI starts, or finds
`umbriel-$WAYLAND_DISPLAY.sock` in `XDG_RUNTIME_DIR`. Windows carry pids and
workspaces (Umbriel 1.1 names such as `ws-3` or `eDP-1:ws-3` give the index);
a minimized window or one on a workspace that is not shown is `hidden`. With one
enabled output, bounds are scaled to capture pixels with `umbriel outputs
--json`. With several, bounds are scaled by the greatest output scale while
captures cover every output, through `dms screenshot all` or `grim -`, so
mixed-DPI layouts work too. Without either, the Umbriel portal captures one
output, so where a window sits in the capture is unknown and bounds are left
out; `doctor` warns about that on a multi-output session. Listing and exact
focus still work.

The former `x11-ewmh-computer-use` alternative has been retired. The retained
`computer-use-linux` backend owns generic X11/EWMH support on both official
architectures, so the x86-only duplicate no longer belongs in package builds.

## Verify Readiness

After enabling `computer-use-linux`, rebuilding, and reinstalling ChatGPT
Community, ask Codex:

> Check whether Linux Computer Use is ready

You can also run the backend directly:

```bash
./codex-app/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux doctor
./codex-app/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux setup
./codex-app/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux apps
./codex-app/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux windows
./codex-app/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux screenshot
```

`codex-computer-use-linux --help` lists every command but the `abs-test`
development probe. Every command prints its own help with `-h` or `--help` and
exits without touching the desktop. The whole command line is checked before
anything runs: an unknown command, flag or argument count exits 2. `--` ends
flags, so `state -- -name` reads the app named `-name`. Since the v0.7.45 sync,
`setup --help` no longer runs setup and `setup-window-targeting --help` no
longer installs the extension.

Since the v0.7.46 sync, the `codex-computer-use-cosmic` and
`codex-computer-use-indicator` helpers check their command line the same way.
The backend starts both. The COSMIC helper takes its five commands, and
`activate-window` takes `--window-id ID`. The indicator takes no arguments.
Both print help on `-h` or `--help`, and anything else exits 2 before the
helper connects to the compositor.

`setup-window-targeting` and the `setup_window_targeting` tool install the
Codex GNOME Shell extension and set `requires_shell_reload` when GNOME Shell
must load it again, which takes a log out and back in. While the extension
is enabled, or its state cannot be read, a changed `extension.js` needs one,
and so does a changed `metadata.json` field GNOME Shell acts on, such as
`shell-version`. Since the v0.7.46 sync, a change only
to the display fields `name`, `description`, `url`, `version-name` or
`donations` does not.

Since the v0.7.69 sync, the extension answers its `WindowControl` methods
only for callers of the same user whose executable file name starts with
`codex-computer-use-` (`codex-computer-use-linux`,
`codex-computer-use-indicator`, `codex-computer-use-cosmic`). Other programs
on the session bus, such as `gdbus`, get `AccessDenied`. The recorder of
Record & Replay and Chronicle (`SkyLinuxComputerUseClient`,
`codex-record-replay-linux`) may call only `ListWindows` and
`CaptureScreenshot`. The extension reads
the caller's executable from `/proc/PID/exe` and, where the bus passes a
pidfd, checks that the pid was not reused. This is defense in depth: a process
of the same user can still run or copy an allowed binary, so the Unix account
is the boundary. The doctor's extension probe calls from the backend itself
instead of through `gdbus`. A build that renames its binaries sets the prefix
with `CUL_CALLER_EXECUTABLE_PREFIX` at compile time. The changed
`extension.js` asks for one new login after `setup_window_targeting`. A
backend from before this sync probes through `gdbus`, so with the new
extension loaded its doctor reports the extension as not working; run
`setup_window_targeting` from the new backend if an older one ran it after the
update.

Since the v0.7.47 sync, setup writes the user copy of the extension to
`$XDG_DATA_HOME/gnome-shell/extensions`, where GNOME Shell loads user
extensions, and to `~/.local/share/gnome-shell/extensions` only when
`XDG_DATA_HOME` is unset or empty. Setup checks the loaded extension path and
quarantines a mismatch rather than replacing a different active copy. The backend inherits the launcher's
environment through the host bridge, including `XDG_DATA_HOME`. A bridge that
an earlier launch started keeps that launch's environment.

The Community Computer Use backend does not expose the standalone upstream
`run_shell` tool. The in-app native adapter does not expose it either.

Since the v0.7.51 sync, `codex-computer-use-linux mcp --listen ADDR:PORT`
serves the direct MCP server over streamable HTTP at `/mcp`. The app and its
host bridge do not use it; they start the backend over stdio. The listener
needs a bearer token from the file named by
`CODEX_COMPUTER_USE_MCP_TOKEN_FILE` or from `CODEX_COMPUTER_USE_MCP_TOKEN`.
The standalone `COMPUTER_USE_LINUX_MCP_TOKEN_FILE` and
`COMPUTER_USE_LINUX_MCP_TOKEN` names are aliases, used when the Codex name is
unset. Set one source only. The server removes all four variables after it
reads the token, so its children do not inherit it. The listener accepts only
loopback addresses; remote access needs a TLS reverse proxy. Name proxy
hostnames with `--allowed-host NAME`. A request with an `Origin`
header is refused. Sublime file-reading and staged-file tools are unavailable
over HTTP. Each HTTP session owns its own UI lease. The listener refuses to start while `run_shell` is
enabled, since every HTTP client would get it. Over HTTP, an element call by
`element_index` or selector, and `get_tree_page`, must pass `snapshot_id`,
because several clients can replace the cached tree. Without `--listen` the server opens no socket.

## Enable The In-App UI

Use the optional-feature wizard and enable `computer-use-linux`:

```bash
make setup-native
make install-native
```

Or edit the gitignored feature configuration directly:

```bash
cp -n linux-features/features.example.json linux-features/features.json
# Add "computer-use-linux" to the enabled array, then:
make install-native
```

`make install-native` builds the required `codex-computer-use-linux`,
`codex-computer-use-cosmic` and `codex-computer-use-indicator` release helpers
once before staging the app.
Updater rebuilds consume those retained prebuilt helpers rather than compiling
Rust for every OpenAI package update. To opt out, remove the feature ID and
rebuild/reinstall.

Nix:

```bash
nix run .#codex-desktop-computer-use-ui
```

Combined with a Linux feature output:

```bash
nix run .#codex-desktop-computer-use-ui-remote-mobile-control
```

COSMIC window queries wait for compositor focus state and verify activation.

The v0.7.28 through v0.7.31 sync reports an unavailable window backend accurately,
reuses desktop diagnostics for up to 30 seconds while refreshing accessibility
on every observation, and wakes immediately when short commands exit. Failed
actions and observations invalidate cached readiness; `doctor` always probes.

Community pointer actions use the guarded routes described in the feature
README. Click requires the authenticated GNOME virtual pointer; drag uses the
named Codex uinput pointer; scroll uses a prepared compositor-authorized
pointer session. Each requires an exact already-focused target and a matching
UI lease. Untargeted input, automatic fallback, and replay are disabled.

The standalone backend also contains monitor-layout and uinput geometry
helpers. Those helpers can identify points outside the captured desktop or in
monitor gaps, and reject stale pointer geometry when a replacement fails. Their
presence does not enable standalone's unrestricted X11, ydotool, or uinput
scroll routes in Community.

COSMIC window crops use its window geometry and logical output origins.
Mixed-monitor mapping has fixture coverage; physical mixed-monitor validation
remains pending. GNOME Introspect verifies existing app focus without opening
the overview; the Community input guards still apply.

## Manual tree scoping regression

The tree scoping regression checks that `get_app_state` returns only the app or
window it was asked for. It runs GTK 4 apps in its own Xvfb display and private
D-Bus session, and requires Python 3 with GTK 4 PyGObject, Xvfb, openbox, wmctrl,
at-spi2-core and dbus-run-session.

```bash
cargo build --locked -p codex-computer-use-linux
/usr/bin/python3 computer-use-linux/scripts/tree_scope_test.py \
  target/debug/codex-computer-use-linux
```

This is a manual check; the script is not run by the default CI jobs.
