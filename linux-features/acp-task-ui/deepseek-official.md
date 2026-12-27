# DeepSeek Harness ACP

DeepSeek Harness uses the user's installed `dsh` CLI in ACP mode. Version differences are advisory. The host checks runtime readiness, credentials and the selected access mode before starting a session.

Custom providers configured in DeepSeek's web **Settings → Models** are included in the ACP model selector. Use **Refresh models** after changing those settings. Custom entries are labeled with their provider so models with the same name remain distinct.

The selector reads the web profile at `~/.dsh/profiles/web/cordis.patch.yml`;
other DSH profiles are not automatically imported. The profile must be an
owner-controlled, private file (`chmod 600`); it can contain custom headers
and settings that redirect provider credentials.

OpenCode Go model customizations can inherit the API and endpoint for each
named model from the installed DSH catalog. ACP includes models whose
protocol the host broker supports and keeps their reasoning settings.
An inherited OpenCode Go endpoint uses the `OPENCODE_API_KEY` credential
reference. An explicit endpoint keeps the credential reference set in the
profile. The sandbox uses the broker's local route.

If an OpenAI-compatible provider rejects the `developer` message role, set
`compat.supportsDeveloperRole: false` on that provider in the web profile.
DeepSeek then sends its system instructions using the provider's `system` role.

Configured providers with explicit models and OpenAI-compatible Chat Completions, OpenAI Responses, or Anthropic Messages APIs are supported over HTTPS (or loopback HTTP). In ordinary confined sessions, the host routes each selection to its configured endpoint and keeps provider credentials and custom headers outside the sandbox. Trusted-host sessions use DeepSeek's own web provider settings and managed credentials.

Custom HTTPS endpoints are contacted with the desktop user's network access;
configure only endpoints you trust, and do not use metadata service addresses.
Trusted-host preflight checks credential-file metadata only: it does not verify
that the selected credential reference exists or that a key is valid. The
trusted-host launch uses a private snapshot of the checked web profile, and
refreshing models updates its route for later selections.

See the [ACP feature guide](README.md) and [operating reference](operating-reference.md) for access modes and lifecycle behavior.
