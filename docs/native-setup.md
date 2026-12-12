# Native setup

This guide covers a native `rosterloom` installation built from OpenAI's
official signed Linux package. The installed desktop entry is **Rosterloom**.
The Debian package installs the `rosterloom` command under `/usr/bin` and the
application under `/opt/rosterloom`.

## Fast native install

Prior testing used Ubuntu 24.04 amd64. The release candidate's build and
launch checks are pending. Other distributions and arm64 remain unverified.
Gentoo and Nix/NixOS are unsupported.

On Ubuntu 24.04, follow the [release profile preparation](build-and-packaging.md#prepare-the-release-profile)
and [helper recording and packaging](build-and-packaging.md#record-helper-inputs-and-package)
steps. They prepare Rust, the source-pinned CLI, and the scope gate in one
shell. After you have a Debian artifact, run `make install`. It verifies the
local package identity and lets APT resolve runtime dependencies.

For a clean checkout, use the [step-by-step guide](build-ubuntu-24.04.md).
Prepare the pinned CLI and scope gate before using `make install-native` with
the release profile. The combined target records source-built helpers before
managed Debian packaging. This also applies to the wizard's native installation
prompt. Use the explicit packaging steps with independent records for prebuilt
helper overrides.

The build uses the configuration from `CODEX_LINUX_FEATURES_CONFIG` or
`features.json`, then falls back to the committed release profile and
example configuration in that order.

## Guided installer

Prepare the [release build inputs](build-and-packaging.md#prepare-the-release-profile)
in the current shell before opening the guided installer with the default
feature selection:

```bash
./install-community
```

`make guided-install` is an alias for the same flow. The installer is not a
Linux feature and never appears in the feature list.

The managed Debian option records the just-built helpers before packaging.
Use a clean source checkout for that option. For prebuilt helper inputs, use
the [explicit packaging steps](build-and-packaging.md#record-helper-inputs-and-package).

On graphical desktops with GTK4/PyGObject, the installer runs a multi-step
flow:

1. choose optional features; requirements are selected automatically and
   conflicting rows are disabled with a visible explanation;
2. choose updater/dependency options while the native package identity remains fixed;
3. review the resolved configuration;
4. build, package, and install while a stage progress bar and live log remain
   visible.

The graphical installer does not change feature implementation files or feature
settings. It updates the enabled-feature list and its own installer preferences
in the gitignored `linux-features/features.json`. A fresh selection starts from
the release profile and carries its settings into the first save. An existing
override supplies its own selection and settings.

Native output always keeps the repository package identity
`rosterloom` under `/opt/rosterloom`. The updater choice controls only
whether the update manager is included; it never changes the package name,
executable identity, or installation root.

On systems without the GTK picker, `./install-community` falls back to the
existing terminal guided setup.

To configure features without installing yet, use:

```bash
make setup-native
```

Setup saves the selection. Follow the release build and packaging steps for
the selected profile. Read the README inside each enabled feature directory.

## Non-interactive setup

Keep the release preparation exports for each build using the default profile.
CI, repeatable local installs, and scripted test machines can configure the
wizard through environment variables:

```bash
CODEX_BOOTSTRAP_NONINTERACTIVE=1 \
CODEX_LINUX_FEATURES=read-aloud,ui-tweaks \
CODEX_LINUX_DISABLE_FEATURES=pet-overlay \
PACKAGE_WITH_UPDATER=1 \
make setup-native

make install-native
```

Useful controls:

| Variable | Meaning |
|---|---|
| `CODEX_BOOTSTRAP_NONINTERACTIVE=1` | Never prompt |
| `CODEX_BOOTSTRAP_DRY_RUN=1` | Preview install and cleanup actions |
| `CODEX_BOOTSTRAP_INSTALL_DEPS=1` | Run `scripts/install-deps.sh` after checks |
| `CODEX_BOOTSTRAP_INSTALL_NATIVE=1` | Run `make install-native` after checks |
| `CODEX_LINUX_FEATURES=a,b` | Enable the listed feature IDs |
| `CODEX_LINUX_DISABLE_FEATURES=a,b` | Disable the listed IDs |
| `CODEX_LINUX_FEATURES_CONFIG=/path/file.json` | Use another local config path |
| `CODEX_BOOTSTRAP_COLOR=auto\|1\|0` | Auto-detect, force, or disable ANSI color |
| `PACKAGE_WITH_UPDATER=0` | Build a manual-update native package |

A combined non-interactive run is possible:

```bash
CODEX_BOOTSTRAP_NONINTERACTIVE=1 \
CODEX_BOOTSTRAP_INSTALL_DEPS=1 \
CODEX_BOOTSTRAP_INSTALL_NATIVE=1 \
CODEX_LINUX_FEATURES=read-aloud \
bash scripts/bootstrap-wizard.sh
```

## Build from a local package

For an already-downloaded official package:

```bash
UPSTREAM_DEB=/absolute/path/chatgpt_<version>_<arch>.deb make install-native
```

The build verifies the local body against signed stable metadata,
including control fields, size, and SHA-256, then checks the required payload.
All builds verify without prompting or reading user input; see
[local package verification](build-and-packaging.md#build-the-application-tree).

## Gentoo local ebuild

Rosterloom does not support Gentoo. The inherited ebuild targets the legacy
community package. Using it can replace or remove an existing installation.
The inherited ebuild accepts either `dev-libs/openssl-compat:3` or
`dev-libs/openssl:0/3` for the upstream module's OpenSSL 3 ABI dependency.

## Native helper builds

Most optional features are JavaScript descriptors or declarative resources.
When an enabled feature needs a Rust helper, `make install-native` builds it
once in release mode before staging the application. The packaged update-builder
reuses these executables during future official-package updates and never ships
or runs the full Cargo workspace.

To limit local build concurrency:

```bash
MAX_BUILD_THREADS=4 make install-native
```

## Feature cleanup

Disabling a feature controls the next build but does not automatically delete
feature-owned user data. Preview a supported cleanup first:

```bash
CODEX_BOOTSTRAP_DRY_RUN=1 \
CODEX_BOOTSTRAP_CLEANUP_FEATURES=remote-mobile-control,read-aloud \
make setup-native
```

Then rerun without `CODEX_BOOTSTRAP_DRY_RUN=1` and confirm the exact paths.
The wizard refuses paths outside known feature-owned locations. Remote Mobile
Control device keys should be revoked before deletion. Read Aloud models,
Python environments, and plugin caches are removed only when their exact paths
are explicitly confirmed.

## Verify the installation

```bash
command -v rosterloom
rosterloom --diagnose
systemctl --user status rosterloom-update-manager.service --no-pager
```

The official `chatgpt` and `rosterloom` packages can coexist. By
default both retain the upstream `Codex` user profile, so fully exit one before
starting the other. Enable `community-profile-isolation` when Rosterloom needs a
separate Codex state directory, Electron profile, and bundled-CLI child path.

## Uninstall

Use the commands in the main [Uninstall guide](../README.md#uninstall). Native
package removal preserves user data and should disable the update service. Do
not delete `~/.codex` unless you intend to delete shared Codex state.
