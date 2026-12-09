# API Key Model Visibility

This opt-in feature makes the desktop model picker trust the non-hidden model
catalog returned by Codex CLI for API-key authenticated hosts.

The upstream desktop UI can apply a separate Statsig `available_models`
allowlist after `model/list` succeeds. That allowlist is useful for ChatGPT
rollouts, but it can hide models exposed by an OpenAI-compatible provider even
when the provider marks them as visible. This feature bypasses that extra
allowlist only when the active host reports `authMethod = "apikey"`.

## Enable

Add the feature id to `linux-features/features.json`:

```json
{
  "enabled": [
    "api-key-model-visibility"
  ]
}
```

Then rebuild the app:

```bash
./install.sh
```

## Behavior

- API-key hosts bypass the Desktop rollout allowlist for non-hidden `model/list`
  entries. Upstream cyber-access eligibility checks remain in place.
- Upstream's API-key access-program check still applies first: a model that is
  restricted to non-standard `cyber` access programs stays hidden unless the
  host supports them.
- ChatGPT, Copilot, and Amazon Bedrock hosts keep the upstream filtering rules.
- Models that the CLI marks as hidden remain hidden.
- The feature does not grant model access. The configured provider must accept
  the selected model id.
- Reasoning choices such as Max or Ultra appear only when the selected model
  advertises those efforts and the desktop UI enables them.

## Risks

The CLI can list a model that the configured provider or current API key cannot
actually use. In that case the model will appear in the picker but the provider
may reject requests at runtime.

## Test

```bash
node --test linux-features/api-key-model-visibility/test.js
```

The fixtures contain the per-model helper from the signed upstream bundles. The
26.1201 helper carries the configured-catalog, allowlist and API-key Daybreak
gates and is patched. The 26.1204 helper dropped the desktop allowlist
(`availableModels`, `hasConfiguredModelCatalog`, `isCustomModelProvider` and
`useHiddenModels` are gone), so API-key hosts already see every non-hidden CLI
model; an exact match of that helper body is recorded as `upstream-native` and
the chunk stays byte-identical. The patch records `upstream`, `upstream-native`,
`already-applied`, or `none` only after checking the complete helper contract.
Missing, ambiguous, forged-marker, and drifted contracts reject an enabled
build; the retired query-name string is not used for drift detection.
