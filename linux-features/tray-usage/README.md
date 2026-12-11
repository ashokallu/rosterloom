# Tray Usage

This optional feature shows the same rate-limit windows already used by the
profile menu and exposes the existing running-task count through the Linux
system tray. It does not make a second request or move account credentials into
the Electron main process: the renderer's existing tray-thread snapshot already
carries both surfaces and reaches the native tray manager through its
`setThreads` update.

On Linux, the tray menu includes a disabled `Codex: N active task(s)` row, the
tooltip repeats that count where the desktop exposes it, the existing Running
menu remains the detailed task view. The official live `setBadgeCount` handler
entry remains the sole owner of
the upstream unread count on non-Linux platforms. On Linux, each live
tray-thread snapshot is the sole badge writer and reconciles
`app.setBadgeCount` from the exact `runningThreads` length, including the
initial and final zero states. This avoids a race between unread and active
counts and produces the intended `0 -> N -> 0` lifecycle. The feature also
rewrites the packaged Electron `desktopName` from the signed upstream
`chatgpt.desktop` identity to the installed `codex-desktop.desktop` identity.
Electron associates Linux badges with that exact desktop filename; the patch
fails closed if upstream supplies an unexpected identity. The numeric launcher
badge remains available only where the launcher implements the LauncherEntry
D-Bus API; the tooltip and menu are the portable count proof. The first state
is a silent baseline. A later count increase creates one silent generic native
notification only when no Community window is focused. The notification never
contains task titles, paths, prompts, or responses, and clicking it opens the
app. It uses normal Linux urgency and ordinary expiry, and delivery is recorded
only after Electron emits the notification `show` event. At most one pending
notification object is retained and replaced. Count decreases do not create
activity notifications; they withdraw any retained activity notification so a
desktop shell cannot retain its notification count after the active-task badge
has returned to zero.

Enable it by copying `linux-features/features.example.json` to
`linux-features/features.json` and adding the feature id:

```json
{
  "enabled": [
    "tray-usage"
  ]
}
```

Then rerun `./install.sh` or the native package build flow. Fully quit every
ChatGPT Community process before launching the rebuilt app. Depending on the
desktop shell, open the tray menu with the tray icon's context-menu click
(usually right-click on Linux); a normal left click still opens the app.

The usage labels are read-only and can be absent while usage data is loading or when
the account has no rate-limit windows. They refresh whenever the app's existing
usage state refreshes. Multiple windows (for example, five-hour and weekly)
are shown separately with their reset time when available. Upstream 26.1201
removed the usage section from the tray menu, so on those builds the tray-usage
main-process patch adds only the active-task count row.

## Known risks

The patches target minified upstream Electron contracts and are intentionally
optional. If the usage gate, tray update handler, or renderer badge handler
changes, the relevant descriptor leaves the bundle unchanged and records
optional drift rather than guessing at a new location.

## Testing

```bash
node --test linux-features/tray-usage/test.js
```
