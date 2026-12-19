"use strict";

const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { patchRemoteConnectionsLoader } = require("../../scripts/patches/lib/remote-connections-loader.js");

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const LINUX_GATE = "navigator.userAgent.includes(`Linux`)";
const REMOTE_MOBILE_VISIBILITY_MARKER = "codexLinuxRemoteControlVisibilityEnabled";
const REMOTE_CONTROL_UI_VISIBILITY_MARKER = "codexLinuxRemoteControlUiVisibilityEnabled";

function warn(message, patchName) {
  console.warn(`WARN: ${message} — skipping ${patchName}`);
}

// The remote connections atoms read the Statsig gate through the jotai getter:
// `get(gates.JW,"4114442250")`.
const REMOTE_CONNECTIONS_GATE_PATTERN =
  /([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?),"4114442250"\)(?!\|\|navigator\.userAgent\.includes\(`Linux`\))/g;
const PATCHED_REMOTE_CONNECTIONS_GATE = `"4114442250")||${LINUX_GATE})`;

function boundRemoteConnectionsGate(source) {
  const bindings = [...source.matchAll(/(?<gate>[\w$]+)="4114442250"/gu)];
  if (bindings.length !== 1) return null;
  const [binding] = bindings;
  const module = rspackModules(source).find(owner => owner.start < binding.index && binding.index < owner.end);
  if (!module?.body.includes('"features.remote_connections"')) return null;
  const read = `[\\w$]+\\([\\w$]+\\.[\\w$]+,${escapeRegExp(binding.groups.gate)}\\)`;
  const expression = new RegExp(`(?<=\\?\\.config,)(?<read>${read})\\)|(?<=\\?\\.config,)\\((?<patched>${read})\\|\\|${escapeRegExp(LINUX_GATE)}\\)\\)`, "gu");
  const matches = [...module.body.matchAll(expression)];
  if (matches.length === 0 || matches.some(match => Boolean(match.groups.patched) !== Boolean(matches[0].groups.patched))) return null;
  return { module, expression, patched: Boolean(matches[0].groups.patched) };
}

function applyRemoteConnectionsVisibilityPatch(source) {
  const loaderPatch = patchRemoteConnectionsLoader(source);
  if (loaderPatch === null) {
    recordStrategy("remote-connections-visibility", "none");
    warn("Could not find remote connections Statsig gate", "remote control UI remote connections visibility patch");
    return source;
  }
  if (loaderPatch != null) {
    recordStrategy("remote-connections-visibility", loaderPatch === source ? "already-applied" : "upstream");
    return loaderPatch;
  }
  const bound = boundRemoteConnectionsGate(source);
  if (bound) {
    recordStrategy("remote-connections-visibility", bound.patched ? "already-applied" : "upstream");
    if (bound.patched) return source;
    const { module, expression } = bound;
    const next = module.body.replace(expression, (_match, read) => `(${read}||${LINUX_GATE}))`);
    return source.slice(0, module.start) + next + source.slice(module.end);
  }
  let patched = source.replace(
    REMOTE_CONNECTIONS_GATE_PATTERN,
    (_match, getter, gate) => `(${getter}(${gate},"4114442250")||${LINUX_GATE})`,
  );
  patched = patched.replace(
    /([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),`4114442250`\)(?!\|\|navigator\.userAgent\.includes\(`Linux`\))/g,
    `($1($2,\`4114442250\`)||${LINUX_GATE})`,
  );
  patched = patched.replace(
    /([A-Za-z_$][\w$]*)\(`4114442250`\)(?!\|\|navigator\.userAgent\.includes\(`Linux`\))/g,
    `($1(\`4114442250\`)||${LINUX_GATE})`,
  );
  if (patched !== source) {
    recordStrategy("remote-connections-visibility", "upstream");
    return patched;
  }
  if (
    source.includes(PATCHED_REMOTE_CONNECTIONS_GATE) ||
    /\(?[A-Za-z_$][\w$]*\((?:[A-Za-z_$][\w$]*,)?`4114442250`\)\|\|navigator\.userAgent\.includes\(`Linux`\)/u.test(source)
  ) {
    recordStrategy("remote-connections-visibility", "already-applied");
    return patched;
  }
  recordStrategy("remote-connections-visibility", "none");
  warn("Could not find remote connections Statsig gate", "remote control UI remote connections visibility patch");
  return source;
}

function applyRemoteControlConnectionsVisibilityPatch(source) {
  const contract = remoteControlConnectionsVisibilityContract(source);
  if (contract?.state === "patched" || contract?.state === "mobile-patched") {
    recordStrategy("remote-control-connections-visibility", "already-applied");
    return source;
  }
  if (contract?.state === "mobile") {
    const patchedBody = contract.body.replace(
      REMOTE_MOBILE_VISIBILITY_MARKER,
      `${REMOTE_MOBILE_VISIBILITY_MARKER}*//*${REMOTE_CONTROL_UI_VISIBILITY_MARKER}`,
    );
    recordStrategy("remote-control-connections-visibility", "upstream");
    return source.slice(0, contract.bodyIndex) + patchedBody +
      source.slice(contract.bodyIndex + contract.body.length);
  }
  if (contract?.state === "current") {
    const replacement = `return (${contract.flag}||${LINUX_GATE})&&` +
      `(${contract.connections}?.available??!0)&&${contract.connections}?.accessRequired!==!0`;
    recordStrategy("remote-control-connections-visibility", "upstream");
    return source.slice(0, contract.bodyIndex) + replacement +
      source.slice(contract.bodyIndex + contract.body.length);
  }
  recordStrategy("remote-control-connections-visibility", "none");
  warn(
    "Could not find remote control connections visibility gate",
    "remote control UI remote control connections visibility patch",
  );
  return source;
}

function remoteControlConnectionsVisibilityContract(source) {
  const ownerPattern = /function\s+[A-Za-z_$][\w$]*\(\{remoteControlConnectionsState:([A-Za-z_$][\w$]*),slingshotEnabled:([A-Za-z_$][\w$]*)\}\)\{([^{}]*)\}/gu;
  const owners = [...source.matchAll(ownerPattern)];
  if (owners.length !== 1) return null;

  const [owner] = owners;
  const connections = owner[1];
  const flag = owner[2];
  const body = owner[3];
  const current = `return ${flag}&&(${connections}?.available??!0)&&${connections}?.accessRequired!==!0`;
  const patched = `return (${flag}||${LINUX_GATE})&&(${connections}?.available??!0)&&${connections}?.accessRequired!==!0`;
  const linuxVar = body.match(/^let ([A-Za-z_$][\w$]*)=typeof navigator!=`undefined`&&navigator\.userAgent\.includes\(`Linux`\);/u)?.[1];
  const mobile = linuxVar == null ? null :
    `let ${linuxVar}=typeof navigator!=\`undefined\`&&navigator.userAgent.includes(\`Linux\`);` +
    `/*${REMOTE_MOBILE_VISIBILITY_MARKER}*/return(${linuxVar}||${flag})&&` +
    `(${linuxVar}||(${connections}?.available??!0))&&${connections}?.accessRequired!==!0`;
  const mobilePatched = mobile?.replace(
    `/*${REMOTE_MOBILE_VISIBILITY_MARKER}*/`,
    `/*${REMOTE_MOBILE_VISIBILITY_MARKER}*//*${REMOTE_CONTROL_UI_VISIBILITY_MARKER}*/`,
  );
  const state = body === current ? "current" :
    body === patched ? "patched" :
    body === mobile ? "mobile" :
    body === mobilePatched ? "mobile-patched" : null;
  if (state == null) return null;
  return {
    body,
    bodyIndex: owner.index + owner[0].indexOf(body),
    connections,
    flag,
    state,
  };
}

// The experimental features settings list hides beta features through one
// filter: `"beta"===e.stage&&...&&"remote_control"!==e.name&&!e.name.startsWith("realtime_")`.
const DESTRUCTURED_EXPERIMENTAL_FEATURES_FILTER =
  /(function [A-Za-z_$][\w$]*\(\{name:([A-Za-z_$][\w$]*),stage:([A-Za-z_$][\w$]*)\}\)\{return"beta"===\3&&[^;{}]*?"plugin"!==\2)&&"remote_control"!==\2(&&!\2\.startsWith\("realtime_"\))/g;
const PATCHED_DESTRUCTURED_EXPERIMENTAL_FEATURES_FILTER =
  /function [A-Za-z_$][\w$]*\(\{name:([A-Za-z_$][\w$]*),stage:([A-Za-z_$][\w$]*)\}\)\{return"beta"===\2&&[^;{}]*?"plugin"!==\1&&!\1\.startsWith\("realtime_"\)/g;
const OBJECT_EXPERIMENTAL_FEATURES_FILTER =
  /("beta"===([A-Za-z_$][\w$]*)\.stage&&[^;{}]*?"plugin"!==\2\.name)&&"remote_control"!==\2\.name(&&!\2\.name\.startsWith\("realtime_"\))/g;
const PATCHED_OBJECT_EXPERIMENTAL_FEATURES_FILTER =
  /"beta"===([A-Za-z_$][\w$]*)\.stage&&[^;{}]*?"plugin"!==\1\.name&&!\1\.name\.startsWith\("realtime_"\)/g;

function applyExperimentalFeaturesPatch(source) {
  const contracts = [
    [DESTRUCTURED_EXPERIMENTAL_FEATURES_FILTER, PATCHED_DESTRUCTURED_EXPERIMENTAL_FEATURES_FILTER, "$1$4"],
    [OBJECT_EXPERIMENTAL_FEATURES_FILTER, PATCHED_OBJECT_EXPERIMENTAL_FEATURES_FILTER, "$1$3"],
  ];
  const filters = contracts.flatMap(([current, , replacement]) =>
    [...source.matchAll(current)].map((match) => ({ current, match, replacement })),
  );
  if (filters.length === 1) {
    recordStrategy("experimental-features", "upstream");
    return source.replace(filters[0].current, filters[0].replacement);
  }
  const patched = contracts.flatMap(([, complete]) => [...source.matchAll(complete)]);
  if (filters.length === 0 && patched.length === 1 &&
      !source.includes('"remote_control"!==')) {
    recordStrategy("experimental-features", "already-applied");
    return source;
  }
  recordStrategy("experimental-features", "none");
  warn(
    "Could not find remote_control experimental feature filter",
    "remote control UI experimental features patch",
  );
  return source;
}

// rspack duplicates shared modules into every async chunk that uses them, so
// these descriptors patch each chunk that carries the contract.
module.exports = {
  descriptors: [
    {
      id: "remote-connections-visibility",
      phase: "webview-asset",
      order: 20500,
      ciPolicy: "optional",
      assetNeedles: ['"4114442250"', '"features.remote_connections"'],
      assetMatch: source => patchRemoteConnectionsLoader(source) != null || boundRemoteConnectionsGate(source) != null ||
        [...source.matchAll(REMOTE_CONNECTIONS_GATE_PATTERN)].length > 0 || source.includes(PATCHED_REMOTE_CONNECTIONS_GATE),
      allowMultipleAssets: true,
      missingDescription: "remote connection visibility bundle",
      skipDescription: "remote control UI remote connections visibility patch",
      apply: applyRemoteConnectionsVisibilityPatch,
    },
    {
      id: "remote-control-connections-visibility",
      phase: "webview-asset",
      order: 20510,
      ciPolicy: "optional",
      assetNeedles: ["remoteControlConnectionsState:", "slingshotEnabled:", "accessRequired!==!0"],
      missingDescription: "remote control connections visibility bundle",
      skipDescription: "remote control UI remote control connections visibility patch",
      apply: applyRemoteControlConnectionsVisibilityPatch,
    },
    {
      id: "experimental-features",
      phase: "webview-asset",
      order: 20520,
      ciPolicy: "optional",
      assetNeedles: ['"multi_agent"!==', 'startsWith("realtime_")'],
      missingDescription: "experimental features query bundle",
      skipDescription: "remote control UI experimental features patch",
      apply: applyExperimentalFeaturesPatch,
    },
  ],
};
