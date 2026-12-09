# Repository council

The tracked [agents.json](config/agents.json) controls which ACP agents this project
loads. Set a kind to `enabled` to load and show it, `disabled` to hide it, or
`paused` to show it as paused without loading it. Missing entries default to
disabled. After editing, use **Refresh council** to apply the change.

This directory contains this repository's council preferences, the Main-only `orchestrator.md` policy, and six peer role
briefs for optional Codex Desktop ACP use. Configuration/setup alone does not
route every request through the council; Codex CLI uses ordinary workflows.
Follow the [approved principles](roles/principles.md): enabled ACP roles with no
available eligible agent hold/queue/reassign; when `Main` is explicitly checked
for a role (`mainExecutionRoles`), Main must assume that role and read its brief;
when `Main` is not checked for unselected roles (or the council is empty), Main
performs its non-delegated task work directly without needing to assume a council
role or read role briefs (optional) while using the enabled ACP role agents.
The [repository contract](../repo.md#codex-council) and shipped
[setup guide](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-setup.md)
own orchestration and setup. The
[council loop](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-loop.md)
owns phases, critic gates, revision loops, and independent review.

Each seat's brief explains its role in the council, its working boundaries,
and the evidence it must return. The coordinator sends the assigned brief
at session start, linked replacement for a closed session, or permitted role
transition, as specified by the role-routing contract. After that exact session
returns a completed reply to a prompt containing the brief, unchanged same-role
follow-ups need only the changing task packet. Send the brief again after a
brief edit, reported context reset or compaction, or observed role drift. The
brief is project guidance; it never grants provider access or writes. The host
does not currently deliver these briefs automatically.

## Layout

- `README.md` and `.gitignore` stay here, as does the generated model catalog.
- `roles/` holds the Main policy, principles, the six role briefs and
  `references/`.
- `config/` holds `role-policy.jsonc`, `config.jsonc`, its example, `agents.json`, the brief
  baselines and the optional personal `local.jsonc`.
- `setup/` holds the ACP install guide.

Projects that keep these files at the top level still load. Keep only one copy
of each file: the loaders reject a file found in both places. A personal
`local.jsonc` left at the top level still applies. A build without folder support
reads only the top-level files.

From the Rosterloom checkout, preview a migration for another project with
`node scripts/acp/council-migrate-layout.mjs --project-root /path/to/project`.
Add `--apply` after installing a build with folder support. The command moves
the existing bytes and removes old duplicates only when the SHA-256 hashes
match. A differing destination blocks the migration and reports both paths.
Review any links that used to point to the old locations.

In **Manage council → Saved council**, **Save as project favourite** creates
or updates `config/favourite-council-config.jsonc` with the current choices and
role assignments. Confirm the project folder in the native picker when saving.
**Use favourite** loads the project file when it exists and
uses the Desktop favourite when it is absent. A favourite fills a draft.
Send still checks current availability and requests access for the turn.

Set `quorum`, `width`, `parallel-agents` and Workhorse `auto-writes` in
`config/role-policy.jsonc`. Both Load project council and Use favourite use
the current project's role policy. Old limit fields in the roster, local
override, and favourite are ignored. Use `--init --refresh-docs` to add a
missing policy file with the built-in defaults.

## Main project policy

Main Codex reads [.codex-council/roles/orchestrator.md](roles/orchestrator.md) before
role-assigned council coordination. Unassigned direct ACP work needs no council. Only Main
loads the whole policy; other roles follow their brief and relevant sections.
This is an owner-editable workflow policy, not an ACP seat or a source of grants.
Keep workflow preferences here instead of expanding shared `AGENTS.md`.

A regular, readable, nonempty policy with no symlink traversal is required for
that loading path. Missing policy is advisory for declaration `--check`, while
the affected granted dispatch remains held. The config module exports
`loadOrchestratorPolicy(projectRoot)` for a validated read of the actual text.
New initialization copies the Main template once; existing projects add it
without overwriting choices using the setup guide. Plugin updates do not replace
project policy. Source checks do not prove future model consumption.

## Workflow reference

[roles/references/paired-role-workflow.md](roles/references/paired-role-workflow.md) retains
its filename and useful anchors for selection, proportional assignments,
optional comparisons, author repairs, recovery, feedback and timing. A role is a
capability, not a mandatory stage or paired tournament. Verification is required;
discretionary review states purpose/interaction coverage, including zero when
justified. Explicit safety/domain and full-scope obligations remain binding.

The shipped portable briefs derive from local guidance without importing Linux
application sections, project standing authority, roster or task history. Existing
projects are never silently overwritten by a plugin update. Exact old transform
anchors and contrary test pins need a separate executable/test followup; do not
retain contradictory active instructions to make them green.

## Install and select ACP agents

Install the agents you want with their vendor's instructions, and make their
commands available to Rosterloom on the desktop session's `PATH`. Common
locations include `~/.local/bin`, `~/.mimocode/bin`, `~/.minimax-code/bin`,
`~/.grok/bin`, and your Node version manager's global bin directory. The exact
version tested by the current build is displayed in the agent card; newer or
older installed versions can be tried and version differences are shown there.

| Agent | Executable used for detection | Installation and adapter |
| --- | --- | --- |
| Antigravity | `agy_acp_server.par` | [Antigravity ACP server](https://zed.dev/acp/agent/antigravity-acp); keep its `localharness_external` companion beside the server. The separate `agy` CLI is not this server. |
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

From a project that has `.codex-council/`, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-agents --project-root "$PWD"
```

This checks for the executable names above and writes `config/agents.json`: detected
agents without an existing choice become `enabled`; missing agents become
`disabled`. Existing enabled, disabled and paused choices stay unchanged. It
does not install software, authenticate, or make model calls.
Presence alone does not prove that the adapter, sign-in or session is ready;
the Control Panel reports those results. Edit the tracked file to choose different
project settings. The open picker reflects saved changes. For install commands and
tested versions, see the [ACP adapter and CLI guide](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/ACP-INSTALL.md).
New projects receive the guide as `.codex-council/ACP-INSTALL.md`; this one keeps
it at [setup/ACP-INSTALL.md](setup/ACP-INSTALL.md). After
updating Desktop, add `--refresh-docs` to the installed `--init` command to
replace the guide with the packaged version. Review the resulting Git diff
if you track the file. Rerunning plain `--init` validates an existing council
without writing to it.

Use `--init --refresh-briefs` to update the shipped role guidance safely. It
updates files that still match their recorded packaged baseline and preserves
project edits. It reports any file where the project and package both changed,
or where a differing project file has no recorded baseline. The command exits
with status 1 when it reports a conflict. Compare those files with the packaged
copies and carry over the changes you want.

Track `config/.brief-baselines.json` with the council so other checkouts can identify
the packaged baseline. You can combine `--refresh-docs` and `--refresh-briefs`.
Both preserve `config.jsonc`, `local.jsonc`, `agents.json`, and the model catalog.

## Choose Seats And Models

Run from the repository root to refresh the local model and effort reference:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-catalog --project-root "$PWD"
```

The command reads this project's `config/agents.json` and checks only agents marked
`enabled`. It reports each check and identifies paused, disabled and omitted
agents that were skipped. Paused agents remain in the catalog as paused
entries without discovery. The absolute path works without adding the installed
CLI to PATH. Discovery may contact metadata endpoints but sends no inference
prompts. Read the timestamp and each agent's discovery status in
`model-catalog.jsonc`; a partial catalog is not proof that every route is ready.
After the first refresh, the terminal lists added and removed models and
changed efforts against the previous catalog. Agents whose discovery is paused,
unavailable or empty are reported as not compared. Output uses color on a
terminal; set `NO_COLOR` to disable it.

The owner selects seats in `config/config.jsonc` by copying exact `agent`, model
`slug`, and reasoning-effort `id` strings from that catalog. Empty effort,
`off`, `none`, and `default` are distinct values. A null effort list means
unknown. Inspect effective base/local role blocks; do not infer today's roster from setup defaults. Architect quorum zero
disables architecture; set a positive quorum when enabling that role.

Use the [orchestrator contract](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/orchestrator-contract.md)
for Smart Council routing and the [declaration contract](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-loop.md#declaration-and-briefs)
for exact quorum, width, parallel-agents and rank semantics. Default to one
executor for the current assignment, with justified independent review or
separable helpers; caps are not targets. The resolver currently selects up to
the configured parallel cap. Report that mismatch when it exceeds the useful
assignment or approved budget, rather than changing owner preferences.
Quorum and complete-result barriers remain mandatory.

Validate from the repository root:

```bash
node scripts/acp/council-config.mjs --check "$PWD"
node scripts/acp/council-config.mjs --check-catalog "$PWD"
```

The first checks the declaration and briefs. The second compares selected
tuples with the local catalog; with empty seats it checks no selections.
Neither command proves current-turn grants, admission or live acceptance. Exact
write gates remain mandatory. Valid effective zero-seat configuration is empty;
populated unavailable or missing/invalid/unknown configuration holds the selected
assignment. Missing tools/grants/roles/admissions do not make it empty or allow
Main takeover. Ordinary non-council authorization remains separate.

Current resolver/checker fan-out, mandatory phases, parent fallback and generated
comments remain legacy limitations. Role instruction files are fully editable;
agents use the project files and never read or compare packaged role templates.
A desired route they cannot express is held; no raw-call bypass, fabricated
recovery, extra staffing or false pass. Documentation alignment is not
executable/installed adoption.

## Local and tracked files

Commit the configuration, Main policy, peer role briefs, the `roles/references/`
directory, this guide, and `.gitignore`. The
generated `model-catalog.jsonc`, legacy `model-catalog.json`, and optional
`config/local.jsonc` are ignored. The JSONC header repeats both regeneration commands;
refresh replaces its contents and comments while preserving owner config.
The checker prefers JSONC and reads legacy JSON only when JSONC is absent.
An invalid JSONC file fails instead of falling back. Older installed generators
still write JSON, so use the source command above until the updated build is
installed. Overlay
role blocks replace the corresponding base blocks entirely. Keep credentials,
task grants, and round evidence outside the tracked preferences.

The first live round remains Pending Verification until selected seats,
current-turn grants, exact admissions, actual artifacts, independent verdicts,
and the required completion checkpoint are verified in the installed harness.

This checkout uses version 2. See the [migration guide](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-setup.md#version-1-migration)
for existing projects and overlays. Read the [role routing table](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/role-routing.md)
before substantive work. Source validation does not update an installed picker.

The [outage policy](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/outage-recovery.md)
preserves healthy work, completed evidence and writer safety when sessions or
providers fail. Recover only the bounded remainder and queue, reassign within policy or hold
when no eligible route remains in a populated council. Retain required proof and reconcile uncertain writers.
