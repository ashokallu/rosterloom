# Scripted Build Checkpoints

Use these checkpoints for a Debian build. A build is separate from installing,
restarting or running an agent against a live provider. Check the current
command help and report each result at the level actually exercised.

## Integrated terminal gate

Before runtime refresh, preparation or any resumed build, open or reuse the
integrated Workbench terminal for the current task in the background. Create
with `activate: false` and bind commands and readback to the exact terminal ID.
No foreground chat is required for routine builds, refreshes, audits or retries.
Run `node scripts/build-workflow.mjs check-build-terminal` there. Continue
only after `BUILD_TERMINAL_READY`. Run all checkpoints in the same terminal.
An external shell or agent PTY cannot substitute.
For sudo runner commands, the checkout owner must be able to read the
Workbench ancestor process records in `/proc`. If those records are hidden,
the terminal check stops before cleanup or assembly.

If blocked, stop before cleanup or assembly. Verify the matching installed
[audit helper](cleanup.md) and its helper-only noninteractive sudo rule. If
authorized setup needs interactive sudo authentication, only then request
the foreground chat, show the exact terminal and verify the prompt before
asking the owner to authenticate there. Keep credentials out of chat and rerun
the gate. Passing this check never authorizes a build, installation or restart.

## Inputs

- Complete the [mandatory ACP runtime refresh](acp-harness-lifecycle.md#mandatory-pre-build-refresh)
  before preflight. Verify installed versions and reconcile the source pins
  and install guide on the exact build checkout.
- When Structured user decisions or Project Codex skills only is enabled,
  verify the two Codex CLI inputs separately before app extraction or ASAR
  inspection. Extract the bundled CLI from the verified signed package and run
  `linux-features/structured-user-decisions/stage.sh --check-upstream BUNDLED_CODEX`.
  This checks the allowed upstream rollback CLI. Verify the patched replacement
  against the source pin and provenance from
  `linux-features/structured-user-decisions/build-source.sh`. These inputs can
  have different versions. Before announcing a blocker or starting a port,
  identify which check failed and report that check's expected and observed
  values. The source builder and controller preflight both require the
  candidate's isolated startup-configuration, Desktop stdio launch, and
  read-only configuration and account RPC checks. After app assembly, the
  controller also runs one offline code-mode call through the staged `codex`
  and the signed `codex-code-mode-host`. On every CLI port, inspect
  the current launch arguments and run the provider-free native compatibility
  check with both exact binaries and signed Desktop archives. Verify the
  existing authenticated account mode and model catalog through read-only
  requests when validating an installed Desktop route.
- Use a clean committed source revision and the selected feature configuration.
- Confirm the planned Debian package name and installation root match the
  distribution, and that the package verifier expects that identity. If an
  identity check fails, inspect the artifact with `dpkg-deb -f PACKAGE Package`
  and identify the failing expectation before reporting a packaging defect.
- Verify the official stable package through the pinned InRelease key,
  Packages metadata and package SHA-256. Never execute upstream maintainer
  scripts or treat a `latest` URL as a trust root.
- Discover the reference app and package, source-recorded prebuilt helpers,
  ASAR tool and updater from the machine. Verify their provenance and bytes.
- The prebuilt updater must also be at least as new as the Cargo manifests and
  updater sources, as packaging requires. Cargo can reuse an older binary;
  rebuild it when necessary instead of only changing its timestamp.
- Stage the ACP scope-gate helper as a single-link, non-symlink executable
  owned by the build user or root, with no group/other write or privileged
  mode bits. Do not hard-link this input; preflight rejects unsafe sources.
- Check disk headroom and bind the running app root when applicable. Keep large
  scratch on disk, not `/tmp`; use a short private `TMPDIR` for Unix sockets.
- Check the staged ACP adapter and runtime lifecycle for enabled features. A
  model or reasoning effort does not need a signed ACP record or a separate
  read/write campaign to be included.
- When the source includes ACP implementation changes, require a passing
  [direct ACP backend gate](../../../../docs/agents/validation-playbook.md#direct-acp-backend-gate)
  before starting the build checkpoints. Confirm the evidence matches the
  source being built. Provider checks run separately with explicit authority.

## Commands

For a new private saved specification use `python3 scripts/build-runner.py
prepare --help`; for a previous one use `prepare --from ... --run ... --output
...`. Prepare as the repository owner. Use `python3 scripts/build-runner.py
run --help` for the available run and cleanup options. Cleanup remains a
separate authorized effect; never infer it from permission to build.

The underlying checkpoints are available through:

```bash
node scripts/build-workflow.mjs --help
node scripts/build-workflow.mjs init --run "$RUN" \
  --mode strict-final \
  --upstream-deb "$UPSTREAM_DEB" --signed-dir "$SIGNED_DIR" \
  --reference-app "$REFERENCE_APP" --reference-deb "$REFERENCE_DEB" \
  --prebuilt-root "$PREBUILT_ROOT" --asar-bin "$ASAR_BIN" \
  --updater "$UPDATER_BINARY"
node scripts/build-workflow.mjs preflight --plan "$RUN/plan.json"
node scripts/build-workflow.mjs build-app --plan "$RUN/plan.json"
node scripts/build-workflow.mjs package --plan "$RUN/plan.json"
node scripts/build-workflow.mjs verify-package --plan "$RUN/plan.json"
node scripts/build-workflow.mjs finalize --plan "$RUN/plan.json"
node scripts/build-workflow.mjs handoff --plan "$RUN/plan.json"
```

Use discovered absolute paths; add the current running-app option when needed.
Run one checkpoint at a time and stop on a failure. The workflow owns its
resource guards and verifies the package against the planned source and staged
payload. A changed source, feature configuration or input needs a new plan.
Do not delete failed evidence or silently switch to an unguarded build.

Use the runner's `recover-init`, `recover-package` and `resume-cleanup` help for
supported recovery. Preserve the failed run and apply cleanup only within the
authorized scope.

## Completed package storage recovery

When a verified package needs storage recovery, use the saved runner's
`recover-package --help` or `resume-cleanup --help`. Preserve the package and
failed-run evidence, and perform cleanup only within the authorized scope.

## Handoff

Follow [next-build storage closeout](cleanup.md#next-build-storage-closeout).
Check the fresh source/plan/package-bound capacity result and retained paths.
The projection assumes absent future output paths. Resolve any restricted
process audit before retrying cleanup. If `BUILD_NEXT_BUILD_CAPACITY_HELD`
is reported, share the verified install command and flag the storage hold.

Report the retained package path and verification result. Copy the handoff's
`ownerInstallCommand` or runner's `installCommand` verbatim. It points to a
checksum-verified copy under `/var/tmp` that grants `_apt` directory traversal
and file read access. Keep the build tree private. If staging fails, check
free space, the `acl` tools and filesystem ACL support before retrying handoff.
Do not substitute the private package path or disable APT sandboxing.

Do not claim installed
or live-provider behavior from source or package checks. Installation, restart,
provider calls and destructive cleanup require their own task authority.
