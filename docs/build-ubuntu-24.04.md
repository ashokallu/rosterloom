# Build Rosterloom on Ubuntu 24.04

This guide takes you from a fresh Ubuntu 24.04 desktop to an installed
Rosterloom package, and back again if you need to undo it. Run the commands in
order, from one terminal, as your normal user. Only the dependency script and
package installation ask for `sudo`.

You do not need any ACP agent CLI, adapter, API key or provider sign-in to
build, install or open Rosterloom. Add agents afterwards, if you want them.
You do not need a prebuilt Rosterloom `.deb` either. You make one here.

There are two builds here:

| Build | What you get | Extra work |
| --- | --- | --- |
| [First build](#first-build-no-optional-features) | The official app in the Rosterloom package, with required core fixes and no optional features | No Rust or prebuilt helpers |
| [Release profile](#release-profile-build) | The same app with the [27-feature profile](../linux-features/features.release.json), including the agent panel | Rust 1.99.1 and a source build of the pinned Codex CLI |

Start with the first build. It proves that your machine can verify, build,
package and launch the app before you spend time on the longer one.

**Preview status: Pending Verification.** These have not yet been checked for
this release candidate on a clean Ubuntu 24.04 amd64 system: the dependency
script with real APT, the full package build, install and launch, and rollback.
Arm64 is unverified. See the
[support statement](../README.md).

**Order at a glance.** Keep one terminal open throughout.

| | First build | Release profile |
| --- | --- | --- |
| Configuration | `features.example.json` | `features.release.json` (default) |
| Prerequisites | `install-deps.sh` | `rustup`, `install-deps.sh`, Rust 1.99.1 |
| Preflight | `make inspect-upstream` | `make inspect-upstream` |
| Prepared helpers | None | Pinned CLI and ACP scope gate, then export their digests |
| Assemble | `make build-app` | `make build-app` |
| Record helpers | Not needed | `record-release-helpers.mjs`, then export its output |
| Package | `make deb PACKAGE_WITH_UPDATER=0` | `make deb PACKAGE_WITH_UPDATER=0` or `1` |
| Finish | Verify, install, launch | Verify, install, launch |

Use the profile preparation above before running the combined
`make install-native` target or accepting the install prompt in
`make setup-native`. The combined path records source-built helpers for
managed Debian packaging. A direct `make deb` packages an existing
`codex-app/` and uses the helper records supplied in the calling shell.

## 1. Check the machine

```bash
. /etc/os-release && echo "$PRETTY_NAME"
dpkg --print-architecture
df -h "$HOME"
timedatectl show --property=NTPSynchronized
```

Expect Ubuntu 24.04 and `amd64` (or the unverified `arm64`). Keep the checkout
and build cache on a disk-backed filesystem. `/tmp` can be held in memory on
some systems, and extracted apps and Rust output are large. A wrong clock can
make signature checks fail.

### Build storage and CPU use

Plan for **at least 30 GiB free** for a first build and **50 GiB free** for a
fresh release-profile build that compiles the pinned Rust helpers. These are
planning allowances. The build needs room for the verified download, extracted
app, package staging, and a second extraction for package verification. The
release profile also creates Rust build output and dependency caches. Old
builds and retained installers use additional space.

One measured Ubuntu 24.04 amd64 release build with the helpers already built
required **20.9 GiB free** at its largest strict preflight stage and took
about **13 minutes** from preflight through package verification. A first
build that downloads dependencies and compiles the pinned Codex CLI can take
considerably longer. Rust compilation and Debian package compression use
several CPU cores and sustained disk I/O. Expect desktop lag on smaller
machines or VMs, especially while another build is running.

After setting `TMPDIR` in [step 4](#4-use-a-disk-backed-work-directory), run
`df -h . "$TMPDIR"` to check the filesystems that will hold the outputs and
scratch. Leave extra room if those filesystems also hold other projects or
package caches. For a space error, see [where build output lives](filesystem-storage.md#builds-updater-and-recovery)
and the [disk reclamation guide](disk-reclamation.md).

**Signed input requirements.** Every build stops unless all of these hold:

- the repository key in the checkout has the pinned fingerprint
  `3BFA0E4AE8B8CC16A2D9BA684A3B4A566C4660E4`;
- `gpgv` can verify OpenAI's `InRelease` with that key;
- the `Packages` index and official `.deb` match the signed digests and size;
- the package is named `chatgpt` and matches your architecture.

There is no option to skip these checks. You do not add OpenAI's APT source or
install its `chatgpt` package.

You also need HTTPS access to `persistent.oaistatic.com` for the official
package, the Ubuntu and NodeSource APT repositories, and the npm registry. The
release profile also uses GitHub, the Rust download servers and crates.io.

## 2. Get the source

Use a Git checkout of a reviewed release revision. Later steps record its
commit, so a source archive without `.git` is not enough.

Use the reviewed tag or full commit announced by the maintainer. The preview tag identifies the public source. The verified maintainer
package was built separately from the development tree.

**Option A. Clone the current preview tag.** This checks out the source for
`v0.1.0-preview.20`.

```bash
sudo apt update
sudo apt install git
git clone --branch v0.1.0-preview.20 --single-branch https://github.com/ashokallu/rosterloom.git
cd rosterloom
```

**Option B: use a checkout you already have.** Do not clone, pull or switch
branches. Open a terminal in that checkout's root directory.

**Both options: check what you have.**

```bash
git rev-parse HEAD
git status --short
ls linux-features/features.release.json scripts/record-release-helpers.mjs
```

For the current preview, compare the first line with the commit shown on
the [v0.1.0-preview.20 tag](https://github.com/ashokallu/rosterloom/tree/v0.1.0-preview.20).
If the tag is present locally, `git rev-parse 'v0.1.0-preview.20^{commit}'`
prints the same commit. For another published preview, check its tag instead.
`git status --short` should print nothing,
and both files must exist. Write down the commit: it identifies what you built.
Run every later command from this directory.

## 3. Install the prerequisites

The dependency script installs system packages with APT, including `jq` for the
package verification tools. It runs APT with `--no-remove`, so it stops instead
of removing packages. Read [the script](../scripts/install-deps.sh) first if you
want to see every change.

The build needs Node.js 22.12 or newer, with `npm` and `npx`. Check what you have:

```bash
command -v node npm npx
node --version || echo "Node.js is not installed yet"
```

| What you have | What to do |
| --- | --- |
| Node.js 22.12 or newer, with `npm` and `npx` | Continue. The script reuses it and does not add NodeSource. |
| No Node.js | Continue. The script adds the NodeSource APT key and source list, then installs Node.js 24. Set `NODEJS_MAJOR=22` to choose 22. |
| Older or incomplete Node.js from a version manager or another non-system path | Select a supported version, with `npm` and `npx`, in this terminal first. Otherwise the script stops before it changes anything. |
| Older or incomplete Node.js at `/usr/bin/node`, such as Ubuntu's Node.js 18 | The script tries to install the NodeSource version without removing packages. If APT reports a conflict, use the steps below. |

**If APT cannot install Node.js without removals,** the NodeSource key and
source list are already in place. The simplest way out is to put a supported
Node.js toolchain first on `PATH` and run the script again. To replace the system
packages instead, preview the removal first:

```bash
apt-get --simulate remove nodejs npm libnode-dev
```

Packages that depend on them can go too. If you accept the whole list, run the
removal yourself, read APT's prompt, and then run the dependency script again:

```bash
sudo apt-get remove nodejs npm libnode-dev
```

Select the no-feature configuration before running it, so that it does not
require Rust:

```bash
export CODEX_LINUX_FEATURES_CONFIG="$PWD/linux-features/features.example.json"
bash scripts/install-deps.sh
node --version
```

The script ends with `ready: node …`. A message saying Rust is only required
for the updater and native feature helpers is expected at this point.

## 4. Use a disk-backed work directory

```bash
export TMPDIR="${XDG_CACHE_HOME:-$HOME/.cache}/rosterloom-build/tmp"
mkdir -p "$TMPDIR"
```

Exports last only for the current terminal. If you open a new one, return to
the checkout and repeat the exports from the build you are doing.

## Build preview.20 with the archived OpenAI package

Maintainer build `2026.12.21.062700` used the signed OpenAI desktop package
`26.1215.41732` on Ubuntu 24.04 amd64. Use the same input for both inspection
and assembly when reproducing that upstream baseline. Use the standard build steps while the live stable index lists
that version. Follow this archive procedure if the index has moved.

You need these three original files from the same archived OpenAI release:

- `chatgpt_26.1215.41732_amd64.deb`
- `InRelease`
- `Packages.amd64`, the uncompressed amd64 `Packages` index

The preview tag supplies the Rosterloom source checkout. This documented
build requires an existing copy of the OpenAI package and the matching signed
index. A saved package alone is insufficient once OpenAI's live index no
longer lists it. The expected package SHA-256 is
`35f490c7ccc48228f34078d1f226149cd768b306c2015d8e0538b11101041ba1`.
The installer also authenticates that digest through the signed index.

In a separate terminal, set `archive_dir` to the directory with the three
files. Serve just the two metadata files on loopback. Keep this terminal open
through the build.

```bash
archive_dir=/absolute/path/to/openai-26.1215.41732
mirror_dir="$(mktemp -d)"
mkdir -p "$mirror_dir/dists/stable/main/binary-amd64"
cp "$archive_dir/InRelease" "$mirror_dir/dists/stable/InRelease"
cp "$archive_dir/Packages.amd64" "$mirror_dir/dists/stable/main/binary-amd64/Packages"
python3 -m http.server 8765 --bind 127.0.0.1 --directory "$mirror_dir"
```

In your build terminal, from the root of the preview.20 checkout, set the
same archive path and export both inputs.

```bash
archive_dir=/absolute/path/to/openai-26.1215.41732
export UPSTREAM_DEB="$archive_dir/chatgpt_26.1215.41732_amd64.deb"
export CODEX_UPSTREAM_LINUX_REPOSITORY=http://127.0.0.1:8765
```

Continue with the [release profile build](#release-profile-build).
`make inspect-upstream` and `make build-app` inherit both exports. The
installer verifies `InRelease` with the pinned OpenAI key, authenticates
`Packages` against that signed file, and checks the local package's size and
SHA-256. Stop if any of these checks or patch inspection fails.
After packaging, press **Ctrl+C** in the metadata-server terminal and run
`unset UPSTREAM_DEB CODEX_UPSTREAM_LINUX_REPOSITORY` in the build terminal.

## First build: no optional features

### 5. Confirm the configuration

```bash
echo "$CODEX_LINUX_FEATURES_CONFIG"
node scripts/lib/linux-features.js --enabled
```

The second command should print nothing. Without this variable the build uses
`linux-features/features.json` if you have one, then the release profile.

### 6. Run the preflight

```bash
make inspect-upstream
```

With the default repository, this downloads the current official package.
With the preview.20 archive exports, it verifies the local package against
the archived index. Both paths check the whole trust chain:

1. the pinned OpenAI repository key verifies `InRelease`;
2. `InRelease` vouches for the `Packages` index;
3. `Packages` gives the expected size and SHA-256 of the `.deb`.

It extracts the data payload without running upstream maintainer scripts, and
writes `dist-next/rebuild/patch-report.json`. It does not create or replace
`codex-app/`. Stop here if it reports an error.

To reuse an official package that you already downloaded, pass its path. It
must match the signed index being used for the build:

```bash
make inspect-upstream UPSTREAM_DEB=/path/to/chatgpt.deb
```

### 7. Build the app

```bash
make build-app
```

Add the same `UPSTREAM_DEB=` value if you used one. The build repeats the
signature and hash checks, assembles a candidate, and promotes it to
`codex-app/` only when it is complete. A previous `codex-app/` is kept as a
`codex-app.backup-*` directory.

### 8. Verify what was built

```bash
node -e '
const i = require("./codex-app/.codex-linux/build-info.json");
console.log({
  app: i.appIdentity.id,
  commit: i.source.commit,
  dirty: i.source.dirty,
  upstream: i.upstreamLinuxPackage.version,
  sha256: i.upstreamLinuxPackage.sha256,
  signature: i.upstreamLinuxPackage.signatureVerification,
  features: i.linuxFeatures.enabled.length,
});'
./codex-app/start.sh --diagnose
```

Check that:

- `app` is `rosterloom`;
- `commit` is the commit you wrote down, and `dirty` is `false`;
- `signature` is `verified`;
- `features` is `0` for this build, or `27` for the release profile.

For the release profile only, also check that the composed CLI and the signed
original are both present:

```bash
./codex-app/resources/codex --version
./codex-app/.codex-linux/features/structured-user-decisions/codex.upstream --version
```

Both commands should report `codex-cli 0.179.0-alpha.5.1`.
The app runs the first. The second is the CLI from OpenAI's package,
kept for rollback.

### 9. Make the package

```bash
make deb PACKAGE_WITH_UPDATER=0
ls -lt dist/rosterloom_*.deb
```

`PACKAGE_WITH_UPDATER=0` leaves out the background updater, so this package
changes only when you install another one. Packaging checks the staged
launcher, desktop entry, AppArmor profile, file ownership and feature
configuration before it writes the archive.

Continue with [verify and install the package](#verify-and-install-the-package).

## Release profile build

This build needs no agent CLI or credentials either. The scope gate is part of the
agent panel, so build it even if you never add an agent. The build compiles OpenAI's
open-source Codex CLI from a pinned tag, which takes much longer than the first
build and needs substantially more disk space.

### 10. Switch configuration and install Rust

Ubuntu's own `rustc` does not satisfy the pin. The `rustup` package in Ubuntu
24.04's universe repository conflicts with Ubuntu's `cargo` package, so APT may
offer to remove `cargo`. Read its summary before you confirm. Skip that
install if `rustup --version` already works. The pinned CLI also links
to the system OpenSSL, so the dependency script installs `libssl-dev` for this
profile. It can install the pinned Rust toolchain, but it cannot select it in
your terminal. The two exports below do that and are still required.

```bash
unset CODEX_LINUX_FEATURES_CONFIG
sudo apt install rustup
bash scripts/install-deps.sh
export PATH="$HOME/.cargo/bin:$PATH"
export RUSTUP_TOOLCHAIN="$(cat linux-features/structured-user-decisions/rust-toolchain-version)"
rustc --version
node scripts/lib/linux-features.js --enabled | wc -l
```

Expect `rustc 1.99.1` and `27`. A different count means that a local
`linux-features/features.json` is overriding the release profile. Keep that
file if it is your own configuration. To build the release profile without
touching it, run:

```bash
export CODEX_LINUX_FEATURES_CONFIG="$PWD/linux-features/features.release.json"
```

### 11. Run the preflight for this profile

```bash
make inspect-upstream
```

Do this before the long compile. With these features enabled it also checks
that the official package's bundled Codex CLI is the version the pinned source
expects, and that the enabled patches apply.

### 12. Build the two pinned helpers

```bash
git status --short
linux-features/structured-user-decisions/build-source.sh
linux-features/acp-task-ui/host-scope-gate/build.sh
```

The first script prints `Operator-bound candidate SHA-256:` followed by a
digest. Copy that value. Then compare it with the file and record both
helpers, replacing the placeholder with the digest you copied:

```bash
sha256sum linux-features/structured-user-decisions/target/release/codex
export CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256='<CLI SHA-256>'

gate=linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate
gate_sha="$(sha256sum "$gate" | cut -d' ' -f1)"
commit="$(git rev-parse HEAD)"
export CODEX_NATIVE_HELPER_SOURCES="{\"acp-scope-gate\":{\"sha256\":\"$gate_sha\",\"sourceCommit\":\"$commit\"}}"
echo "$CODEX_NATIVE_HELPER_SOURCES"
```

Save the CLI digest, the gate digest and the commit with your build notes.
Run the gate lines only for a gate you just built from this clean checkout.
For an older gate, use the digest and commit you recorded when you built it.

### 13. Build, record and package

```bash
make build-app
```

Repeat the [build-info check](#8-verify-what-was-built) and expect 27
features. Do not edit tracked files, pull or switch commits before the next
command: it refuses a checkout that no longer matches the build.

```bash
helper_sources="$(node scripts/record-release-helpers.mjs --attest-source-built ./codex-app)" &&
  export CODEX_NATIVE_HELPER_SOURCES="$helper_sources"
```

Then choose **one** package:

```bash
# Omit the updater.
make deb PACKAGE_WITH_UPDATER=0

# Include the optional updater.
make deb PACKAGE_WITH_UPDATER=1
```

The updater stays off on a fresh install. After installing a package that
includes it, run `systemctl --user enable --now rosterloom-update-manager.service`
to opt in for your account. [How the updater works](updater.md)

## Verify and install the package

### 14. Verify the artifact

Use the exact file you just built. Replace the placeholder with its name from
`ls -lt dist/rosterloom_*.deb`. Set `variant` to `manual` if you built with
`PACKAGE_WITH_UPDATER=0`, or `managed` if you built with `1`.

```bash
deb="dist/<your rosterloom package>.deb"
variant=manual

dpkg-deb -f "$deb" Package Version Architecture
sha256sum "$deb" | tee "$deb.sha256"

check_dir="$(mktemp -d)"
dpkg-deb -x "$deb" "$check_dir"
node scripts/lib/verify-rosterloom-deb.js "$check_dir" "$variant" && echo "Package layout OK"
```

Expect `Package: rosterloom` and `Package layout OK`. The verifier checks the
launcher and runtime executables, both ASARs against the packaged patch report,
and the unpacked files declared by the archives. Run it in the terminal you
built in, because it also compares the package with the currently selected
feature configuration. An explicitly selected profile must exist and be valid
JSON. Remove the extracted copy afterwards:

```bash
rm -r -- "$check_dir"
```

### 15. Install

Keep the last working `.deb` before you upgrade. You need it to roll back.
Copy it somewhere outside `dist/`, because `make clean-dist` deletes package
output.

Close the official ChatGPT app, any `codex-desktop` instance and Rosterloom.
They share the same Codex profile by default and must not run at the same time.

```bash
sudo apt install "./$deb"
```

`make install DEB="$deb"` does the same thing without APT's confirmation
prompt. Without `DEB=`, it selects the newest matching package.

### 16. Check the installation and launch

```bash
command -v rosterloom
dpkg-query -W rosterloom
rosterloom --diagnose
```

Open **Rosterloom** from the desktop menu or run `rosterloom`, and sign in to
ChatGPT as you would in the official app. With the managed package, also check:

```bash
rosterloom-update-manager status
```

You now have a working installation without any ACP agents. To add one later,
follow the [agent host checklist](agents/acp-host-checklist-ubuntu-24.md). The
agent panel needs the release profile or a custom configuration that enables
`acp-task-ui`.

## Upgrade Rosterloom

1. Choose a new tag from [Rosterloom Releases](https://github.com/ashokallu/rosterloom/releases)
   and read its notes for tested platforms and build requirements.
2. Follow this guide from that source revision. Keep the `.deb` for your
   currently working installation so you can reinstall it if needed.
3. Fully quit Rosterloom, then use [the installation steps](#15-install)
   with the new `.deb`. Run the launch checks again after upgrading.

The optional background updater covers new signed ChatGPT desktop runtimes
using your installed Rosterloom revision. Use the tagged source build above
for Rosterloom features and fixes. [Updater controls and rollback](updater.md)

## Roll back or remove

Close Rosterloom first.

**Manual package.** Reinstall the `.deb` you kept:

```bash
sudo apt install --allow-downgrades /path/to/previous/rosterloom.deb
```

**Managed package.** Ask the updater for the previous package it retained:

```bash
rosterloom-update-manager status
rosterloom-update-manager rollback
```

This also blocks the rejected candidate from being reinstalled immediately. A
first installation has no earlier package to return to. If no rollback package
is available, use the manual command. [Promotion and rollback](updater.md#promotion-and-rollback)

For package removal, a clean uninstall, or reclaiming a source build's output,
follow the [uninstall guide](uninstall.md). It explains how to handle the
shared ChatGPT and Codex profiles before removing local files.

**Checkout build.** A failed build does not replace `codex-app/`. After a
successful build that you do not want, check out the earlier commit and run
the build again. `codex-app.backup-*` holds the previous tree, but later builds
can prune it, so do not treat it as a long-term archive.

## Common errors

| What you see | What to do |
| --- | --- |
| `InRelease signature verification failed` | Check the clock, network and any proxy that rewrites downloads. Do not bypass the check. [Source verification](troubleshooting.md#source-verification-fails) |
| A local package does not match the current signed release | The index has moved on, or the file is not the official package. Drop `UPSTREAM_DEB` to download the current one. |
| `Install rustup first. The release profile requires rustc 1.99.1.` | Do [step 10](#10-switch-configuration-and-install-rust), or select the no-feature configuration from step 3. |
| `The pinned CLI source requires Rust 1.99.1` | `RUSTUP_TOOLCHAIN` is unset in this terminal, or another `rustc` is first on `PATH`. Repeat the exports in step 10. |
| `Missing executable for the pinned Codex CLI` | The release profile is active but its helpers are not built. Do [step 12](#12-build-the-two-pinned-helpers), or check `CODEX_LINUX_FEATURES_CONFIG` if you meant the first build. |
| An error naming `CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256` | Export the digest you saved in step 12. This often happens after opening a new terminal. |
| `Select a supported Node.js toolchain with npm and npx on PATH before bootstrapping` | A version manager or other non-system Node.js is active and too old or incomplete. Select a supported one in this terminal. [Step 3](#3-install-the-prerequisites) |
| `Could not install Node.js without removing packages.` | Follow the conflict steps in [step 3](#3-install-the-prerequisites). |
| The CLI build cannot find OpenSSL | `libssl-dev` is installed only when the selected features use the composed CLI. Select the release profile and run `bash scripts/install-deps.sh` again, then `build-source.sh`. If a later error asks for CMake, install `cmake` too. |
| `scope gate output already exists` | The builder never overwrites a gate. Reuse it with the digest and commit recorded when it was built. If you have no record, move the old file out of the checkout and build again. |
| The preflight reports a different bundled Codex CLI version | OpenAI has published a release that this source does not support yet. Wait for a source update, or try the first build, which does not replace the CLI. |
| `Expected a staged Rosterloom app from this clean source and effective feature profile.` | The commit, tracked files or configuration changed after `make build-app`. Restore the intended state, rebuild, then record the helpers again. |
| `Source-built helper attestation does not accept …` | An environment variable points to a prebuilt helper. Unset the named variable and rebuild, or keep [independent helper records](build-and-packaging.md#record-helper-inputs-and-package). |
| `Staged Rosterloom app does not match the expected feature configuration.` | The active configuration differs from the one used for `make build-app`. Select the original configuration, or rebuild the app with the current one. |
| `Generated path is not Git-ignored` | Use the default `codex-app/` output, or an ignored `codex-app-*` directory. |
| The build is killed or the disk fills | Check `df -h "$TMPDIR" .` and free memory, then retry with `MAX_BUILD_THREADS=2 make build-app`. For the CLI build, use `CARGO_BUILD_JOBS=2`. |
| APT says the download is performed unsandboxed | APT's `_apt` user cannot read your home directory. This is a notice. Check that the installation itself finished. |
| `make run-app` fails with a sandbox error | Ubuntu restricts user namespaces, and the AppArmor profile covers only `/opt/rosterloom/ChatGPT`. Install the package instead of disabling the sandbox. [Sandbox help](troubleshooting.md#chromium-sandbox-or-apparmor) |
| The installed app does not open | Run `rosterloom --diagnose`, then follow [The app does not launch](troubleshooting.md#the-app-does-not-launch). |

When you report a problem, include the commit, configuration, upstream version
and failing command. Remove tokens, account details and private paths from
logs first. [Report an issue](https://github.com/ashokallu/rosterloom/issues)

## Next steps

- [What Rosterloom adds](feature-overview.md)
- [How Rosterloom works](how-rosterloom-works.md)
- [Build and packaging reference](build-and-packaging.md)
- [Native setup and custom profiles](native-setup.md)
