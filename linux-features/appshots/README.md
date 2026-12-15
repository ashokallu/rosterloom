# Linux AppShots

For current rspack/SWC builds, the Linux capture branches attach to the native
AppShots service after its abort guard, using that service's origin and window
manager. Retired host RPC handlers are not recreated.

`linux-features/appshots` exposes the upstream AppShots composer entry on
Linux. It attaches a selected window screenshot plus best-effort AT-SPI text to
the composer.

This feature is disabled by default. Enable it before building:

```json
{
  "enabled": [
    "appshots"
  ]
}
```

The feature is self-contained. It patches the optional AppShots webview
availability gate and the Electron main-process `appshotCapture` service, which
upstream builds only for macOS and Windows. On Linux the frontmost-window and
capture methods route to the feature helper. Capture updates go back to the
renderer through the service's `onUpdate` RPC callback, which the helper
retains (`dup()`) until the capture completes, fails, or the service is
disposed. The availability contract supports
the current single owner and the older paired owners; Linux can become eligible
without depending on the macOS/Windows rollout flag while managed host
`allowAppshots: false` still disables capture. Non-Linux rollout and Windows
capture-support checks remain unchanged.

The feature also adds a separate **Attach current ChatGPT Community window**
menu action. The ordinary AppShot menu action continues to target the previously
active external window. The current-window action is only a request: the main
process independently requires the exact Community process window to remain
focused, visible, mapped, and bounded before and after capture. It never focuses
another window and never acquires a native Computer Use lease. The Linux
feature supplies a settings page for the upstream AppShots shortcut service,
whose current settings route otherwise renders no content. A shortcut is off
by default; saving or clearing one explicitly asks that service to change it,
and the page reports its returned registration state or error. GNOME capture
also uses a private `computer-use-linux` transaction command; other backends
retain the feature-local capture path.

The ChatGPT composer and the Codex composer build separate context menus, and
only the ChatGPT composer received the current-window action. The Codex
composer owns its own AppShot entry, and upstream keeps that entry disabled
until its frontmost-window query resolves. Linux never resolves that query, so
the Codex composer action stayed greyed out. The feature now gives the Codex
composer the same current-window target when no external window was resolved,
so its own **Attach** entry captures the Community window instead of remaining
disabled. A resolved external window still wins, the entry stays disabled
while the query is loading, and the entry keeps its upstream menu key.

For window metadata and AT-SPI text, the feature shells out to the bundled
Linux Computer Use backend's existing `windows` and `state` commands. On GNOME,
the private `appshot-capture` command validates the exact selected and return
windows, acquires the native screenshot-capture lease, monitors for human
takeover, focuses and captures through the authenticated GNOME extension,
restores the exact return window, then releases the lease. If takeover is
detected through an unexpected focus change, it cancels the capture and does
not reclaim focus. AppShot pointer activity is observation-only: the composer
click that requested the capture and later pointer motion never create the
agent-input human-control pause or summon its native Resume notification. This
exemption is bound to the private `appshot_capture` native purpose emitted only
by the direct AppShot transaction. Its CLI entry authenticates the exact
same-uid ChatGPT Community main process as its direct parent, requires both the
helper and parent to come from the same root-owned immutable package tree, and
only then acquires that purpose; the public Computer Use
`screenshot_capture` purpose retains normal takeover protection. The extension
refreshes pointer and focus state at lease acquisition. AppShot can proceed
while the pointer moves and still cancels on unexpected window focus changes.

If Computer Use is paused, AppShots waits briefly for its owning backend to
consume a native Resume decision before retrying the lease. Without a Resume
decision, the pause remains in effect and the capture reports that it could
not proceed.

For X11 and i3, AppShots first asks ImageMagick `import` to capture the selected
X11 window directly. That image uses its own bounds, including outside the
primary root-screenshot bounds. If direct capture is unavailable, other
supported backends use a desktop screenshot CLI such as `grim`, `spectacle`,
`gnome-screenshot`, `maim`, `scrot`, or ImageMagick `import`, then crop to the
focused window bounds.

Screenshot and accessibility collection start together. The screenshot update
is emitted as soon as capture completes, before bounded accessibility fallback
collection, so the visible attachment is not blocked behind failed AT-SPI
app-name candidates. Completion still waits for the bounded AX result, and
failure paths retain exact private-directory cleanup.

Accessibility checks only the deduplicated bundle identifier, app ID and
window class. Those exact candidates run concurrently with a 1.5-second
per-process ceiling, so completion no longer waits through sequential title or
generic Electron fallbacks. The first successful candidate in exact priority
order supplies AX text; otherwise the screenshot still completes with bounded
diagnostic text.

The main process emits a secret-safe lifecycle trace to its supervised stdout
and atomically mirrors only the allowlisted metadata into a mode-`0600`,
64-event/15-minute ring below `CODEX_LINUX_APP_STATE_DIR/appshots/`.
It contains only closed event codes and allowlisted source/program,
boolean/count, and bounded dimension fields. It never records titles, paths,
prompts, request IDs, bundle identifiers, screenshot data, raw errors, or
stderr. This keeps future capture regressions diagnosable without exposing user
content. The metadata ring is removed on normal app exit. Raw error objects are
not also sent through `console.warn`.

Privacy and correctness constraints:

- The feature may briefly create a full-screen temporary screenshot before
  cropping it to the focused window. GNOME performs that operation inside the
  protected native focus-capture-restore transaction described above.
- Opening the composer menu focuses ChatGPT. On Hyprland, the feature offers a
  generic window attachment and opens an installed Hyprland share picker after
  the user activates it. It prefers `hyprland-preview-share-picker`, falls back
  to `hyprland-share-picker`, and accepts an explicit executable through
  `CODEX_LINUX_APPSHOT_PICKER`; these use the picker protocol shipped by
  `xdg-desktop-portal-hyprland`. The preview picker is a Wayland layer-shell
  overlay rather than a tiled Hyprland client. For that preview picker only,
  AppShots opens its window page using a temporary derived config, preserving
  and never modifying the user's picker config. Legacy and explicitly supplied
  custom pickers receive no preview-only command-line arguments and retain
  their own default page. AppShots also forces the picker to use native GTK and
  Qt Wayland backends so a launcher-level X11 compatibility setting cannot turn
  that layer-shell overlay into a tiled XWayland client. Because ordinary
  screenshot CLIs can only read the visible
  workspace, the selected window is activated briefly. Its identity, focus,
  visibility, and stable bounds are verified before and after pixel capture,
  and ChatGPT restoration is verified before any attachment is delivered. The
  feature resolves the active Hyprland instance from the runtime directory when
  the Electron environment does not inherit `HYPRLAND_INSTANCE_SIGNATURE`. On
  EWMH-compatible X11 window managers, the feature selects the topmost external
  window in stacking order. The GNOME Shell extension preserves Mutter's
  bottom-to-top actor order so AppShots can recover the highest stacked
  eligible external window after the composer takes focus. X11 and i3 captures
  also activate and verify the target and restore focus before delivery. If
  verification or restoration fails, no attachment is delivered. These paths
  skip ChatGPT and desktop portal windows.
- The backend answers on Sway as well as i3. Windows are focused by their
  decimal X11 id, or by `con_id` for a native Wayland window, through `i3-msg`,
  or `swaymsg` when i3 is not installed, on the IPC socket the backend uses. On
  Sway the target is the topmost external window in Xwayland stacking order,
  which lists only Xwayland windows; while a native Wayland window is open
  besides ChatGPT, no target is offered.
  Other backends fail closed when they cannot provide a safe target.
- Community and portal exclusion uses process identity and application IDs or
  window classes, never window titles. A terminal working in
  `codex-desktop-linux`, or a browser tab mentioning ChatGPT Community, remains
  an external capture target.
- Capture fails closed when no selected window or usable bounds are available.
- Capture fails closed when no screenshot tool is available or the crop does not
  intersect the captured image. The portal picker also exposes Output and
  Region pages, but this window-attachment integration accepts only an explicit
  Window selection and fails closed for the other result types.
- Window pixels and best-effort accessibility text are collected concurrently.
  ChatGPT is restored as soon as both inputs have been acquired, before the PNG
  and metadata are sent back to the composer. Capture transactions are
  serialized so two requests cannot race compositor focus or exchange targets.
- AppShots shortcuts are off by default on Linux. The Appshots settings page
  can register an optional shortcut through the existing host service; a
  failure to register is shown and does not silently select another shortcut.
- Saving a chat shortcut does not add a Dot shortcut on Linux, although upstream
  does so on other platforms. A previously saved Dot shortcut is still restored.
- Previously saved `Alt + Alt` and `Shift + Shift` choices are backed by a feature-local
  `bare-modifier-monitor` helper staged into `resources/native/`. It requires
  the left and right modifier keycodes, so tapping only one physical modifier
  twice does not trigger AppShots. It reads one root XInput2 event stream and
  stops that listener when its Electron parent exits. It uses `xinput` and
  `xmodmap`, so it is expected to work on X11 sessions and fail closed elsewhere.
- On Wayland, the feature stages an Electron args hook that enables
  `GlobalShortcutsPortal`; X11-only bare-modifier shortcuts still fail closed.

Run the feature self-test:

```bash
node --test linux-features/appshots/test.js
```

To test in the app, enable the feature, rebuild the dev app, open a chat, open
the composer attachment/context menu, and use the AppShot entry.
