# Structured User Decisions

This opt-in feature replaces the bundled Codex CLI with a locally built,
source-pinned `0.181.0-alpha.34` binary that adds `request_user_decision`. The tool uses
the app's native blocking user-input surface for either one non-secret answer,
an explicit `Approve`/`Decline` response, or provenance-safe steering feedback.
`attention-alerts` is enabled as a dependency so a decision that remains open
also keeps its audible attention behavior.

The feature is disabled by default. Enabling it does not build source during an
install or update. Build the pinned binary explicitly first:

```bash
linux-features/structured-user-decisions/build-source.sh
```

Official tag `rust-v0.181.0-alpha.34` has annotated tag object
`c665c81e556be4f14d0720e9c2290c03db85bf41` and resolves to source commit
`ca3330cf1adbff537f9e28969c3708981d73b88f`. The build script checks out that
commit, checks and applies both tracked patches, builds `codex` in release mode,
and verifies `codex-cli 0.181.0-alpha.34`. Use an existing upstream Git checkout
as a source mirror:

```bash
CODEX_STRUCTURED_USER_DECISIONS_SOURCE_DIR=/path/to/openai-codex \
  linux-features/structured-user-decisions/build-source.sh
```

The source build runs focused structured-decision and auth-binding tests in
`codex-core`, then the project skill-root policy test in
`codex-skills-extension`. It verifies that the policy test is discovered exactly
once before running it, so an empty test filter cannot pass validation.

The source requires Rust 1.99.1. Cargo output is retained under the repository's
`target/structured-user-decisions-cli` directory for incremental retries; set
`CARGO_TARGET_DIR` only to another directory beneath this repository's `target/`.
For a task-owned, already patched checkout under `tmp/worktrees/`,
`CODEX_STRUCTURED_USER_DECISIONS_PREPARED_SOURCE_DIR` reuses that checkout only
after private Git indexes prove its complete tree equals the exact source tag
plus both tracked patches. The same check runs again before publication.
Keep the Cargo target and the verified prepared checkout between builds. Before
rebuilding the same pinned version, reuse that checkout and target rather than
starting with a new source path; changing paths can trigger recompilation.

At verified maintainer package handoff, the build workflow can remove
superseded hashed Codex artifacts from the default target's `release/deps`.
It uses the union of Cargo artifacts reported by every compile and test command,
including reused files, and binds that evidence to the selected prebuilt CLI.
Only pre-existing files with a current replacement and an unchanged identity
are eligible. The current compiler cache and verified package are retained.
Cleanup skips when the evidence or cache changes, the target is busy, or the
process audit cannot verify it is unused. If the evidence cannot be initialized,
for example because the target is on a separately mounted filesystem, the build
reports it and continues without cleanup evidence. Hosts that need elevated process
visibility must have the matching standalone build-process auditor installed.

Then add `structured-user-decisions` to `linux-features/features.json` and run
the ordinary build/install workflow. The feature automatically includes
`attention-alerts`. Before that later staging run, independently record the
candidate SHA-256 printed by `build-source.sh` and supply that exact literal as
`CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256`. Do not derive it again from
the mutable candidate at staging time. Staging makes one no-follow private copy,
checks those exact bytes against the operator-bound digest and build receipt
before execution, keeps the original bundled CLI at
`.codex-linux/features/structured-user-decisions/codex.upstream`, and atomically
replaces `resources/codex`. The launcher sets only
`CODEX_STRUCTURED_USER_DECISIONS_ENABLED=1`; the new tool is otherwise absent.
Native package construction requires that same independently recorded SHA-256
again and verifies both the copied CLI and receipt against it before placing
them in the minimal update-builder. Before a later automatic rebuild, the
updater verifies the package-bound pair and supplies the receipt's SHA-256 to
the same staging contract; it never rebuilds the CLI or derives a replacement
expected digest from mutable candidate bytes.

Signed stable `26.1218.102019` bundles `codex-cli 0.180.0-alpha.5.1`. The
opt-in composed candidate is `codex-cli 0.181.0-alpha.34`. Staging
checks the bundled and replacement versions separately and verifies the
candidate digest and rollback receipt.
The installer checks the signed bundled version before full extraction for
either composed policy. The staging hook shares that check and records the
upstream backup's version and digest.
Repeated staging for both optional
policies requires the exact digest-bound candidate and a preserved backup of
the current upstream CLI. `upstream-provenance.json` binds the rollback copy's
version and digest.
Superseded upstream versions and changed candidate
bytes are rejected. The original upstream payload remains in `codex.upstream`.
Helper reuse binds the build script, patch-digest script and both composed Rust
patches to their original compilation commit. A changed staging-version pin or
documentation requires current staging checks, rather than recompiling
unchanged Rust inputs or changing the binary's source provenance.
Installed compatibility of the separately pinned candidate with this package
remains pending; input identity and staging checks alone do not establish it.

The source build runs `native-launch-check.cjs` before emitting the CLI and its
provenance. The build controller repeats the check against the exact pinned
candidate before app inspection or assembly. It validates Desktop's startup
options, configuration success and failure, the normal stdio launch, and
read-only configuration and account RPCs. It uses an empty profile with
network denied. After assembly the controller runs
`native-code-mode-pair.fixture.js` on the staged `codex` and the signed
`codex-code-mode-host`. After a port, also check the authenticated account mode and
catalog on the intended Desktop route without sending a model prompt.

The opt-in `native-compatibility.test.js` adds a separate provider-free check
using the real candidate and signed upstream binaries and ASAR. Supply
`CODEX_STRUCTURED_USER_DECISIONS_NATIVE_FIXTURE` with a JSON file containing
`candidate`, `upstream`, `codeModeHost` (the signed `codex-code-mode-host`),
`asar` (main archive), and `rendererAsar` (webview archive) objects, each with absolute `path` and independently recorded
`sha256`. Also supply the candidate `provenance` path and the
`asarTool` path to the installed `@electron/asar` API. Run that test through the
guarded JavaScript validation phase with an on-disk `TMPDIR`.

It checks actual protocol schemas, the current signed initialization builder,
real stdio initialization with Desktop's code-mode, remote control, analytics
and secret auth storage arguments, and read-only startup RPCs in
empty homes with network denied. Verify the startup arguments against the
current Desktop launcher when changing the CLI pin. The test also checks the
signed frontend's blocking state and correlated answer handler.
Staging replaces only `codex`, so a separate test runs one code-mode call through
the candidate and the signed host with a loopback fixture provider, and confirms
that the same call fails without the host.
The real `--print-startup-config` command must match upstream requirements JSON;
malformed configuration must return a structured error and a failing exit code.
Approval, decline, feedback, free text, cancellation and malformed question IDs
must retain their exact wire values; unknown requests cannot dispatch answers.
The check does not invoke a model or exercise authenticated Rust decision
execution. It does not prove rendered dialogs, installed lifecycle or the
separately tested journal/authorization behavior. Without the explicit fixture
it skips; a skipped check is not native compatibility evidence.

## Contract

- Root task only. Subagents never receive the tool.
- `approval` offers fixed `Approve`, `Decline`, and `Give feedback` choices,
  with no Other choice, default, or timeout. Choice-bearing `blocking_input`
  appends the same reserved `Give feedback` choice after up to three caller
  options. Caller option labels that collide with the reserved label are
  rejected.
- `Give feedback` opens a second, free-text-only native dialog inside the same
  tool invocation. Its answer returns `status=feedback` and remains feedback
  even when the literal text is `Approve`, `Decline`, an offered option, or
  other approval-like wording. Feedback steers continued work, grants no
  authority, and any later approval requires a fresh decision version.
- Post a complete standalone `Approval plan:` card or other required policy
  artifact inline with Markdown immediately before calling the tool. Use a
  labeled Markdown list for the card, and embed the actual preview when it is
  part of the decision; preparing a file or a
  digest does not post it. An ACP round retains its required `ACP round plan:`
  heading. The native question must be a
  short, friendly question about that immediately preceding artifact. Keep
  decision ids, versions, digests, and other binding metadata out of the
  question, and never copy the full unformatted artifact into that component.
  Those exact machine fields remain required tool arguments and internal
  binding inputs. After resolution, post a separate `Approval outcome:` card
  with the decision ID, version, result and artifact digest so the plan and
  outcome can be found together. The outcome card is agent prose; only the
  native tool result establishes the user's decision. Feedback never grants
  approval. The current decision tool validates the digest's format and binds
  it, but does not itself prove that the matching plan was posted.
- Every request requires a stable authenticated account and binds its derived
  profile, precise auth mode and auth revision with installation, host, thread,
  turn, tool call, mode, decision id, version, full artifact SHA-256, and a
  domain-separated digest of the complete prompt and options. Missing account
  identity fails closed; any credential revision invalidates this tool's replay
  and its trusted Guardian evidence. Legacy `request_user_input` evidence is
  outside this binding contract.
- Non-feedback resolutions use the trusted native user-input response. Guardian
  records the exact visible native question and answer byte-for-byte without
  truncation; it does not add hidden machine binding fields to the approved
  prose. Feedback is deliberately excluded from Guardian authorization
  evidence. Auth/profile identity and revision are checked before each
  presentation, immediately before the journal commit, and again before a
  result is returned.
- The private journal lives under
  `$CODEX_HOME/structured-user-decisions/<profile-hash>/`, rejects symlinks and
  unexpected owners or modes, uses an exclusive lock and atomic durable
  writes, quarantines corruption, durably blocks cancellation or owner loss,
  and replays only an identical resolved binding and typed disposition. Schema
  1 resolutions are migrated conservatively; missing or invalid dispositions in
  current records fail closed. Once corruption is
  quarantined, later calls remain blocked until an operator inspects and
  repairs the private journal; quarantine never becomes an empty-journal retry.
- Free-text answers are deliberately non-secret and are retained in task
  history and that private journal for replay. Core appends a non-overridable
  visible warning and suppresses this tool's argument/output bodies from
  diagnostic logging. Do not ask for credentials, tokens, personal data, or
  other secrets. Resolved entries are bounded to 256 and seven days; unresolved
  entries are bounded to 64.
- When tool absence is positively known before request creation, report the
  missing structured-decision capability and remain blocked; do not turn chat
  or a handoff into a plain-text decision channel. After presentation,
  malformed, cancelled, ambiguous, corrupt, identity-changing, owner-loss, or
  mismatched results remain blocked; `declined` is explicit denial. No later
  failure opens a second channel.

This is a local source patch, not an upstream-supported API. Rebuild and rerun
the full test suite for every upstream CLI update. Human and security review
are required before deployment or reliance on the approval path.

## Upstream integration points

The patch is mostly self-contained: `request_user_decision.rs`,
`request_user_decision_spec.rs`, and `structured_decision_journal.rs` are new
files. The parts that drift with upstream are the auth-revision bindings, so
check these when re-pinning:

- `AuthManager::auth_revision` in `login/src/auth/manager.rs` is added by this
  patch and is the source of every revision value below.
- `GuardianReviewEvidence` in `ext/guardian-reviewer/src/review_evidence.rs`
  stores bounded `GuardianUserInputRecord` entries and exposes
  `auth_bound_user_input_fragments`. `user_input_snapshot` and
  `authorization_version` take the current auth revision. Upstream still keys
  retained answers off `history.retained_context()`; auth-bound answers are
  appended only when their originating call remains in the history snapshot.
- Callers that must pass the revision: `guardian/prompt.rs`,
  `guardian/review_request.rs`, `guardian/score_authorization.rs`,
  `agent/control/guardian_root_evidence.rs`, `codex_thread.rs`, and
  `ext/guardian-v2/src/async_scorer/observation.rs`.
- `agent/control/guardian_root_evidence.rs` captures the authorization version
  and the auth-bound fragments from one snapshot. Fixed and elastic root
  candidates both include them as unordered trusted `UserInput` messages.
  `guardian-context/src/authorization.rs` carries the credential revision
  and decision count alongside the upstream root runtime identity.
- The patch widens `GuardianV2Extension::auth_manager` to `pub(super)`. Upstream
  keeps that field private and already exposes `event_sink` and
  `thread_manager` the same way; the widening is required because `score_tool`
  lives in a sibling module of the struct's own.
- Upstream removed the synchronous reviewer's separate prompt builder. Its
  trusted-answer evidence now flows through
  `core/src/guardian/prompt.rs::build_guardian_prompt_items_with_parent_turn`,
  so that one call site covers the reviewer path. If a future release
  reintroduces a reviewer-owned prompt, it needs its own revision argument.

Compile the crate tests, not just the binary: several patch hunks call
`Session` and evidence APIs only from test code, so `cargo check --bin codex`
cannot prove the patch is complete. Upstream runs tests under `cargo-nextest`
(process per test). Under plain `cargo test` one unrelated upstream case
overflows libtest's smaller per-thread stack, so use
`RUST_MIN_STACK=16777216`.

## Verification

```bash
CODEX_STRUCTURED_USER_DECISIONS_TEST_SOURCE=/path/to/clean/openai-codex \
  node --test linux-features/structured-user-decisions/test.js
```

The test checks the manifest, scripts, exact source provenance, patch
applicability, opt-in launcher output, fail-closed staging, forged receipts,
immutable-copy behavior, upstream backup, atomic replacement, and staged
version/provenance readback. The Rust patch also contains focused handler,
two-stage feedback/disposition, lossless Guardian evidence, auth-revision
filtering, telemetry redaction, digest, ownership, cancellation, corruption,
symlink, compatibility, and replay tests.

Disabling the feature and rebuilding restores the official package's bundled
CLI. For a staged candidate that has not been installed, the preserved
`codex.upstream` file is the bounded rollback artifact.

## Shared CLI composition

The source-pinned CLI also handles Responses providers that return an MCP call
as a single `namespace.function` name. It resolves that spelling only to one
existing, visible MCP runtime. Literal tool names take precedence; unknown,
ambiguous, hidden and non-MCP targets remain unresolved. The canonical tool
identity reaches the existing hooks, approval and execution path with the
original call ID and arguments. Properly namespaced calls and Code Mode retain
their existing behavior. The source build runs the `flattened_mcp_` regression
cases before producing the CLI; an older binary needs a fresh source build.

The builder also applies the independently gated
[project skill-root policy](../project-codex-skills-only/README.md). Neither
feature enables the other's runtime behavior. `patch-digest.sh` binds both
patches in order; old single-patch receipts require a fresh source build.
The candidate path and `CODEX_STRUCTURED_USER_DECISIONS_*` variables remain the
shared staging interface for either feature alone or both together.

## Nix

The flake does not build the composed CLI, so Nix package, Home Manager and
NixOS selections reject this feature during evaluation. See
[Nix](../../docs/nix.md).
