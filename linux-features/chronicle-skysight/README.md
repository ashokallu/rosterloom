# Chronicle / Skysight Activity Memory

Opt-in Linux activity memory for recent desktop context. This feature is usable
without Record & Replay and never starts continuous capture merely because it
is installed or queried.

Record & Replay requires this feature and adds the bounded demo-to-skill
workflow on top. Enabling Record & Replay therefore enables Chronicle /
Skysight automatically; disabling Chronicle / Skysight also disables Record &
Replay through the feature dependency contract.

The standalone bundled plugin uses the upstream `computer-history` plugin ID,
keeps the user-facing name **Chronicle / Skysight**, runs
`codex-record-replay-linux skysight mcp`, and exposes only Skysight
activity-memory tools. It does not register the Record & Replay composer
plugin, recording HUD, bundle compiler, or skill import tools.

The feature also enables the existing `computerHistory` bundled-plugin
descriptor on Linux. The official materializer then owns the temporary
marketplace snapshot, plugin versioning, and normal install path.

See [Linux Chronicle / Skysight](../../docs/linux-chronicle-skysight.md) for the
capture lifecycle, privacy boundaries, runtime paths, and OCR configuration.

## How it is wired

The main-process patch points the upstream Chronicle recorder controller at the
Linux `codex-record-replay-linux skysight` backend while leaving the macOS-only
Chronicle settings service gated. It also adds a module-scope bridge registry
(`chronicle-permissions`, sidecar state, and the
`linux-record-replay-skysight-*` controls). The desktop main process no longer
serves `vscode://codex/<method>` fetches, so each registry method is registered
on the shared Linux host request bridge in the signed window message handler: a
`codex-linux-host-request` message for `vscode://codex/<bridge method>` is
answered with a `codex-linux-host-response` through the signed reply sender.
Unregistered methods are refused. Record & Replay registers its own methods in
the same registry.

## Tray controls

The native Linux tray menu gets a **Skysight** submenu above **New Chat**, with
or without the Tray Usage feature. It shows the state read from
`skysight status`, a read-only **Capturing** checkmark, the current summary
agent setting, and **Start**, **Pause**, **Resume** and **Stop**.

- State is polled every five seconds and checked again before an action is sent.
- **Start** passes no source, owner or summary-agent flag, so the owner's
  existing summary-agent setting applies. If that setting is on, starting from
  the tray starts a daemon that runs the summary agent.
- Pause, Resume and Stop are offered only for a `manual-continuous` session
  whose source is `cli`, `chronicle-desktop` or `chronicle-tray`. Sessions
  owned by a recording or started elsewhere are shown but locked.
- Failed or unconfirmed actions appear in the submenu and in a `WARN` log line
  without backend messages or paths.

The backend checks manual ownership under its lifecycle lock before applying
Pause, Resume or Stop. If a recording takes ownership before the command runs,
the backend refuses the action and preserves the recording.

## Catalog subfeatures

The community feature catalog lists these user-facing capabilities separately:

- **Chronicle controls** (`chronicle-controls`): Provide Chronicle activity-capture controls; capture still requires runtime opt-in.
- **Skysight MCP** (`skysight-mcp`): Ship the standalone activity-memory MCP plugin for querying captured desktop context.

These declarations use `enabledWhen: "parent"`: all are included whenever this
feature is built. They add no independent configuration switches and do not
report runtime activation, permissions, external dependencies or backend health.
