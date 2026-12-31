# Install ACP agents

The Desktop package ships its own integration code. It does not install any
provider's CLI or separately distributed adapter. Install only the agents this
project needs. A new council lists every agent as `disabled` in `agents.json`,
so no provider loads until you enable one. Reading this file grants no authority
to install software, sign in or call a provider.

Install or update your agents first, initialize `.codex-council/` for the project,
then [generate `model-catalog.jsonc`](#retry-eligibility).
Use the [project config example](../config/config.jsonc.example) to fill seats in
`config.jsonc` with exact IDs from the catalog.

## How these instructions were checked

Checked on 2026-12-14 against the package registries, publisher releases, and
ACP registry. A published version does not establish that your installation
can sign in or start a session. Review vendor scripts before running them.

Where this file lists no public command, use the linked official vendor or host
route. Do not substitute a package with a similar name.

## Before you start

The `npm` commands need Node.js and `npm`. Confined routes also use
`bubblewrap` and `socat`. Commands must be on the desktop session's `PATH`.
Common locations are `~/.local/bin`, the global npm bin directory,
`~/.grok/bin`, `~/.mimocode/bin` and `~/.minimax-code/bin`.

## Tested versions

Use the exact versions below when setting up an agent for this build. When a
vendor only offers a rolling installer, check the installed version against
the listed value before checking eligibility.

After updating Desktop, run this from the project root to replace this guide
with the version shipped by the installed build and add `config.jsonc.example`
if it is missing. The refresh preserves any existing example, council settings,
role briefs, and model catalog. If you track these files in Git, review the
resulting diff.

```bash
/opt/rosterloom/resources/cua_node/bin/node \
  /opt/rosterloom/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs \
  --init --refresh-docs "$PWD"
```

Add `--refresh-briefs` to update role briefs, principles, and references that
still match their recorded packaged baseline. A customized file stays in place.
If both copies changed or the project has no recorded baseline for a differing
file, the command names the conflict and exits with status 1 after applying
safe updates. Compare those files with the packaged templates and carry over
the changes you want. Keep `.codex-council/config/.brief-baselines.json` with the
project so subsequent checkouts can identify the packaged baseline.
For a read-only report of installed versions and, where known, npm releases:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp updates
```

## Agents

Each heading gives the `agents.json` kind.

### Antigravity: `agy`

- Uses the installed `agy` CLI when it supports ACP over stdio. Otherwise it
  uses `agy_acp_server.par` with `localharness_external` in the same directory.
- Tested: server `1.5.2`, CLI `1.6.7`.
- Download server `1.5.2` for [Linux x86-64](https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip)
  or [Linux arm64](https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-arm64.zip).
  Verify the published SHA-256 for your archive, extract both files into one
  directory, make them executable and link `agy_acp_server.par` onto `PATH`.
  - x86-64: `99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852`
  - arm64: `e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb`
- Optional CLI ([vendor](https://github.com/google-antigravity/antigravity-cli)):

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

Sandboxed Antigravity has a dedicated writable profile. Run the owner sign-in
command in a terminal and open the URL it prints. The official runtime saves
its login directly in that profile:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp agy-connect
```

From a source checkout, run `node scripts/acp/agy-owner-connect.mjs`. A normal
`agy` sign-in is separate and supplies native model listing and CLI Trusted
full host. For the standalone ACP server on Trusted full host, add
`--trusted-host` to the owner sign-in command to use the separate host profile.

### Claude Code: `claude-code`

- Needs both `claude` and the `claude-agent-acp` adapter.
- Tested: CLI `2.1.358`, adapter `0.120.1`.
- Vendors: [Claude Code](https://code.claude.com/docs/en/setup),
  [adapter](https://github.com/agentclientprotocol/claude-agent-acp).

```bash
curl -fsSL https://claude.ai/install.sh | bash -s 2.1.358
npm install --global @agentclientprotocol/claude-agent-acp@0.120.1
```

### Codex CLI: `codex-acp`

- Needs both `codex` and the `codex-acp` adapter.
- Tested: CLI `0.180.0`, adapter `2.18.0`.
- Vendors: [Codex CLI](https://developers.openai.com/codex/cli),
  [adapter](https://github.com/agentclientprotocol/codex-acp).

```bash
npm install --global @openai/codex@0.180.0 @agentclientprotocol/codex-acp@2.18.0
```

### DeepSeek Harness: `deepseek`

- Needs `dsh`. ACP support is part of the CLI.
- Tested: CLI `0.4.0-rc.2` with Node 24.24.0. It needs Node 24.22.3 or newer in
  24.x, or 26.13.1 or newer.
- `0.2.2-rc.5` is the newest release for Node 24.9.0 up to those versions.
- Vendor: [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

```bash
npm install --global @deepseek-ai/dsh@0.4.0-rc.2
```

If your default Node is older, give `dsh` its own Node. Desktop runs `dsh` with
the Node installed beside it, so your default Node does not change. With mise,
use `install-into`. A second `mise install node@...` makes Desktop's plain `node`
lookup ambiguous, which can move other agents to the system Node.

```bash
dsh_node="$HOME/.local/share/deepseek-harness/node-24.24.0"
mise install-into node@24.24.0 "$dsh_node"
PATH="$dsh_node/bin:$PATH" npm install --global --prefix "$dsh_node" @deepseek-ai/dsh@0.4.0-rc.2
ln -s "$dsh_node/bin/dsh" "$HOME/.local/bin/dsh"
```

`~/.local/bin` must come before any other `dsh` on the desktop session's `PATH`.
In a terminal, `dsh` starts with your default Node. To use the paired one, add
this to your shell startup file. Do not replace the link with a wrapper script;
Desktop rejects it.

```bash
alias dsh="$HOME/.local/share/deepseek-harness/node-24.24.0/bin/node $HOME/.local/bin/dsh"
```

### Grok Build: `grok-build`

- Needs `grok`. No separate adapter.
- Tested: CLI `1.0.122`.
- Vendor: [Grok Build](https://github.com/xai-org/grok-build).

```bash
npm install --global @xai-official/grok@1.0.122
```

### MiniMax Code: `mcode`

- Needs `mcode`. ACP support is part of the CLI. The integration also needs
  Node.js when the CLI comes from the vendor script.
- Tested: CLI `0.9.4`.
- Vendor: [MiniMax Code](https://github.com/MiniMax-AI/minimax-code).

```bash
npm install --global @minimax-ai/code@0.9.4
```

If the vendor installer manages the existing CLI, rerun the vendor installer
for upgrades so it retains the release launcher and its rollback target.

### MiMo Code: `mimo`

- Needs `mimo`. No separate adapter. An installed command alone does not make
  this route ready; the agent card reports what else is missing.
- Tested: CLI `0.1.18`.
- Vendor: [MiMo guide](https://github.com/XiaomiMiMo/awesome-mimo-agent/blob/main/docs/mimo_code.md),
  [MiMo Code](https://mimo.mi.com/docs/en-US/tokenplan/integration/mimo-code).

```bash
npm install --global @mimo-ai/cli@0.1.18
```

For the native executable, use the Linux archive and published SHA-256 from
the [MiMo Code 0.1.18 release](https://github.com/XiaomiMiMo/MiMo-Code/releases/tag/v0.1.18).

### Muse: `muse`

- Needs `muse` and the globally installed Node.js SDK, which the app's ACP
  bridge uses. Use an SDK version compatible with the CLI. `council-agents`
  detects only the `muse` command, so check the SDK yourself.
- Tested: CLI `1.5.5`, SDK `1.5.5`.
- Vendors: [Muse Code CLI](https://dev.meta.ai/docs/muse-code),
  [SDK](https://github.com/meta-models/muse-code-sdk).

```bash
curl -fsSL https://dev.meta.ai/install.sh | bash
npm install --global @muse-code/sdk@1.5.5
```

### OpenCode: `opencode`

- Needs `opencode`. No separate adapter. Model discovery runs the installed
  `opencode models` command as your desktop user.
- Tested: CLI `2.7.0`.
- Vendor: [OpenCode](https://opencode.ai/docs/).

```bash
prefix="$HOME/.local/share/opencode-cli/npm"
npm install --global --prefix "$prefix" --allow-scripts=@opencode/cli @opencode/cli@2.7.0
mkdir -p "$HOME/.local/bin"
ln -s "$prefix/bin/opencode" "$HOME/.local/bin/opencode"
ln -s "$prefix/bin/opencode2" "$HOME/.local/bin/opencode2"
```

Create the links only on first install. For upgrades reuse the same prefix
and update the package version. Keep the npm launchers so OpenCode can
detect its updater. Linking directly to the Linux binary breaks self-update.
OpenCode Desktop keeps its separate launcher.

### Pi: `pi`

- Needs both `pi` and the `pi-acp` adapter.
- Tested: CLI `1.12.0`, adapter `0.0.36`.
- Vendors: [Pi](https://github.com/earendil-works/pi),
  [adapter](https://github.com/svkozak/pi-acp).

```bash
npm install --global --ignore-scripts @earendil-works/pi-coding-agent@1.12.0
npm install --global pi-acp@0.0.36
```

### Qwen Code: `qwen-code`

- Needs `qwen`. ACP support is part of the CLI.
- Tested: CLI `0.35.1`.
- Vendor: [Qwen Code](https://github.com/QwenLM/qwen-code).

```bash
npm install --global @qwen-code/qwen-code@0.35.1
```

### Mistral Vibe: `vibe`

- Needs `vibe-acp`. The Vibe package supplies both `vibe` and `vibe-acp`.
- Tested: CLI `3.2.10`.
- Vendor: [Mistral Vibe](https://github.com/mistralai/mistral-vibe).

```bash
uv tool install 'mistral-vibe==3.2.10'
```

## Retry eligibility

Installing a command does not enable an agent or prove that it is ready. After
installing or repairing one:

1. Sign in or configure credentials using the provider's own instructions.
2. Confirm that the command is on the desktop session's `PATH`, for example
   with `command -v <executable>`. If you changed `PATH`, the running app may
   keep the old value until you next start it.
3. In a project, set the agent's entry to `enabled` in
   `.codex-council/config/agents.json`. In a chat without a project, use
   **Check eligibility** on that agent's card.
4. Refresh the local model reference. This checks enabled agents only. It may
   query provider metadata and sends no inference prompt:

   ```bash
   /opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
     council-catalog --project-root "$PWD"
   ```

5. In the ACP control panel, choose **Refresh council** to check readiness
   again. Use **Refresh models** or the agent's sign-in recheck when its card
   offers one. The card's reason is the current eligibility result.
6. If the agent is still unavailable, fix the reason shown, then repeat the
   affected steps. For a read-only host diagnosis:

   ```bash
   /opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp doctor
   ```

A `paused` agent stays unchecked until you set it to `enabled`. A catalog entry
or an eligible card is not a turn grant.
