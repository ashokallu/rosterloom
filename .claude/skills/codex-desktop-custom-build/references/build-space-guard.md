# Build Space Guard

```text
Type: mandatory protective contract
Use when: any custom Desktop validation, build, extraction or verification can
          materialize more than trivial temporary output
Owns: phase/path inventory, filesystem grouping, evidence-bound peak envelope,
      post-phase reserve, terminal stop and attention signal
Does not own: artifact deletion, build mechanics, install or cleanup authority
Allowed side effects: read-only capacity inspection plus an already-authorized
                      exact command, exclusive log, and owned process lifecycle
Outputs: one terminal guarded-command JSON or a pre-spawn attention stop
```

Resolve the selected personal skill's absolute root. Every covered
materializing command must run through
`node <personal-skill-root>/scripts/run-guarded-command.js`; never resolve the
runner against the custom repository's `scripts/` directory. Pass the exact
phase, canonical repository, every absolute role path, a new absolute log path
outside that repository, and exact command argv only after `--`. A new
materializing command is blocked until this matrix, the runner, and their
fixtures include it.

```bash
node <personal-skill-root>/scripts/run-guarded-command.js \
  --phase <phase> \
  --repo <absolute-custom-repository> \
  --role <name>=<absolute-path> \
  --log-file <new-absolute-path-outside-repository> \
  [--app-root <exact-running-app-root> --require-running] \
  -- <command> <exact> <arguments>
```

The standalone `check-build-space.js` remains a read-only diagnostic and test
surface. Its snapshot cannot authorize a later raw command. Do not wrap a shell
string, manually background the command, or replace the runner with before/
after checks or an ad hoc polling loop. The runner opens the log exclusively,
sends child stdout/stderr only there, and never overwrites or removes it.

This guard covers storage only. When Community remains open, pair it with
[running Desktop runtime health guard](runtime-health-guard.md); free disk does
not prove the renderer or host has safe memory headroom.

The helper resolves each path or nearest existing ancestor, rejects unsafe
symlink or malformed evidence, groups roles by filesystem device, and requires:

```text
available bytes >= additional phase peak + 12 GiB post-phase reserve
available inodes > max(100,000, ceil(total inodes × 1%))
```

Both reserves are non-configurable. Byte equality passes; inode equality
blocks. Existing owned output bytes use one allocated-byte basis and
subtraction clamps at zero. Shared roles are grouped by filesystem device and
use the lowest observed available-byte and available-inode evidence. Unknown
paths, roles, devices, capacities, arithmetic, or helper-workspace cleanup fail
closed.

The runner performs a comprehensive preflight before spawn. It starts
one supervised sampler worker and requires a protocol-versioned ready handshake
before releasing the guarded command. It then binds a detached launcher by
PID, start ticks, process group, and session before releasing exact argv
without a shell. After each completed sample it waits two seconds and sends
one monotonically identified request with a five-second deadline; at most one
request may be in flight. The worker reads `statfs` bytes/inodes from the
immutable preflight anchor for each writable device. When Community remains
open it samples the exact runtime in the same transition. Continuous samples
never run `du`; the comprehensive postcheck does.

Every response must match the in-flight request ID and protocol version and
pass transport, schema, numeric-bound, immutable-device/anchor, reserve, and
runtime-identity validation before its resource content is trusted. A late or
duplicate response during active monitoring, stale/mismatched ID, malformed or
schema-invalid response, spawn/crash, timeout, or teardown failure is
`monitor-failure`. A response to an explicitly cancelled request is ignored.
The worker is never restarted and the command never continues unmonitored.

A monitor failure, valid reserve breach, or valid runtime breach sends
`SIGTERM` only after revalidating the owned process group. After five seconds,
or a repeated external termination signal, it revalidates before `SIGKILL`.
`SIGHUP`, `SIGINT`, and `SIGTERM` are forwarded through the same owned-group
proof. Ambiguous ownership is never signalled. The runner cancels any in-flight
request, reaps the sampler worker and launcher, handles lingering same-session
descendants, proves group-empty, and performs the comprehensive postcheck after
every spawned-command outcome. Sampler teardown is successful only after a
protocol-valid worker acknowledgment of the shutdown request followed by a
clean, bounded reap; an unacknowledged clean exit remains a monitor failure.

The postcheck recomputes the prospective phase projection from current role
allocation, but does not ask whether the already-completed phase could start a
second time. It binds that projection to the preflight and emits a distinct
`terminal-completion` assessment. The completion assessment preserves the
phase, repository, roles, devices, mount anchors, total capacities, inode and
byte reserves, and projection arithmetic. It requires the terminal 12 GiB and
inode reserves and checks that the greatest terminal observation among net
filesystem consumption, declared-output growth, and unbudgeted high-water
growth does not exceed the preflight-authorized additional peak. The live
sampler independently enforces the reserves during execution. Output deletion
may restore a future Cargo allowance; that prospective allowance is not
charged again after the command has ended. Malformed identity, projection,
baseline, or completion arithmetic is a monitor failure, while a valid reserve
or authorized-envelope breach remains a resource violation.

Terminal status is fail closed. A live schema-valid governed reserve/runtime
breach, or a schema-valid comprehensive postcheck reporting such a breach,
exits `3` as `resource-violation` and retains resource evidence. Sampler or
postcheck collection, execution, schema, identity, protocol, or teardown trust
failure exits `2` as `monitor-failure` and carries no resource-breach claim.
The first completed guard fault is latched. Command exit starts finalization
without another sample; external signal status survives only when no guard
fault was already latched and group-empty plus postcheck proof succeeds. A
forwarded external signal returns `128 + signal` only after terminal proof;
otherwise a green group-empty/postcheck result preserves the exact child exit
or signal-derived status. `attention_required=true`, a residual process, or
ambiguous identity is terminal. A non-empty group also reports a bounded row per
residual - pid, state, parent pid, start ticks and whether it is a zombie - so a
later reader can tell an unreaped zombie from a live descendant; the count stays
exact and the rows are capped. A report written before that field has no rows,
and the absence is a finding rather than a clean group. The runner never deletes
the log or build artifacts.

Before the first guard and after finalization, pair this helper with the build-
artifact inventory. That inventory must account for known external build state,
especially `${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-linux-ci`; repository-
only output totals are not a complete storage proof. If an external cache is
absent at baseline and appears during the run, attribute it to the run and stop
until its ownership, size, retention, and cleanup boundary are explicit.

## Phase Matrix

| Phase | Required materializing roles | Envelope |
| --- | --- | --- |
| `js-skill-validation` | `tmpdir`, `eval_workspace` | 2 GiB |
| `installed-admission-acceptance` | `tmpdir`, `eval_workspace` | 1.5 GiB for installed checks and frozen-roster activation using existing qualified closures; one installed audit observed 1,085,444,096 bytes of system-wide available-space consumption, whose exact attribution is unknown |
| `rust-validation` | `tmpdir`, `top_target`, every enabled `nested_target` | 30 GiB top target + 1 GiB per nested target + 1 GiB temporary; at least 2 GiB additional growth per filesystem for warm targets |
| `native-release-helpers` | same as Rust validation | same high-water envelope |
| `source-release-build` | `tmpdir`, `source_release_output` | 26 GiB including warm Cargo artifacts |
| `official-agy-acp-acquisition` | `tmpdir`, `archive`, `server_output`, `helper_output` | 6 GiB for the exact Google-hosted AGY ACP archive, extraction, and two verified user-local executables |
| `isolated-inspection`, `full-inspection` | `tmpdir`, `report_dir`, `cache_dir`, `upstream_package`, `reference_app`, `asar` | maximum of 4 GiB or `2 × app + 2 × ASAR + upstream package` |
| `generated-candidate`, `clean-app` | `tmpdir`, distinct `output_app`, `transaction_parent`, `report_dir`, `cache_dir`, `upstream_package`, `reference_app`, `asar` | `3 × app + 2 × ASAR + upstream package` |
| `package-preparation`, `final-package` | `tmpdir`, `package_root`, `output_dir`, `upstream_package`, `clean_app`, top/nested targets, `updater_source` | maximum of 5 GiB or `2 × clean app + upstream package + remaining Cargo envelope` |
| `final-package-prebuilt` | `tmpdir`, `package_root`, `output_dir`, `upstream_package`, `clean_app`, `prebuilt_updater` | maximum of 5 GiB or `2 × clean app + upstream package`; no compilation |
| `candidate-artifact-verification` | `tmpdir`, `verification_workspace`, `candidate_asar`, `asar_cache` | maximum of 1 GiB or `2 × candidate ASAR` |
| `package-verification` | `tmpdir`, `verification_workspace`, `final_deb`, `clean_app`, `report_dir` | maximum of 4 GiB or `2 × clean app + final deb` |
| `package-recovery-verification` | `tmpdir`, `eval_workspace`, read-only `final_deb`, read-only `staged_payload` | 512 MiB for evidence and ACP backend copies; streamed existing payload only |

Installed acceptance accepts only the pinned Node executable with
`scripts/build-admissions.mjs --spec <absolute saved spec> --owner-approved`.
ACP agents use system-installed runtimes; per-model qualification campaigns are
not build prerequisites. The 12 GiB reserve and inode reserve stay unchanged.
The saved runner pins both guard scripts in its admission control snapshot.

The recovery phase accepts only the pinned Node executable with
`scripts/build-package-recovery.mjs` and an absolute saved configuration. It
cannot acquire runtimes, extract another app, compile, sign or prompt a model.
The normal 12 GiB reserve and inode reserve remain mandatory. The saved runner
first reconciles a completed, group-empty package command whose sole terminal
failure was the filesystem envelope, verifies all payload bytes by streaming,
and preserves the original failed guard unchanged. A failed recovery check
never creates package success receipts. See [saved recovery](scripted-build-checkpoints.md#completed-package-storage-recovery).

## Run-Owned Role Layout

The saved build workflow uses `final-package-prebuilt` only after source and
digest verification of every native helper and the updater. The guard restricts
this phase to `bash scripts/build-deb.sh` with the bound updater and
`PACKAGE_PREBUILT_ONLY=1`. Packaging refuses missing or stale updater binaries
before discovering Cargo. Raw packaging that can compile retains the full
Cargo envelope. Both paths retain the same 12 GiB and inode reserves.

The JavaScript allowance includes private ACP dependency closures and npm
acquisition/cache growth. A Codex closure refresh exceeded the former 1 GiB
allowance; 2 GiB covers that observed peak while retaining the 12 GiB reserve.

Derive every writable role from one run directory you create; never hand a
shared directory to the guard. `/tmp`, `/var/tmp`, and `/dev/shm` are sticky,
world-writable, and hold other users' private entries that `du` cannot read,
so writable roles in those trees, including paths not yet created, are refused
before sizing. Writable roles on tmpfs or ramfs are also refused; use a
run-owned disk-backed cache directory. The home directory and the filesystem
root are refused as writable roles. Input roles
(`upstream_package`, `clean_app`, `final_deb`, `reference_app`, `asar`,
`candidate_asar`, `updater_source`) may live anywhere readable.

```bash
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-dev"
mkdir -p "$CACHE_ROOT"
RUN="$(mktemp -d "$CACHE_ROOT/codex-build-XXXXXX")" # one directory per run
REPO=<absolute-custom-repository>
SKILL=<personal-skill-root>

node "$SKILL/scripts/run-guarded-command.js" \
  --phase package-verification \
  --repo "$REPO" \
  --role tmpdir="$RUN/tmp" \
  --role verification_workspace="$RUN/verify" \
  --role report_dir="$RUN/reports" \
  --role final_deb="$REPO/dist/codex-desktop_<version>_amd64.deb" \
  --role clean_app=/opt/codex-desktop \
  --log-file "$RUN/package-verification.log" \
  --app-root /opt/codex-desktop --require-running \
  -- "$SKILL/scripts/verify-package.sh" "$REPO/dist/codex-desktop_<version>_amd64.deb"
```

The same shape serves every phase: writable roles under `$RUN` (or, for the
repository-bound `top_target`, `nested_target`, `output_app`,
`transaction_parent`, `package_root`, and `output_dir`, under the checkout as
the matrix requires), one new log per phase under `$RUN`, exact argv after
`--`. A role that does not exist yet is fine when its parent is run-owned; the
guard sizes what exists and creates nothing. Keep `$RUN` in the run record so
finalization can name what it removes.

Guard JS/skill fixtures, an isolated Waza result when its separate provider gate
permits it, Rust tests, Rust Clippy, native release helpers, every isolated
inspection, full inspection, every standalone source-release build, dirty candidate build, candidate artifact
verification, clean app build, updater/package preparation, final package and
canonical package verification.
An official AGY ACP binary acquisition also uses the dedicated phase; the
guard checks capacity and runtime health, not archive provenance. The caller
must pin the exact registry version, Google download URL and observed archive
SHA-256, reject unexpected archive members, and verify the extracted
executables before promoting them to their user-local versioned path. No provider
session or authentication call is part of acquisition.

The composed CLI build reached 22.65 GiB of allocated output with a warm
Cargo target. Budget 26 GiB plus the separate reserve. Record the observed allocated-byte high water and
raise the policy through source and fixtures before another run if evidence
exceeds it.

Use a distinct non-running path for the dirty candidate and another for the
clean final app. Never rebuild a running target. Before switching, verify the
replacement fully, stop only the exact owned candidate process, and launch the
replacement through the loaded sandbox profile. After the final package is
verified, restore the installed Community runtime before exact generated-
artifact cleanup.

## Failure And Cleanup

`ok=false` or `attention_required=true` prevents every new materializing
command; an active runner first terminates its owned command group under the
identity rules above. Use a live attention capability when available;
otherwise stop and report the blocker. A timeout, default, absent user, or
missing attention surface never starts work.

Read the report's `state` before treating that stop as latched. The runner
refuses a malformed invocation in its argument parser, before it validates the
log path, inspects capacity, starts a sampler, or spawns anything:

```json
{ "ok": false, "attention_required": true, "state": "invalid-request",
  "message": "Guarded execution requires exact argv after --" }
```

That report carries no `phase`, `preflight`, or monitor evidence, opens no
log, and records nothing on disk: nothing was guarded, so nothing is latched.
It is the caller's error, not a guard fault. Correct the argv named in
`message` (a missing or empty `-- <command> <arguments>`, an unknown option,
a relative role, repository, or log path, a reused log path) and invoke the
runner again; the corrected invocation is the first guarded attempt, not a
retry after a stop. Do not answer an `invalid-request` by running the command
unguarded, and do not stop the run for it.

Every other stop is real and holds. `preflight-blocked` carries the capacity
or runtime `preflight` evidence and still spawned nothing; resolve the named
shortfall (storage, reserve, runtime health) before any materializing command.
An `attention-required` result can also occur before spawn if capacity
measurement fails, for example when a shared cache entry disappears during
`du`; inspect the report and do not invent command or cleanup evidence.
For a spawned command, retain its exit, signal, sample and postcheck evidence;
each stop is terminal for that attempt.

When the owner has explicitly authorized recovery from ordinary test or
documentation assertion failures, a `command-failed` result can be corrected
and retried under that authorization only after healthy resource and runtime
checks, confirmed empty process group and cleanup, and identification of the
failed assertion. Preserve the first result and use a new exclusive log. That
authority does not waive a resource violation, monitor failure, ambiguous
process identity, or uncertain cleanup. A general request for parallelism is
not such an authorization. The hold also applies to commands that copy or
otherwise materialize instruction mirrors; make the correction through the
authorized lane and do not silently continue other materializing commands.

Verification helpers own only their exact temporary workspace and must remove
it through `finally`/trap behavior on success and failure. Residual workspace
presence fails the phase even when free space remains above reserve. The guard
never authorizes automatic artifact deletion; route any cleanup through
[cleanup](cleanup.md).

Record observed allocated-byte high water after each successful phase. If it
exceeds the current envelope, stop, raise the applicable constant/formula and
rerun deterministic guard fixtures before another materializing command.
