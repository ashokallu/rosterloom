# Linux performance workarounds

Disabled-by-default renderer workarounds for machines where sidebar scrolling,
app-shell tab layout, or streaming Markdown animations regress. Enable only after a
measured problem on the official Linux runtime.

The current tab workaround follows the redesigned app-shell tab owner and
disables only its layout animation by replacing the owner's `animateLayout`
expression with `false`. Its semantic matcher requires exactly one coherent
owner correlating `animateLayout` and `animateExit` with the tab's
workspace-home state, `closeButtonTabIndex: -1`, its controller,
`dragActivator: "tab"`, and the same tab object. Missing, duplicate, mixed,
partial, or drifted owners fail closed and remain byte-identical.

The official webview is an rspack build, so the workarounds select their
targets by content rather than by chunk name. The sidebar and tab workarounds
each require exactly one coherent owner among the script chunks. rspack copies
the streaming Markdown CSS module into every async stylesheet of the chunk
groups that use it; the Markdown workaround therefore rewrites every copy of
the fade rules, and leaves all stylesheets untouched if any copy has drifted.

The sidebar scroll workaround also reserves the scrollbar gutter of the nav
scroll container with `scrollbar-gutter: stable`. Upstream leaves the gutter
on `auto`, so a scrollbar that appears or disappears changes the content
width, which re-wraps the nav titles, which changes the content height, which
brings the scrollbar back. That loop ran at roughly 12Hz and slid the whole
nav column sideways. Reserving the gutter keeps the content width constant,
so the column can no longer reflow itself.

The backdrop blur workaround removes blur functions and the signed webview’s
dedicated blur variables from backdrop filters while retaining unrelated
effects. In the [earlier chat-window measurement](../../docs/linux-desktop-rendering-performance.md),
the composer had a computed `blur(12px)` backdrop. Disabling all backdrop
filters reduced compositor CPU from 89.8% to 19.2% of one core and increased
the frame rate from 10.7 to 52.6 fps on that unaccelerated guest. Check computed
styles on the affected surface when diagnosing a new slowdown. The stylesheet
rewrite is idempotent.

The integrated browser hosts a live page in its own Electron `<webview>`, so
the app’s own stylesheets are not the only source of backdrop blurs: the
page itself brings its own. That page is a separate document, and the
stylesheet rewrite above cannot reach it. The browser page preload is the
only code that runs inside that document, so the `browser-page-performance`
patch appends a small installer to it. The installer adds a stylesheet that
disables the guest page's backdrop filters. The page retains control of its
animation, transition and scroll behavior, including timing that its scripts
rely on. The patch checks the preload identity and installs one stylesheet
per document.

`browser-runtime-snapshots` skips identical ordinary-browse snapshots on the
same guest connection. It sends the first snapshot for each connection and
forwards changes, annotation commands, and runtime messages during capture.
`browser-annotation-surface-observer` defers the document-wide surface cleanup
observer until a page registers a surface and disconnects it when the last
surface is removed. The site annotation API and feature discovery keep their
upstream lifecycle.

`browser-annotation-mutation-scans` visits the outermost connected additions
in each annotation observer delivery. It uses each node's current DOM parent
after moves. Attribute records and additions in separate shadow trees keep
their own processing.

`browser-software-compositing-status` exposes a read-only synchronous IPC check
(`codex_desktop:linux-browser-software-compositing`) on attached Workbench
browser guest `webContents`, reporting whether Chromium's `gpu_compositing`
feature status is non-`"enabled*"` (or `--disable-gpu` /
`--disable-gpu-compositing` is active). `browser-software-redraw-guard` queries
that check in `browser-page-preload.js`. If Chromium's status is still unknown,
the preload retries for a bounded interval while the guest is visible and
tries again when it becomes visible. A hardware-compositing reply leaves the
guard inactive.

The guard pauses unattended muted, looping, or autoplaying
`<video>` and infinite CSS/Web animations on ordinary time-based timelines.
A two-second sweep of the visible guest catches script-created animations
and rechecks ongoing video whose playback properties changed without an event.
The guard preserves intentional playback, `<audio>`, live `srcObject` streams,
and scroll-driven animations. Muting a watched video through its controls
keeps it playing. Finite CSS animations identified as decorative by
`aria-hidden` can also be paused after three consecutive starts no more than
2.5 seconds apart. This rule skips controls, live regions and recent input or
scrolling. The guard leaves other finite animations and transitions, page
scripts, and `requestAnimationFrame` scheduling alone. The sweep stops when the
guest is hidden. The build adds the guard only when the main-process status
check is present, because a synchronous query without a reply could stall
every page load.

The guard also covers open shadow roots. It finds them from trusted input and
from a bounded walk on the same two-second sweep, so a large page can take
several sweeps to cover, and it watches at most 1,000 roots at once. Closed
shadow roots are left alone. Trusted input authorizes one video at a time.
A Play control can identify its video through `aria-controls` references
that resolve to a single video or through the nearest unambiguous local
player container. A section or article supports direct sibling pairing.
With focus on the page body, the unmodified **K** or media Play shortcut can
start the guest's only video when it is visible. A mute or volume shortcut
can keep a single visible, already audible video playing as it goes silent.
That permission applies to the current playback and expires on a new play
event. An authorized paused video has up to 1.5 seconds to begin playback.

`hidden-secondary-pane` fixes the collapsed workspace secondary-pane visibility
predicate when `retain` is `false` so hiding tabs hides (`display: none`) and
unmounts the collapsed secondary body instead of leaving it mounted inside a
zero-width aside while preserving the tab store for prompt reopening.

The backdrop blur sweep also covers the blur variables that the browser
window type, the modal surfaces and the image viewer declare in custom
properties. Those declarations never name `blur(` in a backdrop filter, so
they used to survive the sweep and still blurred on the CPU.

The attachment editor hides the native pointer while a brush tool is active
and draws its own brush ring instead. That ring is a 4x4 px DOM node the
editor repositions on every `pointermove`, so hovering with a brush tool
produces one composited frame per pointer event. On Linux that frame is
expensive, because the editor surface fills the whole window and the
compositor blits that window per frame in software. The measured cost is
proportional to the window area — 2.73 s of GPU-process CPU per 100
`pointermove` events in a 3774x2051 window versus 0.45 s in a 1400x900
window — which saturates the compositor and delays input delivery. Since the
native pointer is hidden, the brush ring is the only visible cursor, so the
pointer ends up trailing the mouse and reads as a small frozen dot. The
`image-editor-cursor` patch keeps a visible native cursor over the editor
surface; the X server draws it at the real pointer position, so it stays exact
however busy the compositor is. The editor still draws its own brush ring on
top, so the brush size stays visible.

Running the app in a smaller window is the other lever: the per-frame
compositing cost falls with the window area, so a window around 1400x900 does
roughly a sixth of the compositing work of a maximised one.

On a guest using software rendering, open **Settings → Appearance** and set
**Reduce motion** to **On** if continuous animations keep compositor CPU high.
With this feature enabled, the launcher requests reduced motion automatically
on X11 or explicit XWayland when GLX reports both SVGA3D and no acceleration.
This targets continuous full-window software compositing. The bounded probe
skips unsupported displays, explicit graphics overrides and missing tools.
Set `ROSTERLOOM_SOFTWARE_MOTION=off` to keep the platform motion preference.
To set the preference for ChatGPT Community at launch, add
`--force-prefers-reduced-motion` on its own line in
`~/.config/codex-desktop/electron-flags.conf`, restart the app, and set
**Reduce motion** to **System**. Both use the app's own reduced-motion mode.

Enable it in `linux-features/features.json` only for a reproduced regression:

```json
{ "enabled": ["linux-performance-workarounds"] }
```

These are upstream-bundle patches, not baseline compatibility code. Retest the
measured regression and run:

```bash
node --test linux-features/linux-performance-workarounds/test.js
```

Opening or closing a **Worked for …** turn animates the height of its whole
activity body, so the renderer lays the turn out again on every frame, and the
scroll anchor behind the toggle re-measures and re-scrolls with it. Collapsing
also blurs the whole body. The `worked-for-disclosure` patch changes the height
in one step (immediately on expand, after the 150 ms fade on collapse) and drops
that blur. The fade, the slide, the show and hide states and the scroll to a
denied automatic review are unchanged. Visibly, the content below no longer
glides while the body opens or closes. It does not reduce the cost of rendering
a long activity list when it first mounts.

## Catalog subfeatures

The community feature catalog lists these user-facing capabilities separately:

- **Sidebar scrolling workaround** (`sidebar-scrolling`): Apply the measured Linux sidebar scrolling workaround.
- **Tab layout workaround** (`tab-layout`): Disable the affected app-shell tab layout animation.
- **Hidden secondary pane workaround** (`hidden-secondary-pane`): Hide non-retained collapsed workspace panes instead of keeping their hidden bodies mounted.
- **Streaming Markdown workaround** (`streaming-markdown`): Reduce the affected streaming Markdown animation overhead.
- **Attachment editor backdrop workaround** (`image-sheet-backdrop`): Use a dimmed backdrop without full-window blur in the attachment editor.
- **Backdrop blur workaround** (`backdrop-blur`): Drop CPU-rasterized backdrop blurs on guests without accelerated 3D.
- **Integrated browser page workaround** (`browser-page-performance`): Disable CPU-rasterized backdrop filters inside the integrated browser page.
- **Browser runtime snapshot deduplication** (`browser-runtime-snapshots`): Skip identical runtime snapshots during ordinary browsing on the same guest connection.
- **Browser annotation surface observation** (`browser-annotation-surface-observer`): Observe the page for detached annotation surfaces while at least one surface is registered.
- **Browser annotation mutation scans** (`browser-annotation-mutation-scans`): Traverse overlapping added subtrees once per annotation observer delivery.
- **Browser software compositing status** (`browser-software-compositing-status`): Report Chromium software-compositing status to attached Workbench browser guests.
- **Browser software redraw guard** (`browser-software-redraw-guard`): Reduce
  redraws from unattended video and continuous animation in visible Workbench
  browser guests using software compositing.
- **Attachment editor cursor workaround** (`image-editor-cursor`): Keep a visible native cursor over the attachment editor surface so the pointer stays exact while brush tools are active.
- **Sidebar pagination retry guard** (`sidebar-pagination`): Stop the sidebar thread list from re-requesting the next page in a loop when a request returns nothing new.
- **Worked for disclosure workaround** (`worked-for-disclosure`): Resize the expanding or collapsing turn activity body once instead of on every animation frame.
- **Scroll-linked edge fade workaround** (`scroll-fade`): Stop the scroll-linked edge fades from driving continuous compositor frames on guests without accelerated compositing.

These declarations use `enabledWhen: "parent"`: all are included whenever this
feature is built. They add no independent configuration switches and do not
report runtime activation, permissions, external dependencies or backend health.

The sidebar thread list ends in an infinite-scroll sentinel. Upstream
disconnects its IntersectionObserver after the first report and re-creates it
whenever `isFetchingNextPage` changes, so a page request that returns nothing
new leaves the sentinel in view and the next request goes out immediately. The
sentinel then swaps its 39px spinner row for its 1px spacer on every pass,
and each swap changes the list height and forces a style and layout pass.
Measured on the unaccelerated guest, that loop remounted the sentinel about
36 times a second, producing roughly 59 style and layout passes and 170 DOM
mutations a second while the renderer main thread was saturated and the whole
process was pinned on one core. The `sidebar-pagination` patch keeps the
upstream intersection test unchanged, so an offscreen sentinel never requests
a page, and adds a gate after it: a sentinel owned by a `role="list"`
container only asks again when that list has grown since the last attempt. A
request that delivers nothing therefore stops the loop while real pagination
still advances. Growth is counted in `role="listitem"` rows; a list without
any falls back to its total descendant count. Sentinels outside a list keep
the upstream behaviour. The patch recognises a predicate passed by name or an
inline `isIntersecting` arrow, and leaves any other form unpatched with a
warning.

The gate has two known limits. A request that fails leaves the row count
unchanged, so it is not retried while the same list element stays mounted. A
list that shrinks, for example after filtering, is not paged again until it
grows past its previous count.

The scroll-linked edge fades are scroll-driven animations, so the compositor
re-evaluates them as the scroll position moves and keeps producing frames
while the page is idle. On a guest without accelerated compositing every one
of those frames costs the GPU process a software raster of the whole window.
Cancelling both fades on the measurement guest dropped the GPU process from
28-43% of a core to 0.6%, with a 30-bucket sample averaging 43.4% and peaking
at 65%. The `scroll-fade` patch disables the scroll-driven fade animations.
The fade distances are registered custom properties with an initial value of
0, so the mask stays applied but without the gradient, which is what upstream
serves to browsers that do not support scroll-driven animations. The rules
live in a stylesheet the script-only webview-asset index does not cover, so
the patch discovers the owning stylesheets itself and only applies when the
expected rules are found in every owner.
