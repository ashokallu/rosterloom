# Composer Stats Bar

Shows a quiet four-cell usage rail under the agent-thread composer —
CACHE, TOKENS (uncached/cached/out), EXECUTION (tools/calls/requests),
and PACE (tok/s with a live dot).
Context remains in the upstream composer rather than duplicating it here. The rail sits in a bordered pill
sharing the composer's outline token, echoing the council container.
Hovering the rail reveals a thread-totals card below it.

Use **Settings → General → Composer stats** to show or hide the
**Performance metrics** rail and the collapsed **ACP Agents** status badges separately.
The same checkboxes are available under **Composer stats** in the expanded
ACP council, including in Workbench.
Both settings default to off and persist across reloads. Council and Workbench
controls remain available with the badges hidden.

There is no meter line and no crown bar. A degrading state colours the
**value** it concerns — the cache share — because a
thin line running across the pill duplicates information the value already
carries and reads as decoration. Stale/expired cache colours the share and its label.

The rail shows the current (or most recent) turn's live totals — the
message in progress — not cumulative session numbers. Before the first
model response completes it shows `—` placeholders; numbers arrive live
from the existing app-server connection — no new requests, processes, or
config. Only genuinely degrading states take color: stale/expired cache.
A first request's `cold` cache stays neutral.

Each cell means one thing:

- **TOKENS UNCACHED** is the input processed without a cache hit across the
  turn's requests.
- **TOKENS CACHED** is the cached input across those same requests. Both input
  counts show `—` when a request lacks a usable cache breakdown.
- **TOKENS OUT** is the output generated across those same requests.
- **CACHE** is that latest request's `cachedInputTokens ÷ inputTokens`.
- Usage follows the app-server turn ID. Steering applied to that ID contributes
  to the same totals. A queued message that starts a new turn gets new totals.
  A missing turn total shows `—`. Chat totals are available separately under
  **Observed thread totals**.

Data sources (all already flowing in the app):

- `turn/started` — opens a fresh per-turn scope (`turn.id`), resetting the
  turn's counters so the bar tracks the new message from zero.
- `thread/tokenUsage/updated` — per-request (`last`) token breakdowns plus
  the model context window. Each request updates its turn's running totals,
  so multi-request turns update live. An observed active turn keeps the latest
  measured cache percentage, with `warm` or `cold` describing its hit rate,
  regardless of how long the turn runs. After completion, the latest request's
  observation ages from the turn's completion: `stale` past 30 minutes and
  `expired` past 24 hours.
  These labels describe the observation's age, not verified provider eviction.
  The bar retains the latest measured completed turn for up to 100
  conversations locally and restores it after a restart. Observations
  older than 30 days are skipped. When no full turn was observed, the bar
  restores the latest reported usage for the thread. It labels the figures
  `THREAD TOKENS`, or `LAST REQUEST` if that is all the host reported.
  `history` marks a known past request's cache hit rate with unknown age.
  Execution and pace require measured turn data. `stale` and `expired` show
  `—` for cache.
- `item/started` and `item/completed` — matching item IDs use reported
  durations or start/end timestamps, including dynamic tools that carry no
  duration field. Missing timestamps use locally observed start/end times.
  A complete server timestamp pair takes precedence over the process duration:
  EXECUTION measures the whole tool lifecycle, including wait and transport time.
  Active tools accumulate live elapsed time, including image views and explicit
  sleeps. Local replay without a server pair keeps the reported duration.
  Duplicate completions are ignored. A completed item with both lifecycle
  timestamps can supply its timing even if the start event was absent. Other
  calls use the available duration fallback. When timing covers only some calls,
  the bar labels the measured subtotal **TIMED** and the tooltip shows the
  coverage. Tool totals sum execution time; overlapping tool
  intervals are counted only once when calculating Pace. Unlocated durations
  remain in TOOLS but are not subtracted from Pace.
  The app-server can also report duration as a
  Rust struct, `duration: {secs, nanos}`, not as a millisecond field;
  reading `durationMs` matches nothing on the wire, so the reader accepts
  the struct first and keeps the plain field only for older fixtures.
  `agentMessage` durations are excluded from tool time, and the durations
  are attributed to the turn scope.
- `turn/completed` — closes the scope even when timing is unavailable, and records the turn's
  server-measured `durationMs`. Tok/s is the turn's generated output over
  its own span minus bounded tool-only intervals, finalized in either arrival
  order. The numerator is the turn's summed output, not the final request's;
  a turn that makes several requests generates on each of them.

EXECUTION keeps one compact line inside its column at desktop widths:

- **TOOLS / CALLS**: summed tool lifecycle time and the current turn's observed
  tool calls, including active calls. Code-mode nested operations are not separate
  calls unless the app-server emits separate items. Calls without timing still
  count; duplicate starts/completions do not. An unfinished call ticks only
  while its turn is the current one and this renderer saw `turn/started`; a
  replayed or abandoned call has no known end and stays untimed rather than
  growing with wall-clock time. A completion without a turn id closes the open
  call with that id.
- **REQUESTS**: the current turn's observed model requests with usage, not
  reasoning items or hidden thinking steps. Estimated LLM time is not displayed.
  The hover details retain TURNS: observed usage-bearing turn IDs in bounded
  renderer history, not the complete persisted conversation count. Its tooltip
  states that limitation. Narrow screens wrap whole metric groups without
  separating a value from its label.

Different harnesses define turns and steps differently; these figures alone
are not a model-intelligence score. No historical rollout is scanned and no
extra provider or app-server request is made to populate this rail.

Pace estimates reported turn output per second (prefixed `~`). It sums
`tokenUsage.last.outputTokens` across observed usage notifications for the
turn. That field already includes reasoning. `reasoningOutputTokens` is a
breakdown and is never added again. Pace is scoped to the displayed turn,
with no per-model samples or averaging across turns.

Live Pace uses elapsed time through the latest usage notification. Completed
Pace uses the server-reported turn duration. Both subtract timed tool-only
intervals clipped to their respective windows. Observed
reasoning/message/plan activity is joined to its usage notification as a model
window. Any connected tool interval overlapping that window is retained in
full: a background call is not a model blocker, and its blocked portion is not
guessed. Queueing, host work, prompt processing, idle gaps and unlocated tool
durations can remain in the denominator. Usage notifications carry no
decode timestamps, so neither rate measures provider decode speed or time
to first token. The live estimate requires a known start and at least one
second after tool subtraction. Missing output counts on observed samples
leave Pace blank. Notifications missed before the renderer attached cannot
be reconstructed. Server turn timestamps take precedence over local receipt
time, and completed windows remain bounded when tool evidence arrives late.
Duplicate turn starts preserve accounting. A new turn clears the old rate.

Optional `webview-asset` descriptors patch the content-addressed Rspack
notification bundle (`webview/assets/async/<id>.<hash>.js`). Five tap
`turn/started`, `thread/tokenUsage/updated`, `item/started`, `item/completed`,
and `turn/completed` in the renderer's notification router, before its optional
manager lookup. Signed builds run thread managers in the app-server host, so
the manager class bundled with the renderer never receives these events. If a
bundle has that class but no recognized router, the taps are skipped with a
warning instead of landing in unreachable code.

The host also withholds `item/completed` from window notifications. A sixth
descriptor reads completion times from three streams the renderer already
receives, and adds no subscription:

- lifecycle events, which omit successful shell commands;
- the open transcript's turn details, which carry per-item times without item
  bodies while the turn runs;
- the completed-turn event, which omits most tool output and covers threads
  that are not open.

Per-item times only close calls this renderer saw start, so drafts, other
threads and replayed history add nothing. Deliveries on several streams count
once by item ID. Handlers copy IDs, times and counts, never output. A command
in a thread that is not open stays untimed until its turn completes.

Each patch leaves upstream logic unchanged, warns on drift, and applies only on
an exactly-one match.

Display rules:

- One compact four-column rail, keeping all headings on one row. Value/unit
  pairs can wrap within their column in narrow windows. Updated at most twice
  per second; render-only, `role="status"`.
  Turn boundaries repaint immediately; tool completions ride the throttle.
- Attach converges on every view: a bar is kept under each resolved
  composer root (hidden roots hide their bar with them), via a mutation
  observer (children and attributes), self-healing render, a 2s heartbeat,
  and history hooks covering SPA navigations, render wipes, and idle
  threads with no notifications.
- The bar is hidden on Dot pages. The desktop shell's active memory-history
  route is used when available, with the browser path as a fallback.
- Multi-thread: each bar is bound to its own composer's conversation —
  `data-conversation-id` / `data-above-composer-conversation-id` on or near
  the root first, then the `/local/:conversationId` route. A composer with
  neither (new-thread and non-thread surfaces) shows honest placeholders;
  one thread never shows another's numbers. Revisiting a thread restores
  its most recent turn's frozen numbers.
- Plain chat surfaces have no harness telemetry, so the bar stays thread-only.

Enable it in `linux-features/features.json`:

```json
{
  "enabled": ["composer-stats-bar"]
}
```

Then rebuild. First live acceptance is the subscription receipt: with the
feature enabled, the renderer console must log
`[codex-linux-stats-bar] receiving thread/tokenUsage/updated` during any
agent turn.

Slice 2 (not in this feature): TTFT average. It needs new timing
collection and must not be promised by this bar. Tokens/second for the
latest message is covered above; per-thread averages are not retained.

## Rendering cost

The rail is mounted next to the composer in every agent thread, so its
update path also runs on long transcripts.

- The document-wide `MutationObserver` ignores changes made inside the rail
  and writes to its diagnostic badge. It checks for a pending refresh before
  walking mutation targets. A refresh discovers composers once.
- Repainting unchanged values leaves rail text and attributes alone.
- Diagnostics are opt-in. The diagnostic badge counts bars without their
  `hidden` property set, avoiding a geometry read and synchronous layout.

Measured on a VirtualBox guest without accelerated 3D, in a thread whose
transcript rendered ~12k DOM nodes: the idle mutation rate fell from ~253
mutations/s to 0, and the GPU process `VizCompositor` thread fell from
~48-52% of one core to ~32% while scrolling.

## Debugging

The runtime ships a hidden diagnostic badge for future attach/binding
investigations. It renders nothing until the `codex-linux-stats-bar-debug`
`localStorage` flag is set (DevTools console:
`localStorage.setItem("codex-linux-stats-bar-debug", "1")`, then navigate
or wait ≤2s; `removeItem` hides it again):

```text
stats roots=N bars=M vis=K thr=<id|-> dom=<csv|->
```

- `roots` counts resolved composer roots, `bars` counts live bars in the
  document, `vis` counts bars with a nonzero rect — a missing bar vs a
  clipped one.
- `thr` shows the routed `/local/` thread id suffix; `dom` shows
  comma-joined per-root DOM conversation id suffixes (first four roots) —
  which binding source each bar resolves through.
- Renderer console receipts: `attached under composer` (first attach),
  `receiving thread/tokenUsage/updated` (first live usage), and
  `boot failed` with the error.

## Testing

```bash
node --test linux-features/composer-stats-bar/test.js
```

## Known risks

- Turn/item subscription anchors follow minified upstream contracts. If the
  composer bundle changes shape, the descriptors warn and leave it unchanged
  rather than guessing.
- Live subscription receipt is proven only by an official-bundle build with
  this feature alone, plus observing a real agent turn.
