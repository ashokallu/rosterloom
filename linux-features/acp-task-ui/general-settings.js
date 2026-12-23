"use strict";

// Proposed source for linux-features/acp-task-ui/general-settings.js.
//
// Adds a separate "App-wide ACP" section to the native General settings page,
// adjacent to Composer stats when that feature is enabled. The section keeps
// the native Section/Stack/Row/React seam used by composer-stats-bar/settings.js:
//   - Role doctrine: Off / Observe / Enforce (Off and Observe roll back in one click)
//   - Enable ACP: On / Off global ACP availability
//   - ACP layout: Classic / Ledger shared by Composer and Workbench
//
// The General settings chunk can load before the composer/turn picker. The
// descriptor injects a narrow settings-only bridge into that chunk using the
// same staged host request module and trusted host routes as the renderer
// bridge. The component prefers the full renderer bridge when it is present,
// and otherwise uses this narrow bridge. Neither bridge has grant methods.

const path = require("node:path");
const {
  findWebviewAssetsContaining,
  createWebviewAssetEdits,
  stageCodexRequestWebviewAsset,
} = require("../../scripts/patches/lib/assets.js");
const { GENERAL_SETTINGS_NEEDLES, rspackModules, settingsContract } = require("../../scripts/patches/lib/general-settings.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { ROUTES } = require("./host-main-bridge.js");

const COMPONENT = "codexLinuxAppwideAcpSettings";
const COMPOSER_COMPONENT = "codexLinuxComposerStatsSettings";
const BRIDGE_GLOBAL = "__codexLinuxAcpAppwideSettingsBridge";
const BRIDGE_MARKER = "codexLinuxAppwideAcpSettingsBridgeV1";
const SETTINGS_LAYOUT_EVENT = "codex-acp-layout-change";

const APP_WIDE_ROUTES = Object.freeze({
  acpStartupStatus: ROUTES.acpStartupStatus,
  setAcpStartupEnabled: ROUTES.setAcpStartupEnabled,
  readAcpCouncilLayout: ROUTES.readAcpCouncilLayout,
  writeAcpCouncilLayout: ROUTES.writeAcpCouncilLayout,
  readCouncilProductionMode: ROUTES.readCouncilProductionMode,
  setCouncilProductionMode: ROUTES.setCouncilProductionMode,
});

function renderAppwideAcpSettings(React, Section, Stack, Row, Toggle) {
  const h = React.createElement;
  const MODE_LABELS = { off: "Off", observe: "Observe", enforce: "Enforce" };
  const LAYOUT_LABELS = { classic: "Classic", ledger: "Ledger" };
  const BRIDGE_MISSING = "The trusted host settings bridge is unavailable in this view.";
  const TOKENS = {
    accent: "var(--interactive-bg-accent-default, #5b7cff)",
    accentText: "var(--text-token-text-inverted, #ffffff)",
    border: "var(--border-token-border-medium, rgba(255,255,255,0.18))",
    surface: "var(--main-surface-secondary, rgba(255,255,255,0.05))",
    secondaryText: "var(--text-token-text-secondary, #a3a3a3)",
    errorText: "var(--text-token-text-error, #ff8f8f)",
    errorSurface: "var(--main-surface-danger, rgba(255,90,90,0.12))"
  };
  const styles = {
    control: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "6px", minWidth: "0", width: "100%", maxWidth: "320px" },
    group: { display: "inline-flex", flexWrap: "wrap", gap: "4px", padding: "3px", borderRadius: "10px", border: "1px solid " + TOKENS.border, background: TOKENS.surface, maxWidth: "100%", boxSizing: "border-box" },
    summary: { margin: "0", fontSize: "12px", lineHeight: "1.4", color: TOKENS.secondaryText, overflowWrap: "anywhere" },
    srOnly: { position: "absolute", width: "1px", height: "1px", margin: "-1px", padding: "0", overflow: "hidden", clip: "rect(0, 0, 0, 0)", whiteSpace: "nowrap", border: "0" },
    error: { margin: "0", padding: "7px 9px", borderRadius: "8px", border: "1px solid " + TOKENS.errorText, background: TOKENS.errorSurface, color: TOKENS.errorText, fontSize: "12px", lineHeight: "1.4", overflowWrap: "anywhere", maxWidth: "100%", boxSizing: "border-box" },
    confirm: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px", borderRadius: "10px", border: "1px solid " + TOKENS.border, background: TOKENS.surface, maxWidth: "100%", boxSizing: "border-box" },
    confirmText: { margin: "0", fontSize: "12px", lineHeight: "1.45", color: "inherit", overflowWrap: "anywhere" },
    confirmActions: { display: "flex", flexWrap: "wrap", gap: "6px" },
    primary: { appearance: "none", font: "inherit", fontSize: "13px", lineHeight: "1.25", minHeight: "32px", padding: "6px 11px", borderRadius: "8px", border: "1px solid " + TOKENS.accent, background: TOKENS.accent, color: TOKENS.accentText, fontWeight: 600, cursor: "pointer" },
    secondary: { appearance: "none", font: "inherit", fontSize: "13px", lineHeight: "1.25", minHeight: "32px", padding: "6px 11px", borderRadius: "8px", border: "1px solid " + TOKENS.border, background: "transparent", color: "inherit", fontWeight: 500, cursor: "pointer" },
    toggleWrap: { display: "inline-flex", alignItems: "center", minHeight: "32px" },
    retry: { appearance: "none", font: "inherit", fontSize: "12px", lineHeight: "1.25", minHeight: "28px", padding: "4px 9px", borderRadius: "8px", border: "1px solid " + TOKENS.border, background: "transparent", color: "inherit", cursor: "pointer" }
  };

  function messageOf(error, fallback) {
    const raw = error && typeof error.error === "string" ? error.error
      : error && typeof error.message === "string" ? error.message
        : typeof error === "string" ? error : "";
    const trimmed = String(raw || fallback || "the host did not confirm the change").replace(/\s+/g, " ").trim().slice(0, 240);
    const text = trimmed || "the host did not confirm the change";
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  function withPeriod(text) {
    return /[.!?]$/.test(text) ? text : text + ".";
  }
  function resultOf(result, fallback) {
    if (!result || result.error || result.ok === false) throw new Error(messageOf(result, fallback));
    return result;
  }
  function bridgeHasSettingsApi(value) {
    if (!value || typeof value !== "object") return false;
    return typeof value.readCouncilProductionMode === "function" &&
      typeof value.setCouncilProductionMode === "function" &&
      typeof value.readAcpCouncilLayout === "function" &&
      typeof value.writeAcpCouncilLayout === "function" &&
      typeof value.setAcpEnabled === "function" &&
      (typeof value.readAcpAppWideState === "function" || typeof value.syncAcpEnabled === "function");
  }
  function settingsBridge() {
    const full = globalThis.__codexLinuxAcpTaskUiBridge;
    if (bridgeHasSettingsApi(full)) return full;
    const narrow = globalThis.__codexLinuxAcpAppwideSettingsBridge;
    if (bridgeHasSettingsApi(narrow)) return narrow;
    return null;
  }
  function optionStyle(active, disabled) {
    return {
      appearance: "none", font: "inherit", fontSize: "13px", lineHeight: "1.25", minHeight: "32px",
      padding: "6px 12px", borderRadius: "8px",
      cursor: disabled && !active ? "not-allowed" : active ? "default" : "pointer",
      border: "1px solid " + (active ? TOKENS.accent : "transparent"),
      background: active ? TOKENS.accent : "transparent",
      color: active ? TOKENS.accentText : "inherit",
      fontWeight: active ? 600 : 500,
      opacity: disabled && !active ? 0.55 : 1
    };
  }
  const [doctrine, setDoctrine] = React.useState({ loading: true, saving: null, mode: null, status: "off", version: null, protocolPinned: false, confirm: false, error: "", loadFailed: false, unknown: false });
  const [acp, setAcp] = React.useState({ loading: true, saving: null, enabled: false, error: "", loadFailed: false });
  const [layout, setLayout] = React.useState({ loading: true, saving: null, value: "classic", persisted: true, error: "", notice: "", loadFailed: false });
  const [reload, setReload] = React.useState(0);
  const serial = React.useRef({ doctrine: 0, acp: 0, layout: 0 });
  const confirmRef = React.useRef(null);

  React.useEffect(function () {
    let alive = true;
    const bridge = settingsBridge();
    if (!bridge) {
      setDoctrine(function (prev) { return Object.assign({}, prev, { loading: false, saving: null, mode: null, confirm: false, error: BRIDGE_MISSING, loadFailed: true }); });
      setAcp(function (prev) { return Object.assign({}, prev, { loading: false, saving: null, enabled: false, error: BRIDGE_MISSING, loadFailed: true }); });
      setLayout(function (prev) { return Object.assign({}, prev, { loading: false, saving: null, value: "classic", error: BRIDGE_MISSING, notice: "", loadFailed: true }); });
      return function () { alive = false; };
    }

    const doctrineSerial = ++serial.current.doctrine;
    Promise.resolve().then(function () {
      return bridge.readCouncilProductionMode();
    }).then(function (result) {
      if (!alive || serial.current.doctrine !== doctrineSerial) return;
      const value = resultOf(result, "the host did not confirm Role doctrine");
      if (!["off", "observe", "enforce"].includes(value.mode)) throw new Error("the host did not confirm Role doctrine");
      setDoctrine(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, mode: value.mode,
          status: typeof value.status === "string" ? value.status : value.mode,
          version: typeof value.version === "number" ? value.version : null,
          protocolPinned: value.protocolPinned === true,
          confirm: false, error: "", loadFailed: false
        });
      });
    }).catch(function (error) {
      if (!alive || serial.current.doctrine !== doctrineSerial) return;
      setDoctrine(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, mode: null, confirm: false,
          error: withPeriod(messageOf(error, "the host could not read Role doctrine")),
          loadFailed: true
        });
      });
    });

    const acpSerial = ++serial.current.acp;
    Promise.resolve().then(function () {
      if (typeof bridge.readAcpAppWideState === "function") return bridge.readAcpAppWideState();
      return Promise.resolve(bridge.syncAcpEnabled()).then(function (result) {
        const value = resultOf(result, "the host did not confirm App-wide ACP");
        if (typeof bridge.acpAppWideEnabled === "boolean") {
          return { enabled: value.enabled === true, defaultEnabled: bridge.acpAppWideEnabled };
        }
        return value;
      });
    }).then(function (result) {
      if (!alive || serial.current.acp !== acpSerial) return;
      const value = resultOf(result, "the host did not confirm App-wide ACP");
      const enabled = typeof value.defaultEnabled === "boolean" ? value.defaultEnabled
        : typeof value.enabled === "boolean" ? value.enabled : null;
      if (enabled === null) throw new Error("the host did not confirm App-wide ACP");
      setAcp(function (prev) {
        return Object.assign({}, prev, { loading: false, saving: null, enabled: enabled, error: "", loadFailed: false });
      });
    }).catch(function (error) {
      if (!alive || serial.current.acp !== acpSerial) return;
      setAcp(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, enabled: false,
          error: withPeriod(messageOf(error, "the host could not read App-wide ACP")),
          loadFailed: true
        });
      });
    });

    const layoutSerial = ++serial.current.layout;
    Promise.resolve().then(function () {
      return bridge.readAcpCouncilLayout();
    }).then(function (result) {
      if (!alive || serial.current.layout !== layoutSerial) return;
      const value = resultOf(result, "the host did not confirm the ACP layout");
      if (value.layout !== "classic" && value.layout !== "ledger") throw new Error("the host did not confirm the ACP layout");
      setLayout(function (prev) {
        return Object.assign({}, prev, { loading: false, saving: null, value: value.layout, error: "", notice: "", loadFailed: false });
      });
    }).catch(function (error) {
      if (!alive || serial.current.layout !== layoutSerial) return;
      setLayout(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, value: "classic",
          error: withPeriod(messageOf(error, "the host could not read the ACP layout")),
          loadFailed: true
        });
      });
    });

    return function () { alive = false; };
  }, [reload]);

  React.useEffect(function () {
    if (doctrine.confirm && confirmRef.current && typeof confirmRef.current.focus === "function") {
      confirmRef.current.focus();
    }
  }, [doctrine.confirm]);

  function retryAll() {
    setDoctrine(function (prev) { return Object.assign({}, prev, { loading: true, saving: null, confirm: false, error: "", loadFailed: false }); });
    setAcp(function (prev) { return Object.assign({}, prev, { loading: true, saving: null, error: "", loadFailed: false }); });
    setLayout(function (prev) { return Object.assign({}, prev, { loading: true, saving: null, error: "", notice: "", loadFailed: false }); });
    setReload(function (n) { return n + 1; });
  }

  function requestEnforce() {
    if (doctrine.loading || doctrine.saving !== null || doctrine.loadFailed) return;
    if (doctrine.mode === "enforce") return;
    setDoctrine(function (prev) { return Object.assign({}, prev, { confirm: true, error: "" }); });
  }

  function cancelEnforce() {
    setDoctrine(function (prev) { return Object.assign({}, prev, { confirm: false }); });
  }

  function saveDoctrine(mode, confirmEnforce) {
    if (!["off", "observe", "enforce"].includes(mode)) return;
    if (mode === "enforce" && confirmEnforce !== true) {
      requestEnforce();
      return;
    }
    if (doctrine.loading || doctrine.saving !== null || doctrine.loadFailed) return;
    // An unknown or invalid host state can be rewritten, even when the cached
    // mode already matches: the cached value may be stale.
    const hostStateKnown = doctrine.unknown !== true && doctrine.status !== "invalid";
    if (hostStateKnown && doctrine.mode === mode) return;
    const bridge = settingsBridge();
    if (!bridge) {
      setDoctrine(function (prev) { return Object.assign({}, prev, { confirm: false, error: BRIDGE_MISSING }); });
      return;
    }
    const requestSerial = ++serial.current.doctrine;
    const previousMode = doctrine.mode;
    setDoctrine(function (prev) { return Object.assign({}, prev, { saving: mode, confirm: false, error: "" }); });
    Promise.resolve().then(function () {
      return bridge.setCouncilProductionMode({ mode: mode, confirmEnforce: mode === "enforce" && confirmEnforce === true });
    }).then(function (result) {
      if (serial.current.doctrine !== requestSerial) return;
      const value = resultOf(result, "the host did not confirm the new Role doctrine mode");
      if (value.mode !== mode) throw new Error("the host did not confirm the new Role doctrine mode");
      setDoctrine(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, mode: value.mode,
          status: typeof value.status === "string" ? value.status : value.mode,
          version: typeof value.version === "number" ? value.version : prev.version,
          protocolPinned: value.protocolPinned === true,
          confirm: false, error: "", loadFailed: false
        });
      });
    }).catch(function (error) {
      if (serial.current.doctrine !== requestSerial) return;
      const reason = withPeriod(messageOf(error, "the host refused the Role doctrine change"));
      // The write may have reached the file before the acknowledgement was
      // lost, so the previous mode is not a safe claim. Read the host again
      // and report what it holds, or an unknown state that can be rewritten.
      const reader = settingsBridge();
      const reread = reader && typeof reader.readCouncilProductionMode === "function"
        ? Promise.resolve(reader.readCouncilProductionMode())
        : Promise.resolve(null);
      Promise.resolve(reread).then(function (value) {
        if (serial.current.doctrine !== requestSerial) return;
        const confirmed = value && typeof value === "object" && typeof value.mode === "string" ? value.mode : null;
        const previousLabel = confirmed ? MODE_LABELS[confirmed] : "The current mode";
        const message = reason + " " + previousLabel + (confirmed ? " is active." : " is unknown; read it again or choose a mode.");
        setDoctrine(function (prev) {
          return Object.assign({}, prev, {
            saving: null, confirm: false, error: message,
            mode: confirmed === null ? prev.mode : confirmed,
            status: confirmed === null ? "unknown" : confirmed,
            unknown: confirmed === null
          });
        });
      }, function () {
        if (serial.current.doctrine !== requestSerial) return;
        setDoctrine(function (prev) {
          return Object.assign({}, prev, {
            saving: null, confirm: false, unknown: true, status: "unknown",
            error: reason + " The current mode is unknown; read it again or choose a mode."
          });
        });
      });
    });
  }

  function saveAcp(enabled) {
    if (acp.loading || acp.saving !== null || acp.loadFailed) return;
    const next = enabled === true;
    if (acp.enabled === next) return;
    const bridge = settingsBridge();
    if (!bridge) {
      setAcp(function (prev) { return Object.assign({}, prev, { error: BRIDGE_MISSING }); });
      return;
    }
    const requestSerial = ++serial.current.acp;
    const previousEnabled = acp.enabled;
    setAcp(function (prev) { return Object.assign({}, prev, { saving: next, error: "" }); });
    Promise.resolve().then(function () {
      return bridge.setAcpEnabled({ enabled: next });
    }).then(function (result) {
      if (serial.current.acp !== requestSerial) return;
      const value = resultOf(result, "the host did not confirm App-wide ACP");
      const confirmed = typeof value.defaultEnabled === "boolean" ? value.defaultEnabled
        : typeof value.enabled === "boolean" ? value.enabled : null;
      if (confirmed !== next) throw new Error("the host did not confirm App-wide ACP");
      setAcp(function (prev) {
        return Object.assign({}, prev, { loading: false, saving: null, enabled: confirmed, error: "", loadFailed: false });
      });
    }).catch(function (error) {
      if (serial.current.acp !== requestSerial) return;
      const previousLabel = previousEnabled ? "On" : "Off";
      const message = withPeriod(messageOf(error, "the host refused the App-wide ACP change")) + " " + previousLabel + " remains active.";
      setAcp(function (prev) { return Object.assign({}, prev, { saving: null, error: message }); });
    });
  }

  function saveLayout(next) {
    if (next !== "classic" && next !== "ledger") return;
    if (layout.loading || layout.saving !== null || layout.loadFailed) return;
    if (layout.value === next) return;
    const bridge = settingsBridge();
    if (!bridge) {
      setLayout(function (prev) { return Object.assign({}, prev, { error: BRIDGE_MISSING }); });
      return;
    }
    const requestSerial = ++serial.current.layout;
    const previousLayout = layout.value;
    setLayout(function (prev) { return Object.assign({}, prev, { saving: next, error: "", notice: "" }); });
    Promise.resolve().then(function () {
      return bridge.writeAcpCouncilLayout({ layout: next });
    }).then(function (result) {
      if (serial.current.layout !== requestSerial) return;
      const value = resultOf(result, "the host did not confirm the ACP layout");
      if (value.layout !== next) throw new Error("the host did not confirm the ACP layout");
      setLayout(function (prev) {
        return Object.assign({}, prev, {
          loading: false, saving: null, value: value.layout,
          persisted: value.persisted !== false, error: "", loadFailed: false,
          notice: "Saved for Composer and Workbench."
        });
      });
      try {
        if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.CustomEvent === "function") {
          globalThis.dispatchEvent(new globalThis.CustomEvent("codex-acp-layout-change", { detail: { layout: value.layout } }));
        }
      } catch (_) {}
    }).catch(function (error) {
      if (serial.current.layout !== requestSerial) return;
      const message = withPeriod(messageOf(error, "the host refused the ACP layout change")) + " " + LAYOUT_LABELS[previousLayout] + " remains active.";
      setLayout(function (prev) { return Object.assign({}, prev, { saving: null, error: message }); });
    });
  }

  const doctrineInvalid = doctrine.status === "invalid";
  const doctrineBusy = doctrine.loading || doctrine.saving !== null || doctrine.loadFailed;
  const doctrinePending = doctrine.loading || doctrine.saving !== null;
  const doctrineSummary = doctrine.loading ? "Loading the host setting…"
    : doctrine.saving !== null ? "Saving " + MODE_LABELS[doctrine.saving] + "… " + (doctrine.mode ? MODE_LABELS[doctrine.mode] : "The current mode") + " stays active until the host confirms."
      : doctrine.loadFailed ? "Role doctrine is unavailable until the host setting is read."
        : doctrine.unknown === true ? "Role doctrine is unknown; the last change was not confirmed."
        : "Role doctrine is " + MODE_LABELS[doctrine.mode || "off"] + (doctrine.status === "invalid" ? "; the host could not validate its saved setting." : ".");
  const doctrineOptions = ["off", "observe", "enforce"].map(function (option) {
    // An invalid or unknown host state has no active option, so the owner can
    // write the mode they want.
    const active = doctrine.mode === option && !doctrineInvalid && doctrine.unknown !== true;
    const disabled = doctrineBusy || active;
    return h("button", {
      key: option, type: "button", "data-acp-doctrine-option": option,
      "aria-pressed": active, disabled: disabled,
      "aria-expanded": option === "enforce" ? doctrine.confirm === true : undefined,
      "aria-controls": option === "enforce" && doctrine.confirm ? "codex-linux-appwide-acp-enforce-confirm" : undefined,
      style: optionStyle(active, disabled),
      onClick: function () {
        if (option === "enforce") requestEnforce();
        else saveDoctrine(option, false);
      }
    }, MODE_LABELS[option]);
  });
  const doctrineControl = h("div", {
    style: styles.control, "data-codex-appwide-acp-control": "doctrine",
    "data-acp-doctrine-loading": doctrine.loading ? "true" : "false",
    "data-acp-doctrine-saving": doctrine.saving !== null ? "true" : "false",
    "data-acp-doctrine-mode": doctrine.mode || "",
    "aria-busy": doctrine.saving !== null ? "true" : "false"
  },
    h("div", { role: "group", "aria-label": "Role doctrine mode", style: styles.group }, doctrineOptions),
    h("p", { role: "status", "aria-live": "polite",
      style: doctrinePending || doctrineInvalid || doctrine.unknown === true ? styles.summary : styles.srOnly,
      "data-acp-doctrine-summary": "" }, doctrineSummary),
    doctrine.confirm ? h("div", {
      id: "codex-linux-appwide-acp-enforce-confirm", role: "group", "aria-label": "Confirm Role doctrine enforcement",
      style: styles.confirm, "data-acp-doctrine-confirm": ""
    },
      h("p", { style: styles.confirmText }, "Enforce can hold a send before a message is sent or a session starts. Confirm to turn it on for the whole application."),
      h("div", { style: styles.confirmActions },
        h("button", {
          ref: confirmRef, type: "button", style: styles.primary,
          "data-acp-doctrine-confirm-enforce": "",
          onClick: function () { saveDoctrine("enforce", true); }
        }, "Confirm enforce"),
        h("button", {
          type: "button", style: styles.secondary, "data-acp-doctrine-cancel": "",
          onClick: cancelEnforce
        }, "Cancel")
      )
    ) : null,
    doctrine.error ? h("p", { role: "alert", style: styles.error, "data-acp-doctrine-error": "" }, doctrine.error) : null,
    doctrine.loadFailed ? h("button", { type: "button", style: styles.retry, "data-acp-doctrine-retry": "", onClick: retryAll }, "Retry") : null
  );

  const acpBusy = acp.loading || acp.saving !== null || acp.loadFailed;
  const acpPending = acp.loading || acp.saving !== null;
  const acpSummary = acp.loading ? "Loading the host setting…"
    : acp.saving !== null ? (acp.saving ? "Saving On… Off stays active until the host confirms." : "Saving Off… On stays active until the host confirms.")
      : acp.loadFailed ? "Enable ACP is unavailable until the host setting is read."
        : "Enable ACP is " + (acp.enabled ? "On." : "Off.");
  const acpControl = h("div", {
    style: styles.control, "data-codex-appwide-acp-control": "acp",
    "data-acp-appwide-loading": acp.loading ? "true" : "false",
    "data-acp-appwide-saving": acp.saving !== null ? "true" : "false",
    "aria-busy": acp.saving !== null ? "true" : "false"
  },
    h("div", { style: styles.toggleWrap },
      h(Toggle, {
        ariaLabel: "Enable ACP", checked: acp.enabled, disabled: acpBusy,
        onChange: function (enabled) { if (!acpBusy) saveAcp(enabled === true); }
      })
    ),
    h("p", { role: "status", "aria-live": "polite", style: acpPending ? styles.summary : styles.srOnly, "data-acp-appwide-status": "" }, acpSummary),
    acp.error ? h("p", { role: "alert", style: styles.error, "data-acp-appwide-error": "" }, acp.error) : null,
    acp.loadFailed ? h("button", { type: "button", style: styles.retry, "data-acp-appwide-retry": "", onClick: retryAll }, "Retry") : null
  );

  const layoutBusy = layout.loading || layout.saving !== null || layout.loadFailed;
  const layoutPending = layout.loading || layout.saving !== null;
  const layoutSummary = layout.loading ? "Loading the host setting…"
    : layout.saving !== null ? "Saving " + LAYOUT_LABELS[layout.saving] + "… " + LAYOUT_LABELS[layout.value] + " remains active until the host confirms."
      : layout.loadFailed ? "ACP layout is unavailable until the host setting is read."
        : layout.notice ? layout.notice + " ACP layout is " + LAYOUT_LABELS[layout.value] + "."
          : "ACP layout is " + LAYOUT_LABELS[layout.value] + ".";
  const layoutOptions = ["classic", "ledger"].map(function (option) {
    const active = layout.value === option;
    const disabled = layoutBusy || active;
    return h("button", {
      key: option, type: "button", "data-acp-layout-option": option,
      "aria-pressed": active, disabled: disabled,
      style: optionStyle(active, disabled),
      onClick: function () { saveLayout(option); }
    }, LAYOUT_LABELS[option]);
  });
  const layoutControl = h("div", {
    style: styles.control, "data-codex-appwide-acp-control": "layout",
    "data-acp-layout-loading": layout.loading ? "true" : "false",
    "data-acp-layout-saving": layout.saving !== null ? "true" : "false",
    "aria-busy": layout.saving !== null ? "true" : "false"
  },
    h("div", { role: "group", "aria-label": "ACP layout", style: styles.group }, layoutOptions),
    h("p", { role: "status", "aria-live": "polite", style: layoutPending ? styles.summary : styles.srOnly, "data-acp-layout-status": "" }, layoutSummary),
    layout.error ? h("p", { role: "alert", style: styles.error, "data-acp-layout-error": "" }, layout.error) : null,
    layout.loadFailed ? h("button", { type: "button", style: styles.retry, "data-acp-layout-retry": "", onClick: retryAll }, "Retry") : null
  );

  return h(Section, null,
    h(Section.Header, { title: "App-wide ACP" }),
    h(Section.Content, null, h(Stack, null,
      h(Row, {
        key: "role-doctrine",
        entry: { id: "codex-linux-acp-role-doctrine", title: { localizedText: "Role doctrine" } },
        description: "Off skips role checks. Observe records decisions. Enforce blocks sends that break the rules.",
        control: doctrineControl
      }),
      h(Row, {
        key: "app-wide-acp",
        entry: { id: "codex-linux-acp-appwide", title: { localizedText: "Enable ACP" } },
        description: "Available by default in all chats. Turning it off also disables Autopilot.",
        control: acpControl
      }),
      h(Row, {
        key: "acp-layout",
        entry: { id: "codex-linux-acp-layout", title: { localizedText: "ACP layout" } },
        description: "Applies to Composer and Workbench.",
        control: layoutControl
      })
    ))
  );
}

function nativeToggleRef(source, contract) {
  const ref = "[\\w$]+(?:\\.[\\w$]+)*";
  const pattern = new RegExp(
    "\\(0," + escapeRegExp(contract.jsx) + "\\.jsx\\)\\(" + escapeRegExp(contract.row) + ",\\{entry:" + ref + "\\.composerTips,control:\\(0," + escapeRegExp(contract.jsx) + "\\.jsx\\)\\((" + ref + "),\\{checked:",
    "g");
  const matches = [...source.slice(contract.moduleStartAt, contract.componentInsertAt).matchAll(pattern)];
  if (matches.length !== 1) throw new Error("acp-task-ui: native General settings switch contract missing or ambiguous");
  return matches[0][1];
}

function settingsModuleFor(source) {
  const contract = settingsContract(source);
  if (!contract) return null;
  const module = rspackModules(source).find(function (entry) { return entry.start === contract.moduleStartAt; });
  if (!module || module.params.length !== 3 || !module.params[2]) return null;
  return { contract: contract, module: module, requireName: module.params[2] };
}

function patchAppwideAcpSettings(source) {
  const context = settingsContract(source);
  if (!context) throw new Error("acp-task-ui: native General settings contract missing");
  const toggle = nativeToggleRef(source, context);
  const render = "(0," + context.jsx + ".jsx)(" + COMPONENT + ",{}),";
  const component = ";function " + COMPONENT + "(){return (" + renderAppwideAcpSettings.toString() + ")(" +
    context.react + "," + context.section + "," + context.stack + "," + context.row + "," + toggle + ")}";
  const declaration = "function " + COMPONENT + "(";
  if (source.includes(declaration)) {
    const complete = source.split(declaration).length === 2 && source.split(render).length === 2 &&
      source.slice(context.renderInsertAt, context.pageEndAt).includes(render) &&
      source.slice(context.moduleStartAt, context.componentInsertAt).includes(component.slice(1));
    if (!complete) throw new Error("acp-task-ui: incomplete App-wide ACP General settings patch");
    return source;
  }
  const composerRender = "(0," + context.jsx + ".jsx)(" + COMPOSER_COMPONENT + ",{}),";
  let renderInsertAt = context.renderInsertAt;
  const composerIndex = source.indexOf(composerRender, context.renderInsertAt);
  if (composerIndex >= 0 && composerIndex < context.pageEndAt) renderInsertAt = composerIndex + composerRender.length;
  let patched = source.slice(0, context.componentInsertAt) + component + source.slice(context.componentInsertAt);
  patched = patched.slice(0, renderInsertAt) + render + patched.slice(renderInsertAt);
  if (patchBreaksJavaScriptSyntax(source, patched)) throw new Error("acp-task-ui: App-wide ACP General settings patch breaks the settings chunk");
  return patched;
}

function appwideAcpBridgeSource({ requireName, requestModuleId, requestChunkId, requestExportName }) {
  if (typeof requireName !== "string" || !/^[A-Za-z_$][\w$]*$/.test(requireName))
    throw new Error("acp-task-ui: settings require binding is required");
  if (typeof requestExportName !== "string" || requestExportName.length === 0)
    throw new Error("acp-task-ui: request export name is required");
  const loader = "(typeof " + requireName + ".e===\"function\"&&" + JSON.stringify(requestChunkId) + "!=null"
    + "?Promise.resolve(" + requireName + ".e(" + JSON.stringify(requestChunkId) + ")).then(function(){return " + requireName + "(" + JSON.stringify(requestModuleId) + ");})"
    + ":Promise.resolve(" + requireName + "(" + JSON.stringify(requestModuleId) + ")))";
  return "\n;(function " + BRIDGE_MARKER + "(){\n" +
    "\"use strict\";\n" +
    "if(globalThis." + BRIDGE_GLOBAL + "!=null&&typeof globalThis." + BRIDGE_GLOBAL + "===\"object\")return;\n" +
    "var ROUTES=" + JSON.stringify(APP_WIDE_ROUTES) + ";\n" +
    "var requestPending=null;\n" +
    "function hostRequest(){\n" +
    "if(requestPending===null)requestPending=" + loader + ".then(function(module){\n" +
    "var post=module&&module[" + JSON.stringify(requestExportName) + "];\n" +
    "if(typeof post!==\"function\")throw new Error(\"the host request module is unavailable\");\n" +
    "return post;});\n" +
    "return requestPending;\n" +
    "}\n" +
    "function describe(error){return error&&typeof error.message===\"string\"&&error.message.length>0?error.message:String(error);}\n" +
    "function bridgeError(reason){return {error:reason};}\n" +
    "function call(action,params){\n" +
    "return hostRequest().then(function(post){return post(ROUTES[action],{params:params});}).then(function(result){\n" +
    "if(!result||typeof result!==\"object\"||result.ok!==true)return bridgeError(result&&typeof result.error===\"string\"?result.error:\"the host did not confirm the request\");\n" +
    "return result;\n" +
    "},function(error){requestPending=null;return bridgeError(describe(error).replace(/\\s+/g,\" \").slice(0,1000));});\n" +
    "}\n" +
    "var startupEnabled=false,appWideEnabled=false,startupPending=false,startupError=\"\";\n" +
    "function readAppWide(){\n" +
    "return call(\"acpStartupStatus\",{}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var json=result.json;\n" +
    "if(!json||typeof json.enabled!==\"boolean\"||typeof json.defaultEnabled!==\"boolean\"||!Number.isSafeInteger(json.revision)||json.revision<0)\n" +
    "return bridgeError(\"the host did not confirm the app-wide ACP state\");\n" +
    "startupEnabled=json.enabled;appWideEnabled=json.defaultEnabled;startupError=\"\";\n" +
    "return {enabled:json.enabled,defaultEnabled:json.defaultEnabled,revision:json.revision};\n" +
    "});\n" +
    "}\n" +
    "var bridge={\n" +
    "get acpEnabled(){return startupEnabled&&!startupPending;},\n" +
    "get acpAppWideEnabled(){return appWideEnabled;},\n" +
    "get acpStartupPending(){return startupPending;},\n" +
    "get acpStartupError(){return startupError;},\n" +
    "readAcpAppWideState:readAppWide,\n" +
    "syncAcpEnabled:function(){\n" +
    "return call(\"acpStartupStatus\",{}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var json=result.json;\n" +
    "if(!json||typeof json.enabled!==\"boolean\"||!Number.isSafeInteger(json.revision)||json.revision<0)\n" +
    "return bridgeError(\"ACP switch status could not be confirmed\");\n" +
    "startupEnabled=json.enabled;\n" +
    "if(typeof json.defaultEnabled===\"boolean\")appWideEnabled=json.defaultEnabled;else appWideEnabled=json.enabled;\n" +
    "startupError=\"\";\n" +
    "return {enabled:startupEnabled};\n" +
    "});\n" +
    "},\n" +
    "setAcpEnabled:function(payload){\n" +
    "var enabled=payload&&payload.enabled;\n" +
    "if(typeof enabled!==\"boolean\")return Promise.resolve(bridgeError(\"ACP app-wide selection must be true or false\"));\n" +
    "if(payload&&(payload.conversationId!==undefined||payload.threadId!==undefined||payload.draftOnly!==undefined))\n" +
    "return Promise.resolve(bridgeError(\"the App-wide ACP switch is not chat scoped\"));\n" +
    "startupPending=true;\n" +
    "return call(\"setAcpStartupEnabled\",{enabled:enabled}).then(function(result){\n" +
    "startupPending=false;\n" +
    "if(result.error)return result;\n" +
    "var json=result.json;\n" +
    "if(!json||json.enabled!==enabled||(typeof json.defaultEnabled===\"boolean\"&&json.defaultEnabled!==enabled))\n" +
    "return bridgeError(\"the host did not confirm the App-wide ACP switch\");\n" +
    "startupEnabled=json.enabled;appWideEnabled=typeof json.defaultEnabled===\"boolean\"?json.defaultEnabled:enabled;startupError=\"\";\n" +
    "return {enabled:appWideEnabled};\n" +
    "});\n" +
    "},\n" +
    "readCouncilProductionMode:function(){\n" +
    "return call(\"readCouncilProductionMode\",{}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var json=result.json;\n" +
    "if(!json||![\"off\",\"observe\",\"enforce\"].includes(json.mode))return bridgeError(\"the host did not confirm the Council mode\");\n" +
    "var out={mode:json.mode,status:[\"off\",\"observe\",\"enforce\",\"invalid\"].includes(json.status)?json.status:\"off\"};\n" +
    "if(typeof json.version===\"number\")out.version=json.version;\n" +
    "out.protocolPinned=json.protocolPinned===true;\n" +
    "return out;\n" +
    "});\n" +
    "},\n" +
    "setCouncilProductionMode:function(payload){\n" +
    "var mode=payload&&payload.mode;\n" +
    "if(![\"off\",\"observe\",\"enforce\"].includes(mode))return Promise.resolve(bridgeError(\"the Council mode must be off, observe or enforce\"));\n" +
    "var confirmEnforce=payload&&payload.confirmEnforce===true;\n" +
    "if(mode===\"enforce\"&&confirmEnforce!==true)return Promise.resolve(bridgeError(\"enforcement needs an explicit confirmation\"));\n" +
    "return call(\"setCouncilProductionMode\",{mode:mode,confirmEnforce:confirmEnforce}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var json=result.json;\n" +
    "if(![\"off\",\"observe\",\"enforce\"].includes(json&&json.mode))return bridgeError(\"the host did not confirm the new Council mode\");\n" +
    "return {mode:json.mode,status:[\"off\",\"observe\",\"enforce\",\"invalid\"].includes(json.status)?json.status:\"off\",changed:json.changed===true,previous:[\"off\",\"observe\",\"enforce\"].includes(json.previous)?json.previous:null,version:typeof json.version===\"number\"?json.version:null,protocolPinned:json.protocolPinned===true};\n" +
    "});\n" +
    "},\n" +
    "readAcpCouncilLayout:function(){\n" +
    "return call(\"readAcpCouncilLayout\",{}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var layout=result.json&&result.json.layout;\n" +
    "var out={layout:layout};\n" +
    "if(result.json&&[\"default\",\"file\",\"memory\"].includes(result.json.source))out.source=result.json.source;\n" +
    "return layout===\"classic\"||layout===\"ledger\"?out:bridgeError(\"the host did not confirm the ACP council layout\");\n" +
    "});\n" +
    "},\n" +
    "writeAcpCouncilLayout:function(payload){\n" +
    "var layout=payload&&payload.layout;\n" +
    "if(layout!==\"classic\"&&layout!==\"ledger\")return Promise.resolve(bridgeError(\"ACP council layout must be classic or ledger\"));\n" +
    "return call(\"writeAcpCouncilLayout\",{layout:layout}).then(function(result){\n" +
    "if(result.error)return result;\n" +
    "var confirmed=result.json&&result.json.layout;\n" +
    "var out={layout:confirmed,persisted:result.json.persisted!==false};\n" +
    "if(result.json&&[\"default\",\"file\",\"memory\"].includes(result.json.source))out.source=result.json.source;\n" +
    "return confirmed===\"classic\"||confirmed===\"ledger\"?out:bridgeError(\"the host did not confirm the ACP council layout\");\n" +
    "});\n" +
    "}\n" +
    "};\n" +
    "try{Object.defineProperty(globalThis," + JSON.stringify(BRIDGE_GLOBAL) + ",{value:bridge,writable:false,configurable:false,enumerable:false});}catch(_){}\n" +
    "})();\n";
}

function injectAppwideAcpSettingsBridge(source, request) {
  const info = settingsModuleFor(source);
  if (!info) throw new Error("acp-task-ui: native General settings module missing");
  const bridge = appwideAcpBridgeSource(Object.assign({
    requireName: info.requireName,
    requestModuleId: request && request.moduleId,
    requestChunkId: request && request.chunkId,
    requestExportName: request && request.exportName,
  }));
  if (source.includes(BRIDGE_MARKER)) {
    if (source.split(BRIDGE_MARKER).length !== 2 || !source.includes(bridge)) throw new Error("acp-task-ui: incomplete App-wide ACP General settings bridge");
    return source;
  }
  const patched = source.slice(0, info.contract.componentInsertAt) + bridge + source.slice(info.contract.componentInsertAt);
  if (patchBreaksJavaScriptSyntax(source, patched)) throw new Error("acp-task-ui: App-wide ACP General settings bridge breaks the settings chunk");
  return patched;
}

const generalSettingsDescriptor = {
  id: "acp-task-appwide-general-settings",
  phase: "extracted-app:post-webview",
  // The community-features General settings list owns order 20990 in the same
  // phase and rewrites the same settings chunk, so the engine would otherwise
  // leave the sequence to a file-name comparison. This descriptor runs after
  // that list, on the asset it has already written.
  order: 20_991,
  ciPolicy: "optional",
  skipDescription: "ACP App-wide ACP General settings section",
  apply(extractedDir) {
    const candidates = findWebviewAssetsContaining(extractedDir, GENERAL_SETTINGS_NEEDLES);
    if (candidates.length !== 1) throw new Error("acp-task-ui: General settings asset missing or ambiguous");
    const assetsDir = path.join(extractedDir, "webview", "assets");
    const pending = createWebviewAssetEdits(assetsDir);
    const request = stageCodexRequestWebviewAsset(assetsDir, pending);
    const assetName = candidates[0];
    const source = pending.read(assetName);
    const patchedSettings = patchAppwideAcpSettings(source);
    const patched = injectAppwideAcpSettingsBridge(patchedSettings, request);
    if (patched !== source) pending.stage(assetName, source, patched);
    const changed = pending.commit();
    return { changed: changed, assetName: assetName };
  },
};

module.exports = {
  COMPONENT,
  COMPOSER_COMPONENT,
  BRIDGE_GLOBAL,
  BRIDGE_MARKER,
  SETTINGS_LAYOUT_EVENT,
  APP_WIDE_ROUTES,
  renderAppwideAcpSettings,
  patchAppwideAcpSettings,
  appwideAcpBridgeSource,
  injectAppwideAcpSettingsBridge,
  generalSettingsDescriptor,
};
