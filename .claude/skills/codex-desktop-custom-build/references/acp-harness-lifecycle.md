# ACP Harness Lifecycle

Use this guide when adding, upgrading or diagnosing an ACP adapter. Keep the
user-selected access mode and the operating-system boundary independent of the
model and reasoning effort. There are no per-model read/write qualification
campaigns, signed ACP admission records or compatibility-transition gates.

## System runtime

- Discover the current official adapter and CLI releases and check their actual
  protocol and package requirements. Record the source version and verified
  package or executable digest; do not invent hashes.
- Resolve the user's installed adapter and CLI. Do not stage a separate
  Desktop-owned copy. Observe the executable identity for each launch and
  recheck it when the installation changes; a tested-version mismatch is an
  advisory, not an admission gate.
- Keep credential handling in the existing owner-controlled route. Never print
  or commit credentials, and do not require a new login without a real failure.
- For the maintained ACP runtimes, check the official stable release and the
  executable Desktop resolves on this host before changing the tested versions.
  Update the shared `TESTED_ACP_VERSIONS` in `host-system-runtime.mjs`.
  The guarded maintainer build compares council discovery versions with this
  baseline and the installed runtimes before staging and again from the
  extracted package. Review the report before handing off the build.

## Mandatory pre-build refresh

Complete this workflow before every authorized maintainer build. It applies
to the user's installed ACP adapters and CLIs, including SDKs used as
adapters. A build request authorizes checking official releases, updating
installed components through their existing channels, and locally committing
the matching source pins and install guide. Proceed under that authorization
and honor any owner exclusions. On clean CI hosts with no owner-installed
runtimes, record an empty inventory.

Run `node scripts/build-workflow.mjs check-acp-refresh --track-upgrades`
with the effective
Desktop PATH and the same user and state directory as the running host.
Run it again immediately before each update. The session snapshot is
not a lock. Keep new starts on affected routes paused during replacement.

- `ACP_REFRESH_NOT_REQUIRED` permits continuing without changing runtimes.
  Open sessions on current providers can stay open.
- `ACP_REFRESH_SAFE_TO_UPDATE` permits updating the listed components.
  Verify and synchronize the changed pins before the next check.
- A nonzero exit blocks updates. For `BUILD_ACP_RUNTIME_IN_USE`, wait for
  the affected work to return and the sessions to close. Check across chats,
  including idle sessions, pending follow-ups and recovery. Never close
  another chat's sessions automatically. Resolve incomplete inventory,
  version mismatches or release lookup failures before retrying.

For OpenCode, preserve an existing npm prefix at
`$HOME/.local/share/opencode-cli/npm`. After the session check, update
`@opencode/cli` with `npm install --global --prefix "$HOME/.local/share/opencode-cli/npm" --allow-scripts=@opencode/cli @opencode/cli@VERSION`
using the verified release in place of VERSION. Keep the user launchers
linked to the prefix's bin commands. Never point them at a platform package,
the mise Node prefix or Desktop's `/usr/bin/opencode`. If the gate reports
`npm-prefix-mismatch`, restore those links and verify the npm manifest
before continuing. The package manager owns this prefix and its upgrades.
Check `opencode update VERSION` with the exact installed version for npm
detection, then verify Desktop resolution and prompt-free ACP initialization.

Repeat the tracked check after verifying the new executables and matching
source pins. Without the flag the standalone check stays read-only.
The tracked check records only observed versioned Qwen Code, OpenCode and
standalone Antigravity server installs under the owner's local directory.
Source preflight also checks the tracked versions and records
`acp-upgrade-cleanup.json`. It preserves older installations because a
clear process scan cannot prevent a new launch by absolute path. It retires
receipts for confirmed absent installs and reports changed installs for
inspection, including any left incomplete by an earlier removal.
Other package managers retain ownership of their stores. Never sweep
sibling directories, auth profiles or unrecorded installations, and do not
stop a session to free storage.

Preflight repeats the check and records `acp-refresh-gate.json`. A safe
update decision does not satisfy the existing requirement for current
installed versions and matching committed pins.

1. Resolve the executable and installation channel for every installed route
   from Desktop's runtime inventory. Record the installed and current
   compatible official versions, owner exclusions, and absent components.
2. Let active sessions using a runtime settle before replacing it. Upgrade
   each installed component through its existing package manager or vendor
   updater. Preserve its auth profile and release channel.
3. Verify the exact CLI and adapter Desktop resolves after the update. Run
   prompt-free capability and version checks for changed routes. Reconcile
   every changed version with the owning source pin and install guide.
   Record the before and after versions, channel, and verification result.
   Commit the version and guide changes locally before selecting build inputs.
4. Run the full-build controller preflight against that committed source. It
   checks installed runtimes against the source pins and queries their release channels
   before app inspection or assembly. Resolve version drift, a broken
   installed command, or an unavailable release check before proceeding.
   When the channel release declares that it does not support the Node Desktop
   pairs with an installed CLI, the check requires the newest compatible release
   of the same kind instead. An unreadable range stays unverified.
   Missing optional runtimes pass without a channel query. The standalone
   Antigravity server is checked against its tested, checksum-pinned archive.
   Provider prompts require separate authorization.
5. If an updater changes an executable after inventory, refresh its evidence
   and verify the source pin before retrying. Resolve failures before
   building, or record the owner's explicit exclusion.

## Adapter behavior

- Check startup, ACP initialization, model discovery, session creation,
  follow-up, cancellation and cleanup for the affected adapter. Use the
  adapter's advertised models and efforts; model choice is not a qualification
  gate.
- Honor the owner's selected read-only, isolated-worktree, current-checkout or
  trusted full-host access mode. Enforce the corresponding host and OS boundary;
  trusted full-host access is an explicit choice and runs as the user's account.
- For isolated checkouts, require an ignored local configuration file in the
  agent's checkout only when the assigned work actually needs that file. A
  configuration already consumed by the host is not automatically an agent
  input. Apply the same rule across models using the same adapter; do not treat
  a model name or a missing optional staging mechanism as a provider failure.
  If the work does need the file, use a supported staging route and verify it.
- Test the ordinary affected paths with provider-free fixtures when possible.
  A source test does not prove a built package, installed behavior or a live
  provider session. Report any of those separately when not exercised.
- Package the integration code and check that it can find the installed CLI,
  adapter, and needed helpers. An adapter that cannot start must be reported
  unavailable, not presented as ready.

## Provider failure diagnosis

- When provider calls are authorized, compare a remote ACP failure with one
  small headless request using the same installed CLI, model, effort, account
  and configuration. Use a disposable workspace and no task content. Keep
  credentials, session identifiers and raw provider responses out of reports.
- Compare the two results at their actual times. A headless success shows that
  the provider answered that request; it does not prove later requests will
  succeed. Authentication, configuration, local network and unclassified
  errors do not establish a provider outage. Preserve their specific evidence.
- During the existing five-attempt automatic resume, use an available
  tool-free provider probe to inform backoff. A confirmed outage or rate limit
  delays the next attempt, authentication holds it, and an inconclusive probe
  remains unknown. Never replay the failed task prompt or bypass cleanup,
  current-grant or workspace checks.
