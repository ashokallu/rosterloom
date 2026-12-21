# Desktop Custom Providers

The signed `26.1021.22027` adapter reads provider settings through the local
request client's `fs/readFile` service and decodes its base64 response as strict
UTF-8. It retains native Codex-home discovery, refuses a remote client, and
returns a generic configuration error before dispatch on invalid file content.

Opt-in custom models for **new local tasks** in ChatGPT Community. Choose an
OpenAI, DeepSeek, MiMo, MiniMax, Muse, QwenCloud, Kimi, Mistral, or other configured model in the existing model
picker. The model determines its provider. Normal Codex CLI and Codex ACP agents
keep their existing OpenAI login and configuration.

This feature is inspired by
[Better Codex App Custom Provider Support](https://github.com/Keksuccino/Better-Codex-App-Custom-Provider-Support/tree/4e19e474330dc5266eb814e425410127aa7c1a4e).
The integration is independently implemented for the Linux feature framework;
the third-party installer, process control, signing and backup machinery are
not run or bundled.

## Native Desktop interaction

The existing flow stays intact:

1. Click the composer model/effort button to open the effort picker.
2. Click its effort/model label to open **Select model**.
3. Choose a model. Its mapped provider is used for the new task; the native
   effort controls use that model's catalog capabilities.

There is no separate provider selection, Automatic option, provider preference
in local storage, replacement menu or product stylesheet. For a local chat,
**Default** selects the configured Desktop model and reasoning effort; when no
model is configured it retains the upstream recommended choice. If the
configured pair is unavailable, the picker does not silently choose another
model. A model choice in an unsent chat applies to that draft rather than
replacing the saved default. OpenAI and custom models coexist in the same list
and task history. Other providers can be added without adding a new control to
the picker.

The native lightning **Fast mode** toggle stays in the effort picker's top row,
with its existing **1.5x speed / More usage** tooltip. OpenAI keeps the upstream
account entitlements and model service-tier metadata; routing preserves its
Fast/standard selection when starting, continuing, reopening or forking a task.
Merging catalogs preserves OpenAI's service-tier metadata as well as reasoning
levels. A provider's **Flash** model name does not enable Codex Fast mode.

[API Key Service Tier](../api-key-service-tier/README.md) remains a separate
opt-in feature for API-key hosts whose providers implement Codex service tiers.
It does not grant signed-in OpenAI Fast access or make all custom models support
Fast. Custom tasks default to standard service tier so a saved OpenAI Fast
preference cannot leak into DeepSeek, MiMo or MiniMax requests. This also applies
when reopening, forking or continuing a custom task. For another provider that
explicitly implements service tiers, list its supported request IDs in that
provider's optional `service_tiers` array (for example `["fast"]`) and retain its
model-catalog tier metadata. Both provider support and native account controls
still apply; provider-specific tiers require live verification.

## Configuration before enabling

Desktop uses a model-catalog override and sends custom provider definitions in
each task's configuration. Its stdio broker starts a separate bundled
app-server for each custom provider actually used, while OpenAI stays on the
primary server. This lets the server's provider check agree with the saved
thread on its first turn and on resume. Thread events and approval replies
return through the owning server; an interrupted server does not replay a
request. Ordinary `codex` receives neither the broker nor the override. Leave
shared `config.toml` and `auth.json` intact; do not run
vendor setup scripts or set shared `model_provider`, `forced_login_method`,
`preferred_auth_method` or `model_catalog_json` for this feature.

The main-process manager keeps its model, effort and Fast preferences in
Desktop's state directory, separate from the shared CLI configuration. Until a
Desktop preference is saved, a new chat inherits the configured CLI default.
Changes to an active provider's endpoint or credentials configuration require
a Desktop restart before that provider is used again.

The examples assume `CODEX_HOME=$HOME/.codex`. Substitute the actual home reported
by Desktop if you selected another one.

The native execution-path API supplies that home as a path string. The routing
adapter wraps it in the internal `{ codexHome }` response before loading settings
for a new task or restoring a saved custom-provider task.

1. Export the bundled OpenAI catalog using the bundled CLI:

   ```bash
   /opt/codex-desktop/resources/codex debug models --bundled > "$HOME/.codex/desktop-bundled-models.json"
   ```

2. Save the complete catalogs from the provider's current Codex documentation:

   | Provider | Catalog source | Example model IDs |
   | --- | --- | --- |
   | DeepSeek | [Codex integration](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/) | `deepseek-flash`, `deepseek-v4-pro` |
   | MiMo | [Codex configuration](https://mimo.mi.com/docs/en-US/tokenplan/integration/codex-configuration), linked `model-catalogs.json`, [Desktop catalog example](mimo-model-catalog.example.json) | `mimo-v2.6-flash`, `mimo-v2.6-pro` |
   | MiniMax | [Manual Codex setup](https://platform.minimax.io/docs/m-plan/codex#option-2%3A-manual-setup), optional capability catalog | `MiniMax-M3.1-Flash` |
   | Meta Model API | [Codex setup](https://dev.meta.ai/docs/coding-agents#setup-codex), [Desktop catalog example](muse-model-catalog.example.json) | `muse-wonder-1.0`, `muse-wonder-full-1.0` |
   | QwenCloud Token Plan | [Codex setup](https://docs.qwencloud.com/developer-guides/clients-and-developer-tools/codex), [Desktop catalog example](qwencloud-model-catalog.example.json) | `qwen3.8-max`, `qwen3.8-flash`, `deepseek-v4.1-flash-1017`, `glm-5.3` |
   | Kimi Code | [Codex setup](https://www.kimi.com/code/docs/en/third-party-tools/codex), [Desktop catalog example](kimi-model-catalog.example.json) | `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding`, `kimi-for-coding-highspeed` |
   | Mistral | [Mistral platform](https://docs.mistral.ai/), [Desktop catalog example](mistral-model-catalog.example.json) | `mistral-large-4`, `zai-glm-5-3`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` |

   Keep the provider's tool formats, reasoning levels, modalities and context
   metadata. MiMo's catalog requires `use_responses_lite: true` for its freeform
   tool support. MiniMax's current Flash catalog does not support reasoning
   effort `none`. A Flash model name is unrelated to OpenAI Fast/service tiers.

   Each provider's Responses endpoint reports thinking differently, which decides
   whether the native thinking section can show it:

   | Provider | Reasoning wire format | Native thinking section |
   | --- | --- | --- |
   | DeepSeek | raw reasoning text, no summary parts | needs the raw-text projection |
   | MiMo | raw reasoning text, no summary parts | needs the raw-text projection |
   | MiniMax | raw reasoning text, no summary parts | needs the raw-text projection |
   | QwenCloud | raw reasoning text while streaming, summary parts when finished | needs the raw-text projection for the live part |
   | Kimi Code | summary parts | shows the provider's own summary |
   | Meta Model API | summary parts, requested with `reasoning_summary: "auto"` | shows the provider's own summary |
   | Mistral | raw reasoning text, empty summary parts | needs the raw-text projection |

   A provider that streams raw reasoning text leaves the native section empty
   until the projection maps that text onto the thinking display. The projection
   is display-only and never changes stored reasoning or API replay input.

   One provider can serve more than one wire format. QwenCloud's endpoint
   answers `qwen3.8-max` with raw reasoning text while streaming and answers
   `glm-5.3` with real summary parts. The projection only applies to an item
   that carries no summary text, so each model keeps its own display.

   The projection reads the reasoning parts of an item as text. The app-server
   delivers plain text parts, and a stored rollout item carries the same text
   in a text field instead; both shapes are read as text. A part that carries
   no text keeps the upstream path instead of emptying the thinking section.

   The native thinking section is a collapsed disclosure. A finished turn shows
   a `Thought` or `Thought for 18s` header, and the trace appears when that
   header is opened. While a turn is still running the text fills the section
   only for a task whose history was loaded from disk; a task created in the
   running window shows the trace once the turn finishes. These are upstream
   display rules, and OpenAI models follow them in the same way.

   Merge all desired catalogs with the bundled catalog so OpenAI stays available:

   ```bash
   node linux-features/desktop-custom-providers/merge-model-catalogs.js \
     "$HOME/.codex/desktop-bundled-models.json" \
     "$HOME/.codex/desktop-deepseek-models.json" \
     linux-features/desktop-custom-providers/mimo-model-catalog.example.json \
     "$HOME/.codex/desktop-minimax-models.json" \
     linux-features/desktop-custom-providers/muse-model-catalog.example.json \
     linux-features/desktop-custom-providers/qwencloud-model-catalog.example.json \
     linux-features/desktop-custom-providers/kimi-model-catalog.example.json \
     linux-features/desktop-custom-providers/mistral-model-catalog.example.json \
     "$HOME/.codex/desktop-models.json"
   ```

   Include only the providers you plan to configure. The merger performs no
   network requests, preserves each model's metadata, rejects duplicate IDs and
   refuses to overwrite an existing output or follow an output symlink. For an
   update, choose a new output path, inspect it and replace `desktop-models.json`
   after preserving the previous file.

   OpenAI entries in this initial export are a bootstrap, not a permanent
   snapshot. At each Desktop app-server startup, the feature runs the bundled
   CLI's metadata-only `debug models` command (15-second maximum; no inference
   prompts). It validates that export against the native CLI's fresh, account
   cache, replaces the complete OpenAI roster, and preserves custom entries
   exactly according to non-OpenAI `model_providers` mappings. This updates
   context limits, reasoning capabilities, service tiers and new/retired models
   together. Every custom catalog model must have its routing mapping.

   The owner catalog and routing file stay unchanged. Owner-only, atomically
   replaced `desktop-model-catalog/openai.json` and `models.json` beneath
   `CODEX_HOME` hold the last verified native snapshot and generated catalog.
   If refresh fails or is offline, Desktop warns on stderr and uses that native
   snapshot with the current custom entries; a first offline launch keeps the
   owner catalog. A stale native cache or bundled fallback cannot silently
   replace verified service metadata. Metadata is fixed for a running app-server;
   restart Desktop to load a newer snapshot. No shared context-window setting,
   login, credentials, shell CLI or ACP runtime is modified.

3. Supply the desired provider environment variables privately to the Desktop
   process: `DEEPSEEK_API_KEY`, `MIMO_API_KEY`, `MINIMAX_API_KEY`, `MODEL_API_KEY`, `QWENCLOUD_API_KEY`, `KIMI_API_KEY` and/or `MISTRAL_API_KEY`. For launches
   from the app icon, place each single-line key in a same-named file under
   `${XDG_CONFIG_HOME:-$HOME/.config}/rosterloom/provider-keys/`. The launcher
   selects the directory for its application ID. Each app reads only its own
   key directory. The directory must be owner-only mode `0700`. Files must be
   owned by you, regular, free of symlinks, and mode `0600` or `0400`. The
   wrapper reads these files directly
   into its app-server environment. It never executes their contents. A nonempty
   explicitly supplied environment variable takes precedence. Key-store names
   must end in `_API_KEY`; the store cannot replace `PATH` or `CODEX_HOME`.
   Unsafe key-store permissions or invalid files stop app-server launch with a
   sanitized error. No keys are included in the app package or renderer.
   Do not place
   keys in routing JSON, command arguments, model names, this repository or chat.
   Generated provider definitions use `env_key` and `requires_openai_auth=false`;
   they do not reuse your signed-in OpenAI credentials or change auth storage.

4. Copy [the routing example](desktop-model-providers.example.json) to
   `$HOME/.codex/desktop-model-providers.json`. Keep `default_provider` as `openai`.
   Remove unused providers and mappings; each configured model ID must exactly
   match its catalog slug. The renderer reads only this non-secret file.

   The example uses MiMo's pay-as-you-go endpoint. For a MiMo Token Plan, use
   the exact endpoint issued for your account and region, for example
   `https://token-plan-cn.xiaomimimo.com/v1` or
   `https://token-plan-sgp.xiaomimimo.com/v1`, with its matching Token Plan key.
   Do not mix endpoints and credentials from different plans or regions.

   QwenCloud Token Plan is tied to Singapore (`ap-southeast-1`). Its dedicated
   Responses base URL is
   `https://token-plan.maas.qwencloudapi.com/compatible-mode/v1`; use the matching
   Token Plan key through `QWENCLOUD_API_KEY`. The regional pay-as-you-go URL is
   a different service. The example routes all four QwenCloud model IDs to
   `qwencloud`, including its DeepSeek and GLM models; vendor names do not select
   a different provider. Built-in web search is disabled until separately
   verified for this route.

   The QwenCloud catalog retains the provider's published capability metadata
   and API slugs, with locally capitalized display names and a smoke-tested
   `max` effort entry. The two Qwen models offer `low`, `medium`, `xhigh`, `max`
   and default to `xhigh`; DeepSeek and GLM offer `low`, `medium`, `high`, `xhigh`,
   `max` and default to `medium`. Their
   advertised context, modalities and tool capabilities are retained without
   enabling freeform tools or Code Mode. See the reusable
   [QwenCloud token workflow](../../.codex-council/ACP-INSTALL.md) for measuring
   this exact route and recording reasoning separately from answer generation.

   Kimi Code uses the native Responses endpoint
   `https://api.kimi.ai/coding/v1` with `KIMI_API_KEY`. The example retains
   `k3.1-pro` (**K3.1 Pro**) and `k3.1-pro-highspeed` (**K3.1 Pro Highspeed**),
   and adds `kimi-for-coding` (**K2.8 Preview**, 1,048,576 tokens) and
   `kimi-for-coding-highspeed` (**K2.7 Code Highspeed**, 262,144 tokens).
   All four entries expose `low`, `high` and `max`, with a configured default
   of `max`. Kimi documents adjustable effort for K2.8 Preview, but fixed
   thinking depth for K2.7 Code Highspeed: its three picker choices are request
   values, not distinct reasoning depths. See the provider's
   [model specifications and effort mapping](https://www.kimi.com/code/docs/en/kimi-code/models.html).
   The 1,048,576-token K3.1 contexts require Pro/Allegretto or higher; on
   Plus/Moderato reduce `k3.1-pro` to 262,144 tokens and omit its Highspeed
   variant. This catalog exposes text and image input through Responses,
   parallel calls and freeform apply-patch. Built-in web search remains disabled
   in the routing example. Use these Desktop-only files rather than replacing
   shared `config.toml` with the vendor's CLI example. Highspeed is a separate
   model and does not enable Codex Fast/service tiers.

   Mistral uses the Responses endpoint `https://api.mistral.ai/v1` with
   `MISTRAL_API_KEY`. The example retains `mistral-large-4` (**Mistral Large
   4**), `zai-glm-5-3` (**GLM-5.3 (Mistral Hosted)**), `zai-glm-5-3-flash`
   (**GLM-5.3 Flash (Mistral Hosted)**) and `deepseek-v4-1-flash-1017`
   (**DeepSeek V4.1 Flash 1017 (Mistral Hosted)**). All four advertise a
   1,048,576-token context window. Their effort choices are the values the
   endpoint accepts, measured on 2026-10-31 against the Responses endpoint:
   Large 4 accepts `low`, `medium` and `high`; both GLM models accept `low`,
   `high` and `max`; DeepSeek accepts `none`, `low`, `high`, `xhigh` and
   `max`. All four default to `low`.
   A catalog slug is the model id the endpoint receives, so these entries keep
   Mistral's own ids: the hosted GLM ids already differ from the `glm-5.3` slug
   QwenCloud uses, and the hosted DeepSeek id differs from QwenCloud's
   `deepseek-v4.1-flash-1017`. Mistral returns reasoning as raw text with an
   empty summary, so the raw-text projection applies to `mistral-` and
   `zai-glm-` model names. `zai-glm-5-3` reports no image input capability.
   Built-in web search stays disabled until it is verified for this route.

   **Local delegation compatibility:** strict Mistral Responses validation
   refuses the standalone `codex_app` task inputs that lack a `call_id`.
   The optional user-local `mistral-compat.mjs` bridge changes only standalone
   `create_thread` and `send_message_to_thread` inputs into user messages;
   paired tool outputs and unrelated request bytes remain unchanged. It uses
   loopback TLS and a separate bridge credential, and forwards the Mistral key
   only to the fixed Mistral HTTPS endpoint. It does not log request contents.
   `mistral-compat-trust.sh` preserves the launcher's existing trust roots while
   adding the local server certificate. If interactive shell startup replaces
   `SSL_CERT_FILE`, source `mistral-compat-shell-env.sh` before that default and
   call `codex_mistral_compat_shell_ca` with the shell's usual absolute CA path.
   It retains the bundle only when the Community launcher already selected it;
   other shells keep their usual default. The bridge is an owner-managed local
   workaround; it is not installed by a package build. The local launch helper
   checks the bridge over authenticated TLS, backs up the provider settings,
   and changes only the Mistral route on the next Community launch. Removing
   that route later is respected on subsequent launches. A live delegated task
   remains pending verification until the configured app is restarted and the
   affected route is tested.

   **Optional provider session caching:** the example keeps `session_cache`
   false. After building and installing source with this support, set
   `"session_cache": true` on an eligible provider and restart its Desktop
   app-server to opt in. This changes provider-side persistence: requests use
   `store: true`, and QwenCloud documents response IDs as valid for seven days.
   The inference cache itself lasts five minutes, refreshed on a hit. Automatic
   implicit caching remains available without this option. See the provider's
   [Responses reference](https://docs.qwencloud.com/api-reference/chat/openai-responses)
   and [cache documentation](https://docs.qwencloud.com/developer-guides/run-and-scale/context-cache).

   The optional launcher owns an authenticated loopback transport for the
   selected provider's exact endpoint. The signed CLI is unchanged. New tasks,
   cold resumes and forks keep their provider identity; only that provider's
   request URLs are redirected inside the child app-server's RPC stream. Other
   providers retain their existing routing. With caching disabled, the broker
   does not start this loopback transport. If no custom provider is configured,
   the launcher continues to exec the native CLI directly.

   The transport links a completed response only when the next request has the
   same task key, model and generation/tool configuration, and its full history
   matches the previous input plus output. It then sends only the new items with
   `previous_response_id` and the provider's session header. Changed history,
   changed parameters, forks, expiration and process restart start a new chain
   with the full input. Checkpoints contain hashes in memory and expire after
   four minutes, conservatively inside the provider's five-minute cache window.
   Same-task concurrent requests are rejected before provider contact. Failed,
   incomplete or interrupted responses clear their checkpoint; the bridge never
   retries a generation automatically. Requests and SSE frames are limited to
   32 MiB; a generation has a one-hour transport deadline.

   **The transport needs an endpoint that restores the stored context.** It
   sends only the new items, so a provider that accepts `previous_response_id`
   without replaying the earlier context would silently truncate the
   conversation: the app would believe the chain is intact while the model
   answered from a partial history. `session-cache-profiles.js` therefore owns
   one profile per eligible endpoint, and each profile records whether the
   endpoint was measured to replay stored state. The registry is authoritative
   and a caller cannot override it. `session-cache-probe.mjs` establishes the
   capability for any registered provider and is the only accepted basis for
   enabling it.

   | Provider | Endpoint | Replays stored state | Opt-in |
   | --- | --- | --- | --- |
   | QwenCloud Token Plan | `token-plan.maas.qwencloudapi.com/compatible-mode/v1` | yes | `session_cache: true` |
   | MiniMax | `api.minimax.io/v1` | no | refused |

   MiniMax is registered but not eligible. Measured on 2026-10-26 against
   `MiniMax-M3.1-Flash`, the endpoint accepts `previous_response_id` and lowers
   the billed input, but it reports `store=false`, does not expose `GET` or
   `DELETE /responses/{id}`, and does not give the model the stored context: a
   chained request answered that it had no verification code while the same
   request with the full input resent answered correctly. Enabling the option
   for MiniMax is refused at launch with that reason rather than dropping the
   conversation. Its Responses endpoint already caches prefixes, so ordinary
   implicit caching keeps working without the option.

   Cache hits continue through the native `cachedInputTokens` event field. When
   QwenCloud reports cache creation in `usage.x_details`, the transport also
   exposes its measured total through `input_tokens_details.cache_write_tokens`
   for native usage consumers. Missing creation values are left absent. The
   existing stats-bar cache percentage represents cache reads, not creation.

   A live Singapore probe on 2026-10-25 verified `qwen3.8-max` at low effort:
   stored context, a synthetic function call and its result all succeeded;
   the final request reported 4,217 cached tokens out of 4,396 input tokens.
   The same probe run against MiniMax on 2026-10-26 failed at the stored-context
   step, which is why its profile is marked ineligible.
   All three test responses were deleted. This proves the API mechanism; it
   does not establish installed Desktop acceptance or qualify the other models.
   The opt-in applies to the models mapped to `qwencloud` in the routing file.

   The reusable probe defaults to printing its plan without contacting a model:

   ```bash
   node linux-features/desktop-custom-providers/session-cache-probe.mjs
   node linux-features/desktop-custom-providers/session-cache-probe.mjs --run \
     --output "${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-dev/qwen-session-cache-probe"
   node linux-features/desktop-custom-providers/session-cache-probe.mjs --run \
     --provider minimax \
     --output "${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-dev/minimax-session-cache-probe"
   ```

   Use an unused output directory under `${XDG_CACHE_HOME:-$HOME/.cache}`.
   The probe sends synthetic context only, makes at most three generation
   requests, uses the configured private key file for the selected provider, and
   attempts to delete every response it creates. A separate key path can be
   supplied with `--key-file`. It never edits user settings. An endpoint that
   does not expose response deletion records that fact instead of failing the
   fixture, because cleanup is not part of the capability under test.

   The MiMo example also exposes the smoke-tested `max` request value while
   retaining `none`, `low`, `medium`, `high` and the existing `low` defaults.
   It preserves Responses-lite, Code Mode, native instructions and the MiMo Pro
   startup-context override described below. When refreshing an owner-maintained
   vendor catalog, retain the additional `max` entry before merging it.

   Request values can be aliases. Qwen3.8 maps `max` to `xhigh`; QwenCloud GLM
   maps `xhigh` to `max`; QwenCloud DeepSeek maps `xhigh` to `high` and accepts
   `max` directly. MiMo maps `max` to `high` and currently uses identical
   reasoning behavior for all enabled effort values. A selectable Max entry
   does not promise a distinct stronger mode. See the
   [QwenCloud Responses reference](https://docs.qwencloud.com/api-reference/chat/openai-responses)
   and [MiMo Responses reference](https://mimo.mi.com/docs/en-US/api/chat/responses).

   HTTPS and loopback HTTP endpoints are accepted. URLs containing credentials,
   queries or fragments, inline keys and arbitrary provider settings are
   rejected. Custom routes use `wire_api="responses"`; a Chat Completions-only
   endpoint is insufficient. The optional `web_search: "disabled"` field turns
   off built-in search for that provider's tasks; the example uses it for
   DeepSeek and MiMo.

   Muse uses provider ID `meta`, endpoint `https://api.meta.ai/v1`, and
   `MODEL_API_KEY`. Set `"credential_source": "muse-cli"` on the Meta provider
   to read `providers.meta.api_key` from
   `${XDG_CONFIG_HOME:-$HOME/.config}/muse/auth.json` on every Desktop launch.
   This uses the same private-file parser as Muse ACP and takes precedence over
   a separate `MODEL_API_KEY` environment value or Desktop key file. A missing,
   invalid or unsafe Muse auth file stops launch with a sanitized error; it
   cannot silently fall back to a stale key. The OAuth `access_token` is a
   separate credential and is not selected for the Responses API. Restart
   Community after changing Muse CLI authentication. Add this field only after
   installing a build that supports it; older routing runtimes reject it.
   The generic API-key configuration remains available when the field is omitted.
   Its catalog sets high reasoning by default, automatic
   reasoning summaries, a 1,048,576-token context window and compaction at
   900,000 tokens. The effort choices match the local Muse ACP configuration:
   `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` and `ultra`.
   Meta Responses rejects raw custom tools, so Muse uses Codex's standard
   function tools rather than freeform apply-patch or Code Mode declarations.
   Muse Wonder currently returns namespaced MCP calls as a single dotted name,
   such as `mcp__codex_app.read_thread`. The shared source-built CLI's
   [MCP compatibility repair](../structured-user-decisions/README.md#shared-cli-composition)
   resolves that spelling to the exact registered MCP tool without changing
   authentication or approvals. Rebuild the native helper and package to obtain
   the repair; changing the model catalog to Code Mode is not a workaround for
   this endpoint. DeepSeek's properly separated namespace/name and MiniMax's
   Code Mode calls retain their normal routing.
   These model capabilities apply only to Muse; leave the
   CLI's shared model, provider, context and authentication settings intact.
   The Meta provider's `reasoning_summary: "auto"` override also prevents an
   inherited CLI summary preference from replacing that choice on task start,
   reopen, fork or continuation. The optional provider field accepts `none`,
   `auto`, `concise` or `detailed`; omitted fields preserve existing behavior.
   Add it to local routing settings only after installing a build that supports
   the field. Older builds reject unrecognized provider fields.
   See Meta's [Responses protocol](https://dev.meta.ai/docs/protocols/responses).

   Meta currently rejects recursive function-parameter schemas. Connected
   Gmail tools for creating/updating drafts, sending and forwarding messages
   contain recursive MIME attachment schemas; advertising them can reject an
   entire Muse turn before any tool is called. A custom provider may declare
   `disabled_app_tools`, a map of connector IDs to exact Apps policy tool names:

   ```json
   "disabled_app_tools": {
     "connector_2128aebfecb84f64a069897515042a44": [
       "gmail.create_draft", "gmail.forward_emails",
       "gmail.send_email", "gmail.update_draft"
     ]
   }
   ```

   Use the connector ID and the qualified tool name from your connected tool
   registry, not the namespace-local wire name. The registry is
   `~/.codex/cache/codex_apps_tools/*.json`, where each entry carries
   `connector_id` and a qualified `tool.name` such as `gmail.send_email`;
   `~/.codex/plugins/cache/*/gmail/*/.app.json` carries the connector ID.
   Routing applies upstream Apps `enabled=false` policies to those exact tools
   on task start, resume and fork. It preserves other tools, approval policies,
   provider credentials and the shared CLI configuration. Other providers
   retain their existing tool access. These four Gmail actions are unavailable
   to Muse while excluded; schemas are never weakened or rewritten. Add this
   setting only after installing a build that supports `disabled_app_tools`; an
   older build rejects the new field. Reopen an existing Muse task after
   activation to refresh its task-local configuration before retrying.

   An unknown connector ID or tool name matches no tool, so the exclusion is
   silently inert and Meta returns the same recursive-schema error. Confirm the
   pair against the registry after a connector upgrade.

After configuration, enable `desktop-custom-providers` for the next separately
authorized build. It remains disabled by default. Catalog changes require a
Desktop restart. Routing JSON is reread for each new local task and when restoring
a custom task's provider definition.

## Routing and isolation

- MiMo, MiniMax, DeepSeek and QwenCloud turns show their reasoning content in
  the native thinking section when the provider supplies no summary text. These
  endpoints stream their visible thinking as raw reasoning text and never send
  summary parts, so the Desktop renderer would otherwise show an empty thinking
  section. The same fallback keeps completed and reopened reasoning visible.
  Real summaries take precedence; other models retain upstream behavior. This
  is a display projection: stored reasoning, API replay input, effort and
  provider requests are unchanged.
- The projected parts are read as text in every shape an item can carry, and a
  part without text keeps the upstream path. A malformed item therefore cannot
  empty the thinking section.
- Kimi and Meta send real summary parts, so their thinking already reaches the
  native thinking section without a projection. A provider added to the routing
  example must declare its reasoning display behavior, or the focused checks
  fail.
- Exact model mappings choose the provider. Unmapped models and the native
  default use OpenAI; no separate provider choice can disagree with a model.
- Explicit upstream task-provider requests and remote hosts retain their
  upstream behavior.
- Reopening or forking a task reads its saved provider and model, then restores
  the provider's current Desktop settings. Existing OpenAI tasks can reopen
  without the routing file. Changing an existing task to a model from another
  provider requires a new task; same-provider model changes remain available.
- The local sidebar includes all provider histories while preserving explicit
  filters. Local prewarming is disabled so a task cannot be reused with a
  different provider's configuration.
- With no Desktop catalog, routing file or provider-key store, the wrapper
  starts the bundled CLI with its original arguments. Standard local chats
  work without creating provider settings. A leftover catalog with missing
  routing, or malformed or unreadable routing, blocks new routed tasks.
  Custom tasks still require their saved provider to reopen. Removed providers or mismatched saved model mappings
  fail explicitly; there is no fallback to another billed provider.

Model, effort and Fast choices use a feature-owned namespace in the Desktop
browser profile. The native preference writers retain their existing update
and invalidation flow; local choices overlay Desktop config reads. They never
write the CLI's shared model defaults or service tier. Remote hosts keep their
upstream settings path. Stored preferences contain only model/effort/tier
values, never API keys, and survive Desktop restarts. Resetting the model
inherits the unchanged CLI default; disabling the feature leaves these
preferences unused. When a new chat has no Desktop model preference, its
effective configured default model still selects the matching provider.
Explicit config-editor writes retain upstream behavior.

Reopening or forking a custom task also restores its saved reasoning effort
alongside its saved model. The host's OpenAI default effort must not replace
that pair: an unsupported inherited effort can leave the native effort slider
without a selection. An explicit model override retains its own effort choice.

The launcher sets Electron's `CODEX_CLI_PATH` to a feature-owned wrapper that
executes the unchanged bundled CLI with a process-local `model_catalog_json`
override for the refreshed catalog described above. It changes neither `PATH`,
`CODEX_HOME`, shell `codex`, shared configuration nor OpenAI auth. The separately
pinned Codex ACP runtime retains its credentials and admission boundary.
The catalog override follows all native Desktop arguments, including config
flags after `app-server`; Codex otherwise discards the earlier config group
and silently returns the standard model catalog.

Desktop also passes the same `CODEX_CLI_PATH` to `node_repl`, whose trusted
config connection starts its own app-server for `config/read` and
`configRequirements/read`; Browser Use reads its requirements through that
connection. MCP servers receive a filtered environment without
`CODEX_LINUX_APP_DIR`, so the wrapper treats that caller as non-Desktop: it
locates the bundled CLI from its own installed layout and runs it unchanged,
without the catalog override, provider keys or broker. If the layout cannot
be resolved, it fails closed instead of guessing another executable.

This feature conflicts with `community-profile-isolation` and
`shared-app-server-socket`, which own the same Desktop CLI-selection boundary.
The exact bundled `resources/codex` path selected by Computer Use is accepted
and wrapped; other existing `CODEX_CLI_PATH` overrides are rejected. Disabling and rebuilding
restores upstream process selection; catalogs, routing JSON, credentials and
thread history are preserved. No package dependencies are added.

## Optional Apps, for every model

Before creating a local chat, an **Apps On / Apps Off** control appears directly
after the computer/cloud selector in the setup bar. The gear stays at the end
of the bar. In an existing chat, **Enable apps / Disable apps** appears below
**Archive** in the header's `…` menu, with an **Applies after restart** note.
There is no permanent Apps row below the composer. The control applies to OpenAI
and every custom provider. With no saved preference, the renderer control
requests Apps **Off** for new local tasks. The setup control remembers the
default for new local tasks; the menu saves only the current task's choice. A
fork inherits its source task's choice.

Off sends `config.features.apps = false` on task creation or cold resume. This
removes connected Apps from that task's tool catalog. Local tools and independent
MCP servers retain their own settings. On restores Apps, subject to the existing
connections, permissions and approvals. The switch does not edit shared CLI
configuration, provider credentials, model metadata or other feature settings.

The menu action reflects the saved choice or a known state recorded by the
renderer control. A task it created with Apps off offers **Enable apps** and
keeps that recorded choice after restart. For an older conversation with no
saved or known state, the menu assumes Apps **On**; its effective state is
unknown until the control applies a choice.

The renderer applies the override to the task-creation methods it handles,
including `thread/startAeon`, using the same method list as custom-provider
routing. Requests that do not configure a task are left untouched.

The main process's store is the one persisted choice for each task and for the
new-chat default. The renderer keeps a mirror of it, plus any change it has not
yet delivered, and reaches the main process over the shared Linux host request
bridge, on the route `vscode://codex/codex-linux-desktop-apps`. The bridge sits
behind upstream's trusted-IPC check, runs only registered routes and answers only
the sending view; the app-server never sees the request. A toggle is sent to the main process immediately. Until it is
acknowledged, the control shows that it is saving or has not been saved yet;
undelivered changes are retried when the renderer starts or next reads its
record. A main-only request cannot see an undelivered change. A user choice beats a
synthesized default. A choice that names the revision it observed beats that
record even when the wall clock stepped backwards; otherwise the later
timestamp wins, and the same millisecond keeps the stored choice while the
other window adopts it. **Not saved yet** clears only after that choice is
stored, and a sync outage is reported for a delivered choice too. An unknown
existing task resumes with Apps on for that request only; the synthesized
value is not stored. With no bridge, a create does not inject the renderer's
empty-mirror default.

Before a task request, the renderer reads the main process's record and forwards
the choice it holds. A request whose record cannot be read defers to the main
process, unless the renderer holds an undelivered change of its own. A choice the
main process changes is shown in the menu after the next read, at most once every
two seconds per task. If the route does not answer, the renderer backs off
starting at 60 seconds; during that cooldown it defers to main instead of
forwarding a previously delivered, potentially stale choice.

Compatibility limits: the bridge case is injected as text into upstream's window
message handler, and an unproved handler leaves the route unregistered. The
injection has been exercised against the signed bundle outside the app. The explicit `config.features.apps` flag still travels on task requests,
as it always has. A build and a live check are needed before this path is relied on.

The current upstream app-server ignores configuration overrides when resuming
an already loaded task, and has no public Apps update method. Changing its choice
therefore displays **Restart required** when a known loaded setting differs
from the saved choice. Fully quit and reopen Community to apply it on the next load,
or create a new task to use the new-task default immediately. Saving the choice
does not interrupt an active turn. Cold resume requests are not treated as proof
of the active flag, because another window can race the loaded-task check, and a
task whose running state is unknown is never reported as a pending change.
Remote tasks do not show this local menu action; non-local setup selections
disable the local Apps control.
Storage failures are shown explicitly rather than silently reverting to CLI
configuration, and a choice that could not be saved never changes the reported
state. Preferences are private to the Desktop browser profile.

Removing unused Apps can reduce input context and prompt processing. It does not
guarantee a decoding-rate increase or a particular tokens-per-second result;
measure time to first output and streamed generation separately.

[Codex Apps and the Desktop Apps control](../../docs/codex-apps-and-desktop-apps-control.md)
records what the connected-app catalog is, why this control exists, the
measured request-size and prompt-cache cost it removes, and the tradeoffs of
defaulting it off. The decision record, including the rejected alternative and
the maintainer's statements behind each choice, is
[ADR-0002](../../docs/adrs/0002-model-agnostic-desktop-apps-control.md).

## MiMo Pro startup context

For `mimo-v2.6-pro` with `tool_mode: "code_mode_only"` and
`use_responses_lite: true`, set `supports_search_tool: true` in its Desktop
catalog entry. Apply this override to both `desktop-mimo-models.json` and the
merged `desktop-models.json`, and retain it when refreshing the vendor catalog.
This uses the existing code-mode discovery path: eligible deferred MCP tool definitions
stay out of the initial prompt, while tools remain callable through `tools` and
discoverable through `ALL_TOOLS`. Existing tool approvals still apply.

The catalog loads when the Desktop app-server starts, so fully quit and reopen
Community after changing it. This can substantially reduce startup context when
many eligible tools are connected. The synthetic MCP deferral probe does not
establish that connected Apps receive the same treatment; use the Apps control
above to exclude unused Apps. It does not guarantee a provider generation rate or
remove delays from an already large conversation. Keep the provider's other
reasoning, context and tool metadata intact.

## Validation boundary

```bash
node --test linux-features/desktop-custom-providers/test.js
bash -n linux-features/desktop-custom-providers/*.sh
```

Focused checks cover multi-provider model routing, OpenAI defaults, explicit and
remote boundaries, saved-provider restoration, config failure, catalog merging,
wrapper isolation, private preference persistence, the raw-text reasoning
projection for every routed provider, the declared per-provider reasoning
display behavior, summary precedence, the reasoning part shapes the projection
reads, patch drift and idempotence. Session-cache checks cover the provider
registry, the verified context-replay capability, the refusal of a provider
that cannot restore stored state and the launcher's precise rejection of that
opt-in. Apps checks cover defaults, task isolation,
forks, cold versus loaded resumes, storage failures and preservation of
independent MCP configuration. The Apps control checks also cover the state a
task runs with: a task started with Apps off offers **Enable apps**, every
upstream creation path carries the override and records the running state, the
toggle flips and cancels that state, a restarted app restores the saved choice
without inventing a pending change, each task keeps its own choice, a failed
save is reported instead of claimed, and the injected renderer form stays
self-contained. The routing checks drive the patched upstream request client
end to end: every creation route sends the disabled choice, carries the
custom-provider mapping, records it for the task, shows it again after the
renderer is recreated, and reports a failed save. The feature patches the
request-routing and
reasoning projection owners in the initial asset. The configured-default and
draft owner is the native composer chunk, patched by its own descriptor; the
routing and reasoning owners leave that chunk byte-identical.
On signed upstream `26.1016.51333`, Codex-home discovery uses the native
`executionPaths.readCodexHome` owner while file reads retain their filesystem
RPC. Missing or ambiguous owners reject the patch. The signed excerpts are in
`fixtures/routing-contract-26.1016.json`.
The reasoning projection and visibility excerpts are in
`fixtures/reasoning-contract-26.1016.json`.
On signed upstream `26.1215.41732`, that owner is
`async/440541.e375b050fa.js`, the only webview asset that satisfies the full
composer contract. The matched `selectModel` member is the argument object of
the composer's daybreak-toggle call rather than a prop handed to the picker:
the anchor only harvests the component-scope identifiers it names. The select
callback takes the pick source before the options, so the draft override is
written to the options argument. The configured pair is bound separately from
upstream's own default binding, so the picker's fallback entry keeps the
upstream value. Missing, ambiguous, shadowed or rebound owners reject the patch
instead of reaching an unrelated picker.

Feature-only and full-enabled official builds, cross-format packaging,
installation, native task creation, provider-authenticated generation,
continuation and simultaneous OpenAI Codex ACP use require separate build/live
acceptance. A browser fixture of the native picker with synthetic host/model
inputs does not prove installed behavior or provider compatibility.
