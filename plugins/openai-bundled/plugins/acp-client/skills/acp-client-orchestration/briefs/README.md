# Project council

This directory contains editable workflow preferences for optional Codex Desktop
ACP use: the [Main policy](orchestrator.md), six specialist briefs and the
[paired workflow](references/paired-role-workflow.md). Setup and configuration
alone do not activate ACP, select models or grant any effects. Codex CLI uses
ordinary workflows for non-council work; loss of tools after selection is held.

## Project-owned documents

- [Install ACP agents](ACP-INSTALL.md): adapters, CLIs, versions and eligibility retry.
- [Project config example](config.jsonc.example): starting point for the shared `config.jsonc`.
- `local.jsonc.example`: copy to the gitignored `local.jsonc` for whole-role overrides.
- [Investigator](investigator.md): evidence and diagnosis.
- [Planner](planner.md): independent executable plans and author-owned repairs.
- [Architect](architect.md): independent designs and author-owned repairs.
- [Critic](critic.md): full-artifact judgments, scores and attributable feedback.
- [Workhorse](workhorse.md): bounded implementation and validation evidence.
- [Code Reviewer](code-reviewer.md): full-submission, identity-bound verdicts.

Main reads its policy before council coordination, and the paired reference for
the actions it governs. A specialist receives its own brief and relevant
constraints, not the whole instruction tree. Prompts are human-visible: use
readable Markdown and preserve exact protocol payloads.

Choose assignments from outcome, uncertainty and required evidence, then real
capacity. Verification is universal; discretionary review states purpose and
interaction coverage with no universal count. Explicit full-scope/safety duties
remain binding. Comparisons are optional task choices, not inherited role stages.
Main handles non-delegated work without requiring an off role or brief; explicit
`mainExecutionRoles` assignments require their role briefs. Enabled unavailable
or unknown ACP assignments hold/queue/reassign and never transfer to Main after
tool/grant loss. Main self-review is not independent approval. No producer exception.

The initializer leaves seats empty and grants no effects. Role files are fully
editable project instructions; generated comments and the current checker retain limitations; unsupported
routes remain held. Source documentation alone is not installed adoption.

## 1. Install or update ACP agents

Install the agents you want with their vendor's instructions, and make their
commands available to Rosterloom on the desktop session's `PATH`. Common
locations include `~/.local/bin`, `~/.mimocode/bin`, `~/.minimax-code/bin`,
`~/.grok/bin`, and your Node version manager's global bin directory. The exact
version tested by the current build is displayed in the agent card; newer or
older installed versions can be tried and version differences are shown there.

| Agent | Executable used for detection | Installation and adapter |
| --- | --- | --- |
| Antigravity | `agy_acp_server.par` | [Antigravity ACP server](https://zed.dev/acp/agent/antigravity-acp); the separate `agy` CLI is not this server. |
| Claude Code | `claude`, `claude-agent-acp` | [Claude Code](https://docs.anthropic.com/en/docs/claude-code/getting-started) and [`@agentclientprotocol/claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp). |
| Codex CLI | `codex`, `codex-acp` | [Codex CLI](https://developers.openai.com/codex/cli) and [`@agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp). |
| DeepSeek Harness | `dsh` | [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh). |
| Grok Build | `grok` | [`@xai-official/grok`](https://www.npmjs.com/package/@xai-official/grok). |
| MiniMax Code | `mcode` | [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/installation.md). |
| MiMo Code | `mimo` | [MiMo Code](https://mimo.mi.com/docs/en-US/tokenplan/integration/mimo-code). |
| Muse | `muse` | [Muse SDK and CLI](https://github.com/meta-models/muse-code-sdk), including `@muse-code/sdk`. |
| OpenCode | `opencode` | [OpenCode](https://opencode.ai/docs/). |
| Pi | `pi`, `pi-acp` | [`@earendil-works/pi-coding-agent` and `pi-acp`](https://www.npmjs.com/package/pi-acp). |
| Qwen Code | `qwen` | [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/scripts/installation/INSTALLATION_GUIDE.md). |
| Mistral Vibe | `vibe-acp` | [Mistral Vibe](https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli). |

See [ACP-INSTALL.md](ACP-INSTALL.md) for install commands and tested versions.

## 2. Initialize the project council

From the project root, run:

```bash
/opt/codex-desktop/resources/cua_node/bin/node \
  /opt/codex-desktop/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs \
  --init --no-catalog "$PWD"
```

The initializer creates `.codex-council/` with the project config, example,
and role briefs. A new council starts with empty seats and every agent listed
as `disabled` in `agents.json`. Enable the agents you want to use there.

To check which agent executables are available to the desktop session, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-agents --project-root "$PWD"
```

This checks for the executable names above and writes `agents.json`: detected
agents without an existing choice become `enabled`; missing agents become
`disabled`. All listed choices remain unchanged. Edit the new scaffold to
enable the agents you want. Detection does not install software,
authenticate, or make model calls.
Presence alone does not prove that the adapter, sign-in or session is ready;
the Control Panel reports those results. Edit the tracked file to choose different
project settings; use **Refresh council** to apply them.

## 3. Generate the model catalog

After enabling your chosen agents, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-catalog --project-root "$PWD"
```

The command writes `model-catalog.jsonc`, the local model and effort reference.
It reads `agents.json`, checks only enabled agents, and prints each
check and the paused, disabled or omitted agents it skips. Paused agents stay
in the catalog as paused entries without discovery. The refresh may query
provider metadata but sends no inference prompts. It updates only the local
model catalog, not the project's agent or role choices. `council-catalog` needs `agents.json` to select its checks; without that file,
ordinary ACP use still offers available agents. Use the catalog's exact
agent, model, and effort IDs to fill seats in `config.jsonc`.

## Authority and customization

Apply this project's actual instructions and current owner direction. Portable
defaults do not import the template source project's repository rules, model
ranks, exclusions, history or standing permissions. Session cancellation and
closure require explicit owner authority or a separately adopted bounded rule;
copying this directory is not that permission. No document grants writes,
provider prompts, commits, builds, installation, restart or cleanup.

`config.jsonc` holds shared seats and reuse choices. `local.jsonc` is an optional
ignored override for those choices. Set quorum, width, Maximum at once
(`parallel-agents`) and Workhorse `auto-writes` in `config/role-policy.jsonc`.
Project favourites store choices and role assignments and use the destination
project's role policy. Old limit fields in the roster, override, or favourite
are ignored. Catalog files are local references, not admission proofs.
Run the loaded skill's `scripts/council-config.mjs --check <project-root>` after
an intentional edit; declaration validation is not live runtime acceptance.

Plugin and package updates leave the project council in place. For an existing
council, follow the [documented refresh command](ACP-INSTALL.md#tested-versions)
to add a missing `config.jsonc.example` or `config/role-policy.jsonc`. The refresh
preserves the roster, policy, local overrides, and any existing example. The owner may edit role instructions and their
frontmatter freely. Agents use the project files; they never read packaged role
templates or compare project files with them.
