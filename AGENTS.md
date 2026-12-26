# Working on Rosterloom

More specific nested instruction files override this file for their subtree.

Rosterloom is an independent Linux distribution built from OpenAI's signed
stable `chatgpt` package. The Debian package and launcher are `rosterloom`,
the install root is `/opt/rosterloom`, and the desktop name is **Rosterloom**.
Prior maintainer testing used Ubuntu 24.04 amd64. The source-only preview
requires its own build and launch checks. Arm64 and other inherited packaging
recipes remain unverified for this preview. Gentoo and Nix/NixOS are unsupported.

In Codex Desktop, when ACP grant tools are available, load the packaged
`acp-client:acp-client-orchestration` skill and complete its current-turn
routing check before choosing a delegation surface.

For Desktop task identity, terminal placement, handoffs and shared UI, follow
the packaged [Desktop task coordination skill](plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md).
For headed tests, follow its [profile and clipboard isolation guidance](plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/headed-ui.md).
Before a Rosterloom close, restart or install handover, follow the
[pre-restart work drain](.codex/skills/codex-desktop-custom-build/references/live-test-prerequisites.md#pre-restart-work-drain).

## Source and packaging

- Verify the signed APT metadata with the pinned key, then verify the index
  and package before extraction. Apply the same checks to supplied local
  packages. Extract the data archive without running upstream maintainer scripts.
- Keep the official runtime and bundled tools. Preserve the original
  `resources/app.asar` bytes when no core or enabled feature patch applies.
  Require a reproduced launch or work blocker and a regression test for
  a core patch.
- Keep optional changes in `linux-features/` with a manifest, README and
  focused validation. Descriptors default to off. The release profile is a
  separate selection used for fresh release builds.
- Edit the source owners in the [repository map](docs/agents/repository-map.md).
  Keep generated app trees, packages, local feature settings and Cargo
  output out of source changes.

## Changes and checks

Before any maintainer build or retry, pass the [integrated terminal
gate](.codex/skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md#integrated-terminal-gate)
in the current task’s background Workbench terminal. Run all stages there
without bringing the chat to the foreground. Only request visibility when
interactive sudo authentication is actually needed.

Before a maintainer build, complete the mandatory
[ACP runtime refresh](.codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md#mandatory-pre-build-refresh).
Run `node scripts/build-workflow.mjs check-acp-refresh --track-upgrades`
before changing installed runtimes and again after verifying the new pins.
Stop on a blocked check. Include other chats and idle
follow-up sessions when checking for use of an affected adapter or CLI.
Update installed ACP adapters and CLIs through their supported channels,
verify the executables Desktop resolves, and align the source version pins
and install guide. A maintainer build request authorizes this refresh and
local commit of the matching pins and guide. Honor explicit owner exclusions
and commit any required pin and guide changes before selecting build inputs.

For an enabled composed CLI policy, check the exact bundled Codex CLI in the
verified upstream package before application extraction. Resolve version drift
and verify the pinned helper against the signed app before starting assembly.

Read the [contribution guide](CONTRIBUTING.md) before editing. Preserve
unrelated work, limit edits to the assigned scope and choose focused checks.
Request explicit authorization before running a full suite, building an app
or package, stopping a running application, or restarting it. Treat installation,
publication and provider calls as separate actions.

Treat requests to verify a specific change as requests to run the relevant check.
A request to review a working-directory change, local diff, commit, branch, or
named files assigns the review and its verdict to the current agent.

## Skill ownership and portability

Keep project-specific instructions with their source owners. Use the
[ACP runtime lifecycle](.codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md)
for installed adapters and provider routes. Update the mirrored copies under `.claude/skills/` and `.agents/skills/`
when changing shared instructions. Avoid unquoted colons in `description`
values in skill frontmatter.

## Runtime failure triage

Check the exact checkout, runtime version and documented recovery path before
treating a setup or tool failure as an application defect.

## Violation correction

Stop the affected action, explain which instruction or evidence was missed,
and verify the correction before resuming. Update the owning instruction when
the request includes instruction maintenance.

## Communication

State the exact target and outcome of verification. Report pending checks
and get authorization for any separately controlled effect.

- For multi-step orchestration or an owner-requested task list, maintain a
  live task list. In Desktop, discover both tools by exact name, including
  deferred tools. Read with `desktop_task_list_read` and record each state
  change with `desktop_task_list_update`. Verify availability before declaring
  either tool missing. If no native task list can be updated, explain the
  limitation and maintain a user-visible checklist in the current task record.
  Never present stale or unobserved work as complete. See
  [the live task-list contract](.codex/skills/work-orchestration/references/live-task-list.md).

## Security and privacy

Keep authentication material, local paths and private logs out of tracked
files and reports. Redact diagnostic excerpts and preserve existing notices
when changing or distributing source.
