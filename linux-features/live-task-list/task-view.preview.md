# Live Task List — source-bound preview packet for Main

Main owns browser rendering and the owner's layout approval. This packet is
the exact source contract for the visible task view. Do not approve layout
from this text alone; render it and obtain the owner's approval.

## Source

- Factory: `linux-features/live-task-list/task-view.js` → `taskListViewFactory()`
  returns `renderTaskList(mount, view)`. The factory is self-contained and
  serialized via `toString()`, so it must stay free of imports, `eval`,
  and raw HTML parsing. It builds DOM only with `createElement` and
  `textNode`; task text and IDs are never parsed as HTML.
- Statuses: `pending`, `in_progress`, `blocked`, `completed`, `cancelled`
  (display labels: Pending, In progress, Blocked, Completed, Cancelled).
  Colors are display-only: pending/cancelled CanvasText, in_progress
  Highlight, blocked #b45309, completed #13743c.
- Bounds: the controller displays up to 512 rows and labels a longer list as
  partial. Internal row and snapshot identifiers are not shown in the Tasks panel.

## Host route (implemented; wired by `main-bridge.js`)

- `linux-features/live-task-list/main-bridge.js` (descriptor
  `live-task-list-main-bridge`, 20763, main-bundle) appends the loader and
  registers `linux-live-task-list-read` / `linux-live-task-list-status`.
  The fetch handler forwards the per-request `owner` (which owns the
  app-server registry) to the route global, which resolves the current
  local connection as `owner.appServerConnectionRegistry.getMaybeConnection("local")`.
  The older handler-map fallback has no explicit owner parameter, so the
  view (`read`) declines explicitly there (`handler-map fallback is
  unsupported`); the view requires the fetch route. The `status` entry
  needs no owner and still serves via the handler map.
- Loader imports staged `host-desktop.js` → `installTaskListHost` and
  installs `globalThis.__codexLinuxLiveTaskListIngressV1`; `readSnapshot`
  takes the explicit per-request `connection` (fallback: `getConnection()`).
- `readSnapshot({ threadId, offset?, limit? })` validates the narrow root
  shape (`parentThreadId: null`, `sessionId === id`, `source: "vscode"`)
  through that connection's `readThread(threadId, { includeTurns: false })`,
  reads only that root's list with a synchronous lifetime assert
  (connection liveness + account stability), and never writes. Foreign or
  non-root threads throw `{ code: "unsupported_origin" }`; the renderer
  must show the error, never an empty list.
- State root defaults to `$XDG_STATE_HOME/codex-desktop/live-task-list`
  (or `~/.local/state/...`), mirroring the ACP child-task root. No new
  mandatory config gate was introduced.
- The model tool route is enabled under feature enablement plus the
  authenticated origin (like the integrated-terminal route); no
  task-list-specific managed restriction is enforced by an existing
  Desktop surface. The view snapshot is usable on the same boundary.

## Data

```json
{
  "generation": "<32-hex or null>",
  "revision": 0,
  "complete": true,
  "nextOffset": null,
  "items": [{ "id": "<32-hex>", "text": "...", "status": "pending" }]
}
```

- The renderer controller reads host pages from offset zero and checks that
  generation and revision remain consistent across them. A changed snapshot
  is retried once; a second change is reported instead of joining mismatched
  pages. A remaining cursor marks the displayed list partial.
- Views of the same chat (the Tasks panel and any Workbench tab) share one host
  controller and snapshot. Task-list notifications and window focus refresh that
  snapshot; the last view's cleanup unsubscribes and releases the controller.

## Integration

1. Patches are registered via `patch.js` and staged resources are declared in
   `feature.json`.
2. The loader installs eagerly at startup (`main-bridge.js` `void load()`, `uninstall()` on shutdown).
   The MCP route stays `mcp_peer_unverified`. The ACP assignment transport has
   its own verifier-gated path (`host-assignment-transport.js` /
   `host-assignment-peer.mjs` in `linux-features/acp-task-ui/`).
3. The task-list renderer adds the notification tap and the Tasks-panel header
   control, and reads via `linux-live-task-list-read`. Chat tool-call
   presentation stays upstream. Source-bound preview and installed runtime
   verification are separate evidence.

## Non-goals

- The view does not edit, reorder, or verify completion. Completion is the
  caller's report, not independent verification.
- Upstream `update_plan` remains distinct; this view never replaces it and
  never overrides an explicit upstream off setting.
