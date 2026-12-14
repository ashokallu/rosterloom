# Repository guide

This project maintains the source for **Rosterloom**, a community Linux
wrapper around the signed OpenAI ChatGPT Desktop package. The [README](README.md)
covers the Ubuntu 24.04 amd64 source preview, installation and attribution.

## Finding the source

- The [repository map](docs/agents/repository-map.md) points to the upstream
  verifier, launcher, feature descriptors, packaging and updater.
- The [architecture guide](docs/architecture.md) explains how the signed
  package becomes a local app tree and a Debian package.
- The [build and packaging guide](docs/build-and-packaging.md) covers
  prerequisites, release-profile inputs and verification.
- The [contribution guide](CONTRIBUTING.md) covers development changes and
  focused checks. See [repository instructions](AGENTS.md) for constraints.

- For Desktop tasks, terminals, and Computer Use, see the packaged
  [Desktop task coordination skill](plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md).

## Runtime identity bootstrap

The package and launcher use `rosterloom`. The launcher starts the upstream
runtime from the Rosterloom install tree. Consult the
[ACP runtime lifecycle](.codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md)
when checking adapter versions, profile bindings and process custody.

## Review and publication ownership

Prefer target-specific checks once the changed surface is known. Ordinary file reads, text searches, and read-only Git inspection do not need a
publication approval. Release commits and remote publication are separate
actions. Source checks, package inspection and a launch on the target desktop
are separate evidence. Use `Pending Verification` for unproven claims.

Use the [upstream sync workflow](docs/sync-rosterloom-upstream.md) to publish
the reconciled tree with the verified upstream parent and keep private
development history local.

## Codex Council

Projects can configure the optional ACP agent panel for their selected agents.
See the [Ubuntu ACP setup](docs/agents/acp-host-checklist-ubuntu-24.md)
and [workspace permissions](docs/acp-access-and-sandbox.md).
