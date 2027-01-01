# Record & Replay on Linux

The optional [Record & Replay feature](../linux-features/record-and-replay/README.md)
depends on [Chronicle / Skysight](linux-chronicle-skysight.md). The feature can
collect a local recording bundle, prepare a draft skill prompt, import a
compatible skill and check the tools it requires for replay.
Skysight shares a private runtime directory at `/tmp/codex-skysight-<uid>`
across launches. See [runtime locations](linux-chronicle-skysight.md#runtime-locations).

Before recording, choose only the applications and information you want to
capture. Review and redact recordings before sharing them. Imported skills
can contain scripts and platform-specific commands. Inspect those files before
running a skill and check the required tools on your desktop.

Linux replay uses skills and available tools. It does not replay raw mouse
coordinates as a macro. Follow the feature guide for the current setup and
supported actions.

## Tester acceptance matrix

| Step | Check |
| --- | --- |
| Record | Start and stop a short local recording. Confirm a bundle was saved. |
| Draft | Inspect the draft skill prompt for the expected recorded steps. |
| Import | Review the skill files and confirm the required tools are available. |
| Replay | Invoke the reviewed skill explicitly and check the workflow outcome. |
