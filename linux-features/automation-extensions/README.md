# Automation extensions

Disabled-by-default product extensions for automation schedules. This feature
adds multi-time RRULE handling, preserves an explicitly requested `PAUSED`
status when an automation is created, returns a secret-safe structured result
for automation reads, and eagerly exposes the `automation_update` tool. The
read result includes only the automation ID, existence, kind, name, status,
schedule, whether a next run exists, and a minimal display snapshot. It omits
prompt text, project paths, thread IDs, and local environment configuration.
Reading a deleted ID returns `exists: false` with a null snapshot. These
changes are product extensions rather than Linux runtime compatibility code.

Upstream already documents `mode=view` to the model and accepts it in the
`automation_update` argument schema, but its handler never implements that
mode: every `view` call falls through to the unhandled-mode branch and returns
`Rendered automation card in the app.` with no structured result. Since
official 26.915 that handler lives in the main bundle, so this feature spans
two patch phases:

- `automation-read-view-handler` (main bundle) adds the `view` branch and the
  matching response text, reading through the app's own public automation
  store accessor.
- `automation-read-projection` (webview asset) widens the structured result
  schema and the conversation-item projection so the new fields survive
  `.strip()` and reach the thread.

Both sides derive their anchors structurally rather than by minified name.
The view result goes through the handler's own exported response builder, which
gains a `view` acknowledgement and returns the whole secret-safe result as its
structured item. A failed store read returns the tool's normal failure shape.

The current main-bundle handler runs inside the same class as the automation
store accessor, behind upstream's local-host and migration guards. The view
branch keeps those guards in force. Bundle shapes that do not prove the expected
scope and contract are left untouched.

The current bundle builds the result schema through a member of its schema
library, so the boolean factory is proved by finding another binding of that
same module id inside the same asset that builds a boolean schema. If no such
binding is provable, the patch skips instead of guessing.

Upstream now resolves an explicitly requested `PAUSED` status itself: the
create path keeps the requested status for both result kinds and clears the
next run, and the tool response reports the stored status. The two
`paused-create` patches therefore verify that native contract and leave the
bundle as shipped. The webview status mapper is not rewritten either, because
its status argument is the status the caller asked for; the pause and resume
actions set it explicitly and would lose that request if the mapper resolved
the status from the automation instead.

The current webview is an rspack build whose chunks carry numeric
content-hashed names, so the webview patches locate their owner by content
needles plus a unique semantic contract rather than by file name.

Enable it in `linux-features/features.json` only when both product extensions
are wanted:

```json
{ "enabled": ["automation-extensions"] }
```

The feature patches current upstream webview assets and therefore may require
an update when those private bundle shapes change. Validate it with:

```bash
node --test linux-features/automation-extensions/test.js
```

## Catalog subfeatures

The community feature catalog lists these user-facing capabilities separately:

- **Multiple schedule times** (`multi-time-schedules`): Support multiple times in an automation recurrence rule.
- **Eager automation tool** (`eager-automation-tool`): Expose automation_update without waiting for dynamic tool discovery.

These declarations use `enabledWhen: "parent"`: all are included whenever this
feature is built. They add no independent configuration switches and do not
report runtime activation, permissions, external dependencies or backend health.
