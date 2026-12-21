# Codex project skills only

Opt-in policy for automatic local project skill discovery: Codex reads
`.codex/skills` between the project root and current working directory, instead
of additionally reading `.agents/skills`. Existing project config roots retain
precedence; overlapping paths are deduplicated by the upstream loader.
Personal (including `~/.agents/skills`), system, admin, plugin and explicitly
supplied extra skill roots retain upstream behavior. `.claude/skills` is not an
automatic project root in this pinned upstream loader. Other harness mirrors
remain on disk and are not modified.

## Enable and build

Add `project-codex-skills-only` to the enabled list in the local
`linux-features/features.json`. It is disabled by default and does not enable
structured decisions or attention alerts. It requires a new source CLI build;
changing configuration alone cannot fix an already running app.

Use the guarded source-build workflow documented in
[structured-user-decisions](../structured-user-decisions/README.md), running
`bash linux-features/structured-user-decisions/build-source.sh`. That builder
produces one composed candidate containing both independently gated policies.
The legacy `CODEX_STRUCTURED_USER_DECISIONS_*` candidate/provenance/digest
variables are shared intentionally. Record the emitted binary SHA-256 and pass
it to packaging as `CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256`.

The source is pinned to `rust-v0.179.0-alpha.5.1`, commit
`57b32ed83238b3c8fdad56b4049dc4e7534ce341`. Receipt `patchSha256` hashes the
ordered concatenation of the structured-decision patch followed by this
feature's patch. Old single-patch receipts fail verification. Either feature
alone stages the same composed CLI and preserves the upstream rollback copy;
both together stage identical bytes. Update-builder carries both patch inputs
and the verified candidate even when only this feature is selected.

The current staging pair is signed stable `26.1215.41732` with official CLI
`0.179.0-alpha.5.1` and a composed candidate built from `0.179.0-alpha.5.1`. Both policies share the
real provider-free [native compatibility check](../structured-user-decisions/README.md)
and exact upstream rollback guard. That check does not establish installed
skill discovery or rendered user-decision acceptance.

Only this feature's launcher hook sets `CODEX_PROJECT_CODEX_SKILLS_ONLY=1`.
Without the flag the source CLI preserves upstream skill discovery. Existing
skills caches may require a fresh app/task after installing a new package.

## Acceptance

Run the adjacent Node tests, structured-decision staging tests and package-common
tests. Verify patch application against the pinned source. Before release,
compile the skills crate tests and CLI, exercise each feature alone and both
together, and inspect supported package/update-builder outputs. In an installed
fresh task, confirm each mirrored project skill appears once in the slash menu
and model catalog, nested project skills appear once, personal/system/plugin
skills remain available, and disabling this policy restores upstream behavior.
Source tests do not establish compiled or installed acceptance.

### Source verification (2026-09-25)

The adjacent Node suite, structured-decision suite and package-common suite
passed 37 tests; one existing full-checkout patch test was skipped because that
checkout was not supplied. The new patch separately passed `git apply --check`
and application against `host_roots.rs` fetched at the prior `0.159.0` pin.
Shell syntax checks passed. Tests use fixture executables for staging: they
prove digest rejection, rollback preservation, both staging orders, and packaged
patch-input consistency, not compiled CLI behavior. The full compiled loader,
real package formats and installed slash-menu/model-catalog acceptance above
remain pending for the next build.
