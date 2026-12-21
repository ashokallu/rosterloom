<!-- markdownlint-disable MD013 -->

# Live Test Prerequisites Contract

```text
Type: companion contract
Use when: a generated-candidate, installed-alpha, recovery, or acceptance test
          may cross an app, login-session, boot, privilege, portal, or human
          input boundary
Owns: restart/reboot classification, pre-action staging proof, declared user
      interactions, wait shape, and post-action re-entry proof
Does not own: package installation, feature smoke mechanics, Computer Use
              consent policy, or final acceptance
Allowed side effects: none; the owning lane supplies separate authority
Inputs: exact source delta, materialized payload, currently loaded identities,
        test observable, user-presence requirement, and rollback path
Exit states: ready-without-restart | app-restart-required |
             logout-or-reboot-required | user-input-required | blocked
Outputs: prerequisite packet and exact next user/agent action
```

Classify the boundary before starting a helper, candidate handover, install, or
live smoke. Do not discover a known reboot or password requirement after the
user has left the system.

## Task And Terminal Placement

For this workflow, the default execution environment is the saved Local
checkout for this repository on the selected custom branch.
This is a prerequisite for every acceptance coordinator, worker, probe, and
task-owned integrated terminal. A generic Git-project Worktree default is not
authority to change it. Use a Codex Worktree or another branch/checkout only
when the user explicitly requests that exact exception.

After task creation resolves, read the canonical task and verify its working
directory before sending another prompt or opening any terminal. Verify the
saved checkout's branch before live work, and give every terminal the exact
absolute saved-checkout path. If a task resolved into a Codex Worktree, stop
the dependent lane. When an exact app-native handoff is authorized and the task
is idle, hand off that task, wait for terminal handoff status, and re-read its
working directory. Otherwise report the blocker. Never mask the mismatch by
opening a terminal in the saved checkout from a Worktree-bound task.

## Restart Decision Matrix

| Boundary | Examples | Required transition | Proof before testing |
| --- | --- | --- | --- |
| No restart | Standalone logic lab; real OS-integration lab whose disputed service/session is already current; source syntax/format/compile; parser/state-machine/terminal-readiness experiment | None | Exact lab identity, environment prerequisites, direct-run result and cleanup |
| Desktop process restart | ASAR or Electron main/renderer change; launcher or app-server change; packaged plugin/skill/schema change; native helper loaded by the app; newly installed package with no changed login-session component | Repository-owned candidate handover or user-operated full Community quit/start under the owning lane | Exact candidate/package/app hashes, terminal handover state, one running intended app, and a fresh task when capability inventory changed |
| Logout or full reboot | Installed GNOME Shell extension code/contract generation changed; loaded Shell identity differs from the app-required identity; booted kernel/module changed; the test explicitly proves login/boot recovery or supervisor autostart | Prefer the least transition proven sufficient by current source. Use a full reboot when the booted kernel, Shell generation, boot supervisor, or prior failed session reload makes logout/app restart insufficient | Required user-scoped files staged with exact source/on-disk parity before logout/reboot; expected generation named; old process/session gone after return |
| Evidence-selected transition | Portal, compositor, AppArmor, notification or session service changed | Do not prescribe a reboot from component name alone. Inspect the actual loaded owner and documented reload boundary; use app restart, service/session restart, logout, or reboot only when that transition can load the changed owner safely | Current owner/version and the source evidence that the selected transition replaces it |

An app restart never proves that GNOME Shell loaded a new extension. A package
install never proves that the user-scoped extension copy was staged before the
current Shell started. If the launcher copies the extension only after login,
launch once to stage it, prove parity on disk, then perform the final required
logout/reboot. Do not rebuild or repeatedly reboot an unchanged mismatch.

A full reboot is not a generic alpha ritual. Do not require it for a small
program, ordinary source validation, an app-only candidate, or an installed
ASAR/plugin change. Conversely, do not spend acceptance time on Computer Use,
AppShots, Tray, or other headed dependents while the loaded extension identity
is stale.

Do not operate the same task concurrently from Codex CLI and Community GUI.
When a CLI-only diagnostic is required, tell the user to close Community first;
before returning to GUI testing, require the CLI task owner to exit and then
start Community. A process being open in both harnesses is not a shortcut for a
handover and can make task ownership or live-tool evidence ambiguous.

## No-Build Failure Triage

Never use a package build to discover an API signature, lease-purpose code,
selector, focus requirement, editor capability, or bridge method. Inspect the
current live wrapper, protocol, source, and read-only UI state first. After a
live failure, record the exact symptom and whether any mutation or ambiguous
state occurred, then classify it as one of:

- `caller-contract-error`: a wrong identifier, parameter, binding, selector,
  purpose code, lease lifecycle, or unsupported operation;
- `expected-stale-transport`: for example, a closed non-replayable bridge after
  the app that owned it was replaced;
- `correct-fail-closed`: an identity, focus, lease, pause, or editor guard
  rejected an unsafe action;
- `surface-contract-mismatch`: documentation or a generic API surface promises
  an operation that the installed wrapper does not bridge; or
- `product-defect`: the implemented source path fails its own supported
  contract.

The first four classifications do not justify rebuilding merely to retry.
Correct the invocation or durable contract first, and use a no-build
reproduction wherever possible. A product-defect build is unlocked only after
the owning lane maps the complete path from task call through client, host
bridge, backend, and UI; identifies the first broken boundary; adds a focused
regression test plus the nearest useful integration test; validates and reviews
the full fix; and coalesces related fixes into one candidate.

Before starting that one candidate, record the exact source commit, changed
owners, green tests, review verdict, and the decisive observable that only the
installed package can prove. A build is acceptance evidence for a ready source
change, not an interactive debugging loop.

## Pre-Restart Work Drain

Before an agent-executed app close, restart, or runtime handover can reach
COMMIT, inventory the current host's Codex tasks through the first-party task
plane. Exclude only the initiating task by exact task ID. Do not infer peer
activity from sidebar visibility, titles, remembered tasks, terminal tabs, or
processes.

- If no other task is active or running, continue without asking a question.
- If one or more peers are active or running, use the live first-party
  `request_user_decision` capability in `blocking_input` mode with exactly two
  choices: `Notify then wait` and `Wait silently`. A `Notify then wait` answer
  authorizes one concise restart notice to each exact peer before waiting;
  `Wait silently` authorizes no peer message. Both choices require the peers to
  drain before COMMIT.
- If `request_user_decision` is positively absent before the question is
  presented, stop with the missing structured-decision capability and preserve
  the exact peer inventory; do not ask the question through plain text. A tool
  failure, dismissal, timeout, or malformed response after presentation is not
  authority to switch channels or choose a default.
- Wait by exact task ID and cursor in bounded batches of at most eight. Refresh
  the inventory after every completion or bounded timeout. A task requiring
  attention or user input is not drained by elapsed time; stop the restart and
  surface that exact blocker.
- Refresh the complete task inventory immediately before COMMIT. A newly
  active peer re-enters this gate.

Task drain does not prove process drain. Separately inventory build and package
commands, candidate builders, runtime-handover controllers, and their launch or
supervisor units. Let every in-flight build, package operation, or transition
reach a durable terminal state before COMMIT, and retain its terminal/result
state for readback. A long-lived launch unit that owns the currently running
app is not itself proof of an in-flight transition; bind its generation and
durable controller state instead of stopping it by name. Refresh this inventory
immediately before COMMIT as well.

## Controlled Same-Install Restart

A same-install restart replaces one already installed app in place. It is the
repository-owned path when the target is the installed app itself rather than a
generated candidate, for example an app under `/opt/<app-id>` with its own
AppArmor policy. It never becomes a stop-then-start command run by hand: the
same controller, the same transient supervisor, the same generation-bound
COMMIT and the same durable state file apply.

| Requirement | Same-install restart | Generated handover |
| --- | --- | --- |
| App roles | old, candidate and fallback resolve to one exact install path | candidate differs from old and fallback |
| Window identity | exact `app_id` and `wm_class` of that install | the same exact matching |
| Confinement | the install's own AppArmor profile, verified before the transition | the same verified profile |
| Rollback | relaunch that same install | relaunch the installed fallback app |

Enter the mode explicitly. A generated handover still refuses a candidate that
equals the installed app, and a same-install restart refuses any second install
path, so neither mode can silently degrade into the other. The window identity
and the confinement profile belong to the installed app, not to the directory
a generated candidate happens to live in: the running app reports the id it
was launched with, and the install directory name is the fallback source, so a
candidate directory whose basename is not the app id keeps the original
product identity. A requested identity that is not the installed app is
refused before the transition starts, and a window that does not match the
recorded identity exactly is a failed verification rather than a near miss.
An identity that cannot be resolved at all is refused as well; there is no
upstream default to fall back to. The confinement profile comes from the
running app's own confinement and is loaded and probed before anything is
stopped, so a profile that cannot load can never break the relaunch and the
rollback alike.

### Two Explicit Steps

An installed restart is two steps, and the controller never joins them on its
own.

Step one prepares the operation and stops before any commit:

```text
scripts/run-generated-runtime-handover.sh --mode installed-restart \
  --installed-app <installed-app-dir> --prepare-only
```

It reports the operation directory, the READY generation, the commit deadline
and an uncommitted status. Without that flag the controller refuses before it
creates anything at all. The supervisor then waits for its deadline and expires
safely, signalling nothing, when no commit follows. The generated handover
keeps its own single-command contract and is unchanged by this.

Step two is a separate explicit command, run only after a fresh owner
checkpoint and an immediate peer and process drain:

```text
python3 scripts/lib/runtime-handover.py commit \
  --operation-dir <operation-dir> --generation <generation>
```

### Validate Only Against Fixtures

Never validate this controller by executing it against an installed path. A
controller run against an installed app is a live restart of that app: it
stops the running app, relaunches it and rolls it back on failure, whatever
the shell returns. Validating it means running it against a fixture app
directory under disposable test scratch, and treating any live run as an
owner-authorized restart with its own checkpoint, drain and readback.

Drain the same way as any other app restart, and drain again immediately
before that second step:

- refresh the complete task inventory through the first-party task plane,
  exclude only the initiating task by exact task id, and wait for every peer
  to drain before COMMIT;
- inventory build, package, candidate and handover commands separately, and let
  every in-flight transition reach its durable terminal state;
- state the exact install path, the exact window identity, the confinement
  profile, the expected closure and relaunch, the maximum wait, the failback
  path and the next user message before COMMIT.

Read the durable state back after the transition. A prepared but uncommitted
operation reads back as the `ready` state: the operation directory, the READY
generation, the commit deadline and the absence of a commit. An operation that
reaches its deadline without a commit is `expired`, and nothing was signalled.
COMMIT is the checkpoint, not the result: the terminal phase
(`candidate_verified`, `rollback_verified` or a failure phase), the bound
candidate identity, the recorded mode and window identity, the recorded
`cpu_profile_enabled` and `cpu_profile_port`, and the unit inventory are the
acceptance evidence. A silent window or an elapsed timeout is never success,
and a rolled back restart still needs a complete terminal readback.

The same-install mode may expose one loopback DevTools endpoint for that one
launch, so a CPU profile can attach to the launch instead of needing a second
one. It is opt-in, it binds to the loopback address only, it is passed as
distinct arguments in the launch argv after the launcher script, and it changes
no persistent setting. A fallback launch and a generated launch never carry
it.

Its lifetime is the lifetime of that launch. The restarted app keeps running
after COMMIT, so the endpoint stays reachable for as long as that instance
lives, and any same-user process can attach to it. The controller never closes
the endpoint by itself and never schedules an unprofiled restart. Closing it
needs a separate, separately approved normal installed restart without a
profiling port. Confirm from the launch argv and the durable state that the
profiled launch is the one that was asked for before treating the restart as
complete, and read `cpu_profile_enabled: false` as "the endpoint did not
attach", never as a captured profile.

## User-Owned Dialogs And Actions

Declare every expected interaction before the operation:

| Trigger | Expected user-owned interaction | Agent rule | Required readback |
| --- | --- | --- | --- |
| Package install, rollback, privileged system setup, or package-manager repair | `sudo`, policy authentication, or desktop password dialog | Stage only the exact verified command. Never type, paste, store, infer, or answer the password. A launched helper or staged command is not installation proof. | Package-manager exit plus package/version/hash/status readback |
| Portal, Remote Desktop, input-capture, screen-selection, keyring, sign-in, or OS trust request | Native chooser, permission, keyring, sign-in, or policy dialog | Explain the exact requested capability and stop for the user. Do not use Computer Use, keyboard simulation, terminals, defaults, or approximate clicks to answer it. | Exact permission/session/caller identity or explicit user cancellation |
| Physical mouse takeover during protected Computer Use | Resident audible `Resume Computer Use` / `Keep control` notification | Yield immediately. Do not ask the user to type `resumed` or reply in the task. Every five seconds call `resume_ui_after_human_control` through the owning backend and keep waiting while the task remains active. `ui_lease_status` alone does not consume the decision. | Exact pause/decision consumed, then exactly one fresh reconciliation lease, release, and rediscovered context; otherwise keep the pause intact |
| Grok, AGY, or another headed harness requests login, account selection, trust, approval, password, or credential input | Harness-owned TUI prompt | Preserve the exact terminal and surface the question. Never answer for the user or open a duplicate harness. | Same terminal/process/session identity after the user action |
| Tray lacks a uniquely bindable semantic agent action, or the user explicitly requests operator-assisted AppShot proof after agentic classification | One normal user click after the active turn releases headed UI | Do not silently substitute the user for the packaged AppShots protected-click contract. For Tray or explicitly requested operator assistance, give ordinary instructions and end the turn. This is not a password or consent substitute. | New user message plus the feature-specific lifecycle/menu evidence and cleanup |
| User-operated install, quit, restart, logout, or reboot | User runs the command or transition and returns from the new runtime | Do not open a blocking structured question first. State the expected next message and end the turn so the app can close. | New message from the returned runtime plus process/session/package identity |
| Candidate supervisor or runtime handover | The current app may close and the intended candidate should appear within the declared deadline | Announce the exact source and target identities, expected closure/relaunch, maximum wait, safe failback, and next user message before COMMIT. Never silently stop a healthy app or assume the supervisor launched a visible usable window. A completed one-shot unit may be inactive normally; unit activity alone is neither failure nor success proof. | Durable terminal handover state plus exact running executable, one usable window, expected task/project inventory, and zero stale generated-candidate or official-app processes |

If an unexpected password, trust, portal, or consent dialog appears, stop the
test at that exact state and tell the user what operation requested it. Do not
continue another headed mutation behind the dialog or let a timeout choose a
default. Independent non-headed work may continue only when it cannot consume,
hide, or invalidate the pending interaction.

For a Computer Use takeover answer, explicitly reject every agent-controlled
resume substitute: `request_user_input` answer/default/timeout, pause-ID
arguments, MCP acknowledgement, terminal/CLI or shell input, and D-Bus
setters. Only the user's native Resume action plus successful consumption of
that exact one-time decision may authorize one new caller-bound lease. Release
the lease, rediscover exact task/window/focus/layout/accessibility state, and
never replay the old click, coordinates, cached objects, or partial sequence.
Wait for that decision through `resume_ui_after_human_control` on the owning
backend every five seconds while the task remains active. The backend also
checks automatically. Keep control or an absent decision means keep waiting,
with the pause intact and no headed action. Do not ask for a task reply, because
the reply's physical input can immediately create another takeover pause.
Status polling alone cannot consume the native decision.

## Prerequisite Packet

Before execution, report:

```text
Live test prerequisites:
- test and decisive observable:
- changed owner and currently loaded owner:
- transition: none | app restart | logout | full reboot | evidence required
- why that transition is sufficient:
- staging/parity proof required before transition:
- expected user dialogs/actions and trigger:
- agent wait shape and timeout behavior:
- exact next user message:
- post-action readback:
- rows blocked until completion:
- rollback/fail-closed path:
```

Do not compress absent interactions away. State `none expected` for password,
policy, portal, trust, Resume/Keep, harness-login and manual UI actions when the
current delta cannot trigger them. Also name the adjacent changed owner that
would reopen each relevant user or reboot prerequisite.

After return, validate the packet against current process, session, loaded
component and package evidence. Treat `rebooted` and `installed and restarted`
as reports of the human transition. Read back the loaded identity before
running dependent acceptance. Verify the live process executable against the
expected installed executable in the [install and rollback readback](install-rollback.md#readback).
Confirm it replaced the previous candidate and reject a mixed or stale
candidate/official process set before installed acceptance.
