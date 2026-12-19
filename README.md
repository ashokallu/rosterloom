# Rosterloom

**A desktop workbench for parallel coding agents.** Rosterloom is for developers
who want to give several agents parts of the same project and review their work
in one place. With the optional agent panel, one agent can investigate a failure
while another reviews the tests. You choose which agents to involve and which
checkout each can access.

<p align="center">
  <img src="assets/rosterloom.svg" width="96" height="96" alt="Rosterloom app icon">
</p>

<p align="center">
  English | <a href="README.zh-CN.md">简体中文</a> | <a href="README.fa.md">فارسی</a>
</p>

Build **[Rosterloom v0.1.0-preview.19](https://github.com/ashokallu/rosterloom/tree/v0.1.0-preview.19)**
for the current source-only preview. It adds ACP role activation rules,
offline qualification and recovery checks, and updated runtime pins.
Live rollout requires separate approval.

The maintainer build `2026.12.19.000416` from the development
source passed strict preflight and Debian package verification on Ubuntu 24.04
amd64. The staged Codex CLI also completed a code-mode call through the signed
host. Live provider behavior remains unverified.

The verified OpenAI input is the signed amd64 package `26.1215.40051`.
Use the standard build steps while the stable index lists that version. If
the index has moved, use the package and its matching signed archive metadata.
[Build preview.19 with the archived package](docs/build-ubuntu-24.04.md#build-preview19-with-the-archived-openai-package)
OpenAI publishes signed Linux packages for amd64 and arm64.
Rosterloom on arm64 and the inherited recipes for other distributions remain
unverified. Gentoo and Nix/NixOS are unsupported.

Rosterloom builds on the community Linux wrapper. OpenAI supplies the official
ChatGPT Desktop runtime for Linux as a separate input to your local build.
Your main chat uses OpenAI's Codex harness in that desktop app. This independent
fork distributes wrapper source and original artwork. [Upstream community
wrapper](https://github.com/ilysenko/codex-desktop-linux) · [License](#license)

[Get started on Ubuntu](#install) · [Step-by-step build guide](docs/build-ubuntu-24.04.md) · [What Rosterloom adds](docs/feature-overview.md) · [How Rosterloom works](docs/how-rosterloom-works.md) · [Set up ACP with a coding agent](docs/agents/agent-led-acp-setup.md) · [ACP Council files](docs/acp-council.md) · [Explore the optional features](#what-you-can-add)

## Install

<a id="build-package-and-run"></a>

### Build and launch on Ubuntu 24.04

**Building for the first time?** Follow the
[step-by-step Ubuntu 24.04 guide](docs/build-ubuntu-24.04.md). It starts with a
build that needs no agent CLIs or provider credentials, then covers the release
profile, package checks, installation, rollback and common errors. The summary
below covers the release profile.

Plan for **30 GiB free** for a first build or **50 GiB free** for a fresh
release-profile build. Compilation and package compression can make the
desktop lag. [Build storage and CPU use](docs/build-ubuntu-24.04.md#build-storage-and-cpu-use)

Start with Git installed (`sudo apt install git` if needed), then clone the
preview tag.

```sh
git clone --branch v0.1.0-preview.19 --single-branch https://github.com/ashokallu/rosterloom.git
cd rosterloom
```

Git checks out the tagged source directly. If you already have a checkout of
this preview, skip the clone and [verify its commit](docs/build-ubuntu-24.04.md#2-get-the-source).

Set up Rustup if the pinned Rust toolchain is absent. Review the
[build prerequisites](docs/build-and-packaging.md#prerequisites) before
running the dependency script. If you manage all prerequisites yourself,
skip the next command. On Ubuntu, the dependency script uses
elevated privileges to install system packages. It reuses Node.js 22.12 or newer
when `npm` and `npx` are also on PATH. Otherwise it adds the NodeSource APT key
and source list and installs Node.js from there. It uses APT's `--no-remove`, so
it stops instead of removing packages. If your current Node.js is older, read
[the Node.js steps](docs/build-ubuntu-24.04.md#3-install-the-prerequisites) first.

```sh
bash scripts/install-deps.sh
```

Build from the repository root. Use a disk-backed cache for temporary files.
A fresh checkout uses the [27-feature release profile](linux-features/features.release.json),
including the ACP agent panel. From a clean checkout, the order matters. Do all
of it in one shell:

1. Install Rustup, run `install-deps.sh`, then select Rust 1.99.1.
2. Run `make inspect-upstream` to check the signed package and patches.
3. [Build the pinned CLI and the ACP scope gate](docs/build-and-packaging.md#prepare-the-release-profile), then export their recorded digests.
4. Run `make build-app`.
5. [Record the complete helper set](docs/build-and-packaging.md#record-helper-inputs-and-package).
6. Run `make deb`, check the package, then install it.

`make deb` packages an existing `codex-app/` using the records from step 5.
After profile preparation, `make install-native` assembles, records
source-built helpers for managed Debian packaging, and installs in one go.
The [step-by-step guide](docs/build-ubuntu-24.04.md)
has every command. You need no ACP agent CLI or adapter and no prebuilt
Rosterloom package.

<a id="use-an-already-downloaded-official-package"></a>
<a id="core-distribution"></a>

The build verifies the stable repository’s `InRelease` with the pinned key,
checks the `Packages` index digest, then verifies the package size and SHA-256.
It extracts the data payload into the local build without running upstream
maintainer scripts. If you already have the current official package, pass its
path to `make build-app` as `UPSTREAM_DEB=/path/to/chatgpt.deb`. The same signed
metadata checks apply. [Build and packaging](docs/build-and-packaging.md)

<a id="before-you-install"></a>

**Run only one app at a time. Fully quit the official ChatGPT desktop app
and any `codex-desktop` instance (including ChatGPT Community) before
launching Rosterloom. Fully quit Rosterloom before opening either app.**

The packages can coexist on disk. The apps share the same Codex profile by default.
Your desktop’s default URI handler determines which app opens a shared link.

### Install a desktop entry

On Ubuntu, install the locally built Debian package for the first launch.
It declares the runtime dependencies for APT and includes an AppArmor profile
that allows `/opt/rosterloom/ChatGPT` to create user namespaces for the
Chromium sandbox. Finish `make build-app` and record the helpers first. Then
choose how to handle updates.

- **Default package.** Run `make deb` with Cargo and rustc available. The
  updater is included and stays off on a fresh install. To opt in, run
  `systemctl --user enable --now rosterloom-update-manager.service`.
- **Package without the updater.** Run `make deb PACKAGE_WITH_UPDATER=0`.
  [How the updater works](docs/updater.md)

On amd64 the output is `dist/rosterloom_<version>_amd64.deb`. To install, use shell completion
after `sudo apt install ./dist/` to select the exact file you just built.
Open **Rosterloom** from the desktop menu or run `rosterloom`.
[Native setup guide](docs/native-setup.md)

**Alternative checkout launch.** If the runtime libraries are already
installed and the Chromium sandbox can create unprivileged user namespaces
for the checkout binary, run `make run-app` from the repository root. It runs
`codex-app/start.sh`. Ubuntu’s namespace restrictions can block this path
because the packaged AppArmor profile applies to the binary under `/opt`.
[Launch troubleshooting](docs/troubleshooting.md)

<a id="feature-matrix"></a>
<a id="optional-linux-features"></a>

## What you can add

| If you want to… | Enable this feature |
| --- | --- |
| Delegate work in parallel | The [ACP agent panel](linux-features/acp-task-ui/README.md) lets you select agents for a chat, choose their access and follow up on individual sessions. Give a reviewer read-only workspace access or send implementation work to an isolated checkout. |
| Keep track of who owns what | The [live task list](linux-features/live-task-list/README.md) records task owners, handoffs and reported completion in the project chat. |
| Follow a long-running command | [Multi-terminal tools](linux-features/multi-terminal-tools-linux/README.md) let an agent inspect output or wait for changes in a specific integrated terminal. |
| Dictate outside the workbench | [Global dictation](linux-features/global-dictation/README.md) adds hold-to-dictate and tap-to-toggle shortcuts. The feature guide lists the X11 and Wayland requirements. |
| Keep the official app’s profile separate | [Community profile isolation](linux-features/community-profile-isolation/README.md) gives Rosterloom its own Codex and Electron state. |

### Configure optional features

Run `make setup-native` **before building** to choose features. The interactive
wizard also offers to install host dependencies and to build, package and
install the native app. To save only your choices in
`linux-features/features.json`, answer **No** to both the dependency bootstrap
and native installation prompts. Apply changes by rebuilding. Some selections
need native helpers. The native installation guide covers building these and
explains the combined build, package and install command, `make install-native`.
With the release profile, answer **No** to native installation in a clean
checkout and follow the [build order](docs/build-ubuntu-24.04.md#release-profile-build).
[Feature catalog](linux-features/) · [Configuration guide](linux-features/README.md) ·
[Native setup](docs/native-setup.md)

<a id="supported-acp-agents"></a>
<a id="set-up-acp-for-a-project"></a>

**Getting started with agents.** The release profile includes the ACP agent
panel. Install the CLI and adapter required by your chosen agent. Then choose
**Enable ACP in this chat** and select the agents and access for that chat.
Availability depends on the installed runtimes. [Agent installation guide](docs/agents/acp-host-checklist-ubuntu-24.md) ·
[Workspace access modes](docs/acp-access-and-sandbox.md)

#### Mistral Vibe

Install Vibe through its vendor and make the executable available on the
desktop session’s PATH. See the [Vibe ACP guide](linux-features/acp-task-ui/vibe-acp.md)
for adapter setup and local checks.

<a id="anonymous-daily-usage-count"></a>

## Launcher privacy

Launch counting is off by default. To opt in for a launch, run
`CODEX_LINUX_ENABLE_USAGE_REPORTING=1 rosterloom`. The launcher attempts at
most one request per UTC day per local launcher state directory. It sends a
fixed `/app-launch` event and a fixed user agent to GoatCounter. The service
receives the network request, including its source IP. The event contains no
account or machine identifier, prompts, or project content.
`CODEX_LINUX_DISABLE_USAGE_REPORTING=1` overrides the opt-in.

## Updates

- **New Rosterloom features and fixes.** Build the new tagged version from
  [GitHub Releases](https://github.com/ashokallu/rosterloom/releases) and install
  the resulting local `.deb`. [Upgrade steps](docs/build-ubuntu-24.04.md#upgrade-rosterloom)
- **New OpenAI ChatGPT desktop runtime.** The optional updater rebuilds your
  installed Rosterloom revision with the newer signed runtime. It stays off
  on fresh installs. The updater's package checks cover signatures and known
  build incompatibilities. Runtime features still need launch and smoke tests.
  [Updater controls and rollback](docs/updater.md)

## Uninstall

Quit Rosterloom and run `sudo apt remove rosterloom` to remove the Ubuntu
package while preserving user data. For a clean uninstall, follow the
[uninstall and local data guide](docs/uninstall.md). Rosterloom shares the
default Codex and ChatGPT profiles, so deleting either profile can also
delete data used by those apps.

## Troubleshooting

For an installed package, run `rosterloom --diagnose`. For the checkout
build, use `./codex-app/start.sh --diagnose`. If upstream verification fails,
check the system clock and network access before retrying.
[Troubleshooting guide](docs/troubleshooting.md) ·
[Report an issue](https://github.com/ashokallu/rosterloom/issues)

## Project documentation

**Understand the app**

- [What Rosterloom adds](docs/feature-overview.md) explains the fork's features. It is based on the author's [three-page feature brief (PDF)](https://drive.google.com/file/d/12Ts6Hza8m-fdKcZRn5_NVoEPlI7ZP6F6/view).
- [How Rosterloom works](docs/how-rosterloom-works.md) follows the app from the signed package to runtime.
- [Architecture](docs/architecture.md) describes the main components.
- [Access modes and sandbox](docs/acp-access-and-sandbox.md), [Linux computer use](docs/linux-computer-use.md) and the [batch runner](docs/agent-controller.md) explain individual areas.

**Build and run it**

- [Build on Ubuntu 24.04](docs/build-ubuntu-24.04.md) is the detailed source build guide.
- [Build and packaging](docs/build-and-packaging.md) is the reference for targets, variables and formats.
- [Local data](docs/local-data-and-first-install.md) lists what the app stores and where.

**Work on it**

- [Contributing](CONTRIBUTING.md) covers changes, reviews and source-checkout agent setup.
- [Maintainer workflows](docs/maintainer-workflows.md) covers release checks and evidence.
- [Repository map](docs/agents/repository-map.md), [feature architecture](docs/linux-features-architecture.md) and [agent instructions](AGENTS.md) cover the source layout and development workflow.
- [Changelog](CHANGELOG.md) lists project changes.

<a id="disclaimer"></a>

## License

The wrapper source, packaging and community-owned extensions use the
[MIT license](LICENSE). The reply preview ships
[Marked](linux-features/acp-task-ui/markdown-preview/vendor/LICENSE-marked),
[Mermaid](linux-features/acp-task-ui/markdown-preview/vendor/LICENSE-mermaid) and
[DOMPurify](linux-features/acp-task-ui/markdown-preview/vendor/LICENSE-dompurify)
under their respective licenses.
Their versions and attribution are in the [third-party notice](linux-features/acp-task-ui/markdown-preview/vendor/NOTICE.md).
OpenAI’s runtime, assets and services remain subject to their respective terms.
Rosterloom is an independent community project with no OpenAI affiliation.

Existing Councils can migrate their settings, role briefs and setup guide into folders. See the [project Council layout](.codex-council/README.md#layout).
