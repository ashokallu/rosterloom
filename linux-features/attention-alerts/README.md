# Attention Alerts

Notification producers and async-question listeners live in separate modules.
For the current Rspack bundle, the service passes its hidden-task predicate and
message bridge to each async-question module copy. The patch verifies the
service and every discovered listener copy before writing them together.

With this optional feature enabled, open the task's
**ACP Agents → Advanced → Automation** section. Choose **Attention alerts**
for the usual duration or **Short attention alerts (10s)** for up to 10 seconds
of sound. Selecting either option clears the other. Uncheck the selected
option to turn sounds off. The preference is saved for that task and defaults
to off. Existing enabled tasks keep the usual duration. Audio plays only
while ACP is enabled for the originating task and its opt-in can be verified.
Turning ACP off silences the task and clears pending sounds. Turning ACP back
on restores the saved preference for future alerts.

The feature has three effects:

- question and approval requests start an audible episode even when the
  currently visible task suppresses a redundant desktop notification, and only
  then -- see [What the alert is allowed to override](#what-the-alert-is-allowed-to-override);
- completed, failed, and cancelled root-task transitions can start the same
  audible episode independently of that one suppression; child/subagent
  completions do not start an episode, and neither do their questions or
  permission requests; and
- non-blocking `requestUserInput` requests wait for the user instead of
  automatically submitting an empty answer.

The async-question handler receives the service-owned suppression predicate
explicitly across its function boundary. Scope-isolated tests cover this wiring.

The audible episode is driven by the native user-input request, not by prose in
an assistant message. Agents must use an available first-party structured
question tool for user input. A material direction or authority decision uses
the blocking structured-decision surface and remains unresolved until the user
answers; a plain-text question cannot create a task attention state and must not
be treated as a substitute.

The existing native notifications keep their normal persistence and
click/navigation behavior. The feature does not create a second notification,
read question text, focus a window, or move the pointer. A question from the
currently visible and focused task stays visually present without a redundant
background notification, but it now starts the same audible episode as a
question from another task or an unfocused app.

Enable it in `linux-features/features.json`:

```json
{
  "enabled": [
    "attention-alerts"
  ]
}
```

## Sound behavior

An attention episode plays `resources/codex-notification.wav` and then once per
second, up to thirty pulses. A question or approval holds its first pulse for a
500 ms grace period; a task outcome plays immediately. Resolving a question or
approval stops its exact event.

The grace period exists because a question or approval is announced the moment
the request is created and withdrawn again on `serverRequest/resolved`. A
request the client resolves by itself -- a remembered "always allow", a
superseded or cancelled request -- passes through both in a few milliseconds
and never needs the user, but an immediate first pulse still made that
inaudible race audible: one beep with nothing pending and nothing to
acknowledge. A request still pending after the grace sounds exactly as before,
and the delay is imperceptible against a wait for a human. A task outcome has
no resolve path to lose that race against and keeps its immediate pulse.
An event that joins an episode already sounding is unaffected.

The request and its resolution travel over separate paths, so the resolution
can be handled first. The grace period only covers a resolution that arrives
after the request, so a resolution that arrived first used to be lost and the
already-resolved request opened an episode anyway: a beep with nothing
pending and nothing to acknowledge. Withdrawn requests are now remembered for
a minute, so a request that was already resolved never opens an episode,
whatever order the two messages arrive in. A request whose resolution never
arrived is dropped after the same interval, so it cannot keep an episode alive
or keep the pulse loop running once nothing is pending.

Opening, actioning, or replying through an existing native notification also
stops that event. If no acknowledgement surface exists, such as a foreground
task completion with no native notification, the episode ends at the
thirty-pulse ceiling.

A key-down delivered to any ChatGPT Community web contents acknowledges active
task-outcome episodes and stops their sound immediately. Existing and newly
created Community windows are both covered, including input delivered through
the renderer's raw input path. It does not stop a pending question or approval,
monitor keys delivered to other applications, or inspect, retain, log, or
forward the key value. This makes beginning the next composer message a natural
acknowledgement without adding a global keyboard hook.

The controller is process-global. Duplicate delivery of the same event is
ignored, and events that arrive while an episode is sounding share its pulse
loop instead of starting overlapping players. A genuinely new event after an
episode has exhausted its thirty pulses may start a new episode. Ending the last
active event cancels the timer and the currently owned player immediately.

The feature executes no shell and passes no notification text to another
process. On Linux it tries the first installed player in this order:

1. `paplay`
2. `pw-play`
3. `canberra-gtk-play`
4. `aplay`

Electron's system beep is the final fallback. Questions, approvals, and task
outcomes use the existing notification identity as their in-memory event key.
Task-outcome dedupe retains at most 512 entries and expires entries after 30
minutes; the active-event controller is also capped at 512 entries. Those
bounds limit process memory and are not a lifetime delivery guarantee. Event
identities are never sent to the player, logged by this feature, persisted, or
added to notification text.

Task-outcome producers require a non-empty stable turn ID. Missing remote or
local turn identity fails closed instead of manufacturing a new event identity,
which prevents refreshes of incomplete task metadata from starting apparently
unrelated alert episodes.

Local outcome alerts inspect the completed turn's items. A context-compaction
turn stays silent unless a nonempty final assistant answer follows its last
compaction. An older answer or a commentary message does not count. A normal
response that completes after automatic compaction can still sound. This filter
changes the audible outcome only; upstream notifications and pending questions
or approvals keep their existing handling.

The current Rspack notification service exposes no remote unread-task producer,
so the feature alerts only for the turn-completion events the service supplies.
It reads them through its own completed-turn subscription, which is released with
the service. Upstream's early "Result ready" notification is left unchanged and
does not play a task-outcome sound; the outcome sounds when the turn completes.

## What the alert is allowed to override

An alert sounds only where the app itself would have told the user something.
There is exactly one exception, and it is the reason the feature exists: a
notification the app withholds **only** because the task is already on screen
and the window is focused still sounds.

Everything else the app uses to decide silence is a real reason to stay quiet,
and the alert respects all of it:

- a child/subagent conversation, for its completion **and** for its questions
  and permission requests;
- a hidden thread, and the thread source the app never notifies for;
- a turn with a pending continuation, which has not actually finished;
- a remote task upstream excludes from its local completion notifications;
- a turn the app classified `DONT_NOTIFY`, through either the automation
  decision or the heartbeat assistant message;
- `Permissions` and `Questions` notifications the user switched off, and the
  turn-notification mode set to `off`.

Earlier versions re-derived a partial copy of that list next to the producers,
and every term the copy omitted became an alert with nothing behind it: a beep
for a hidden thread, for a subagent's approval, for a turn the app had already
decided was not worth mentioning. The patch no longer keeps a copy. It splits
the app's own two suppression predicates into a hard term and the focus term,
and the producers call the hard term directly, so a term added upstream is
honoured without this feature being changed. If either predicate drifts from
the shape the patch knows how to split, the patch fails closed and the
enabled-feature build gate must reject it.

The renderer's injected event producers call a module-scope dispatch helper.
This keeps the Electron bridge binding distinct from minified local functions
inside the notification service; calling a shadowed local function would lose
the alert before it reaches the sound player.

Set `CODEX_LINUX_ATTENTION_ALERT_SOUND` before launching the app to override
the enabled feature's default:

- `questions-and-approvals` (default)
- `questions`
- `off`

Task outcome sounds have an independent variable,
`CODEX_LINUX_TASK_ALERT_SOUND`:

- `all` (default)
- `completion`
- `failure`
- `cancellation`
- `off`

The value is one case-insensitive token after trimming. Any other value fails
closed to `off`. It has no precedence relationship with
`CODEX_LINUX_ATTENTION_ALERT_SOUND`.

The default `all` mode plays for a valid deduplicated `turn-complete`
transition even when upstream omits the closed status metadata. Category-only
completion, failure, or cancellation modes still require the corresponding
exact status and never guess a category.

## User-input timeout

Without this feature, the current upstream app waits for 60 seconds of
foreground inactivity and then starts a 90-second auto-resolution countdown.
Only its final 60 seconds are rendered in the UI. Expiration submits an empty
answer.

With Attention Alerts enabled, non-blocking `requestUserInput` requests wait
indefinitely by default. Explicitly blocking requests keep their existing
behavior and use the same question alert producer before any foreground native
notification suppression. Approval decisions and MCP-server elicitation
timeouts are not changed.

Set `CODEX_LINUX_USER_INPUT_AUTO_RESOLVE_MS` before launching the app to choose
another mode:

- `never`, `off`, `0`, or an empty value: wait indefinitely (default)
- `current`: restore the upstream inactivity plus countdown behavior
- an integer from `5000` through `1800000`: start a fixed countdown in
  milliseconds

The existing Dismiss action and the countdown-bearing Needs input task pill
still snooze a timed request when a timed mode is selected.

## Final stable validation

The rapid-alpha workflow may defer this existing unit suite while the live
behavior is still being iterated. It must be updated and green before a stable
build:

```bash
node --test linux-features/attention-alerts/test.js
```

The patch is fail-closed. If the current notification manager, supported task
outcome producer, or user-input auto-resolution contract drifts, the
enabled-feature acceptance gate rejects the build instead of partially
changing the affected behavior.
