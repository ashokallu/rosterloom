"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { patchAppshotSettingsAssets } = require("./settings-patch.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const APPSHOT_HELPER_MARKER = "codexLinuxAppshotStartCapture";
const APPSHOT_AVAILABILITY_MARKER = "codexLinuxAppshotsPlatformAvailable";
const APPSHOT_ROLLOUT_MARKER = "codexLinuxAppshotsRolloutAvailable";
const APPSHOT_CURRENT_WINDOW_MARKER = "codexLinuxAppshotCurrentWindowMenu";
const APPSHOT_CODEX_COMPOSER_MARKER = "codexLinuxAppshotCodexComposerTarget";
const APPSHOT_SELF_TARGET = "codex-linux-appshot-self";
const IDENT = "[A-Za-z_$][\\w$]*";
// The AppShots account atom and exported host check share this platform
// predicate. Keep their feature flags and requirements checks unchanged.
const APPSHOT_ACCOUNT = new RegExp(
  `let (?<platform>${IDENT})=[^;]{1,100};if\\(!(?<gate>${IDENT})\\(\\k<platform>\\)\\|\\|[^;]{1,300}\\)return!1;` +
    `let\\{data:(?<data>${IDENT})\\}=[^;]{1,200};return null!=\\k<data>&&\\k<data>\\.requirements\\?\\.allowAppshots!==!1\\}\\),`,
  "g",
);
const CURRENT_APPSHOT_AVAILABILITY = new RegExp(
  `(requirements\\?\\.allowAppshots!==!1\\}function (${IDENT})\\((${IDENT})\\)\\{return)` +
    `"macOS"===\\3\\|\\|"windows"===\\3\\}`,
  "g",
);
const PATCHED_APPSHOT_AVAILABILITY = new RegExp(
  `(requirements\\?\\.allowAppshots!==!1\\}function (${IDENT})\\((${IDENT})\\)\\{return)` +
    `"linux"===\\3\\/\\*${APPSHOT_AVAILABILITY_MARKER}\\*\\/\\|\\|` +
    `"macOS"===\\3\\|\\|"windows"===\\3\\}`,
  "g",
);
const APPSHOT_HOST_GATE = new RegExp(
  `(?<prefix>function (?<gate>${IDENT})\\((?<platform>${IDENT})\\)\\{return)` +
    `(?<patched>"linux"===\\k<platform>\\/\\*${APPSHOT_AVAILABILITY_MARKER}\\*\\/\\|\\|)?` +
    `(?<predicate>[^{};]{0,200}?"macOS"[^{};]{0,120}?"windows"[^{};]{0,120}?)\\}`,
  "g",
);
const APPSHOT_HOST_USE = new RegExp(
  `async function\\(\\{scope:${IDENT},hostId:${IDENT},queryClient:(?<client>${IDENT})\\}\\)` +
    `\\{let (?<hostPlatform>${IDENT})=[^;]{1,100};if\\(!(?<gate>${IDENT})\\(\\k<hostPlatform>\\)\\|\\|[^;]+\\)return!1;` +
    `let (?<data>${IDENT})=await \\k<client>\\.ensureQueryData\\([^;]+\\);return \\k<data>\\.requirements\\?\\.allowAppshots!==!1\\}`,
  "g",
);

function warn(message, patchName) {
  console.warn(`WARN: ${message} - skipping ${patchName}`);
}

function currentAppshotAvailabilityState(source) {
  const modules = rspackModules(source).filter(module =>
    module.body.includes("allowAppshots") && module.body.includes('"1304276663"') && module.body.includes('"2124127696"'));
  if (modules.length !== 1) return null;
  const [module] = modules;
  const platforms = [...module.body.matchAll(new RegExp(
    `(function (${IDENT})\\((${IDENT})\\)\\{return)` +
    `(?:"linux"===\\3/\\*${APPSHOT_AVAILABILITY_MARKER}\\*/\\|\\|)?` +
    '"macOS"===\\3\\|\\|"windows"===\\3\\}', "g"))];
  if (platforms.length !== 1) return null;
  const [platform] = platforms;
  const name = escapeRegExp(platform[2]);
  const rollout = `(?:\\1!=="linux"/\\*${APPSHOT_ROLLOUT_MARKER}\\*/&&)?`;
  const atom = new RegExp(
    `${IDENT}\\.${IDENT}\\(${IDENT}\\.${IDENT},\\(${IDENT},\\{get:${IDENT}\\}\\)=>\\{let (${IDENT})=${IDENT}\\(${IDENT}\\.${IDENT}\\);` +
    `if\\(!${name}\\(\\1\\)\\|\\|(${rollout}!${IDENT}\\(${IDENT}\\.${IDENT},"1304276663"\\))\\|\\|` +
    `"windows"===\\1&&!${IDENT}\\(${IDENT}\\.${IDENT},"2124127696"\\)\\)return!1;` +
    `let\\{data:${IDENT}\\}=${IDENT}\\(${IDENT}\\.${IDENT},\\{hostId:${IDENT}\\}\\);return null!=${IDENT}&&${IDENT}\\.requirements\\?\\.allowAppshots!==!1\\}`, "g");
  const asyncOwner = new RegExp(
    `async function\\(\\{scope:${IDENT},hostId:${IDENT},queryClient:${IDENT}\\}\\)\\{let (${IDENT})=${IDENT}\\.get\\(${IDENT}\\.${IDENT}\\);` +
    `if\\(!${name}\\(\\1\\)\\|\\|(${rollout}!${IDENT}\\.${IDENT}\\(${IDENT},"1304276663"\\))\\|\\|` +
    `"windows"===\\1&&\\(!${IDENT}\\.${IDENT}\\(${IDENT},"2124127696"\\)\\|\\|!\\(await ${IDENT}\\.query\\.getOrFetch\\(${IDENT}\\.${IDENT}\\)\\)\\.supported\\)\\)return!1;` +
    `let ${IDENT}=await ${IDENT}\\.ensureQueryData\\(\\{[^{}]{0,100}\\{hostId:${IDENT}\\}[^{}]{0,150}\\}\\);return ${IDENT}\\.requirements\\?\\.allowAppshots!==!1\\}`, "g");
  const owners = [...module.body.matchAll(atom), ...module.body.matchAll(asyncOwner)];
  if (owners.length !== 2) return null;
  const patched = platform[0].includes(APPSHOT_AVAILABILITY_MARKER);
  if (owners.some(owner => owner[2].includes(APPSHOT_ROLLOUT_MARKER) !== patched)) return null;
  return { module, platform, owners, patched };
}

function appshotAvailabilityState(source) {
  const platforms = [...source.matchAll(CURRENT_APPSHOT_AVAILABILITY),
    ...source.matchAll(PATCHED_APPSHOT_AVAILABILITY)];
  if (platforms.length === 0) return currentAppshotAvailabilityState(source);
  if (platforms.length !== 1) return null;
  const platform = platforms[0];
  const eligible = platform[2].replace(/[$]/g, "\\$");
  const rollout = `(?:\\1!=="linux"\\/\\*${APPSHOT_ROLLOUT_MARKER}\\*\\/&&)?` +
    `!${IDENT}\\(${IDENT},"1304276663"\\)`;
  // Both owners are bound to the shared platform helper and the managed-host
  // requirement. Preflight the complete contract before changing either one.
  const asyncOwner = new RegExp(`async function ${IDENT}\\(\\{scope:${IDENT},hostId:${IDENT},queryClient:${IDENT}\\}\\)` +
    `\\{let (${IDENT})=${IDENT}\\.get\\(${IDENT}\\);return!${eligible}\\(\\1\\)\\|\\|(${rollout})\\|\\|` +
    `\\1==="windows"&&\\(!${IDENT}\\(${IDENT},"2124127696"\\)\\|\\|` +
    `!\\(await ${IDENT}\\.query\\.getOrFetch\\(${IDENT}\\)\\)\\.supported\\)\\?!1:` +
    `\\(await ${IDENT}\\.ensureQueryData\\(\\{queryKey:${IDENT}\\(\\{hostId:${IDENT}\\}\\),` +
    `queryFn:\\(\\)=>${IDENT}\\(${IDENT},${IDENT}\\)\\}\\)\\)` +
    `\\.requirements\\?\\.allowAppshots!==!1\\}`, "g");
  const atomOwner = new RegExp(`${IDENT}=${IDENT}\\(${IDENT},\\(${IDENT},\\{get:${IDENT}\\}\\)=>` +
    `\\{let (${IDENT})=${IDENT}\\(${IDENT}\\);if\\(!${eligible}\\(\\1\\)\\|\\|(${rollout})\\|\\|` +
    `\\1==="windows"&&!${IDENT}\\(${IDENT},"2124127696"\\)\\)return!1;` +
    `let\\{data:${IDENT}\\}=${IDENT}\\(${IDENT},\\{hostId:${IDENT}\\}\\);` +
    `return ${IDENT}!=null&&${IDENT}\\.requirements\\?\\.allowAppshots!==!1\\}`, "g");
  const asyncMatches = [...source.matchAll(asyncOwner)];
  const atomMatches = [...source.matchAll(atomOwner)];
  const legacy = asyncMatches.length === 1 && atomMatches.length === 1;
  const simple = asyncMatches.length === 0 && atomMatches.length === 0;
  if (!legacy && !simple) return null;
  const owners = legacy ? [asyncMatches[0], atomMatches[0]] : [];
  const rolloutCount = source.split(APPSHOT_ROLLOUT_MARKER).length - 1;
  const platformCount = source.split(APPSHOT_AVAILABILITY_MARKER).length - 1;
  const patchedOwners = owners.filter((owner) => owner[2].includes(APPSHOT_ROLLOUT_MARKER)).length;
  const platformPatched = platform[0].includes(APPSHOT_AVAILABILITY_MARKER);
  if (rolloutCount !== patchedOwners || ![0, 2].includes(patchedOwners) ||
      platformCount !== (platformPatched ? 1 : 0) ||
      (patchedOwners === 2 && platformCount !== 1)) return null;
  return {
    platform,
    owners,
    patched: owners.length === 0 ? platformPatched : patchedOwners === 2,
  };
}

function applyLinuxAppshotAvailabilityPatch(currentSource) {
  const state = appshotAvailabilityState(currentSource);
  if (!state) {
    const owner = appshotAvailabilityOwner(currentSource);
    if (owner != null) {
      if (owner.groups.patched != null) return currentSource;
      const start = owner.index + owner.groups.prefix.length;
      const patched = currentSource.slice(0, start) +
        `"linux"===${owner.groups.platform}/*${APPSHOT_AVAILABILITY_MARKER}*/||` +
        currentSource.slice(start);
      if (appshotAvailabilityOwner(patched)?.groups.patched) {
        recordStrategy("linux-appshots-availability", "upstream");
        return patched;
      }
    }
    recordStrategy("linux-appshots-availability", "none");
    warn("Could not find one complete AppShots availability contract", "Linux AppShots availability patch");
    return currentSource;
  }
  if (state.patched) {
    recordStrategy("linux-appshots-availability", "already-applied");
    return currentSource;
  }
  let next = state.module?.body ?? currentSource;
  if (!state.platform[0].includes(APPSHOT_AVAILABILITY_MARKER)) {
    const [, prefix, , platformVar] = state.platform;
    next = next.replace(state.platform[0],
      `${prefix}"linux"===${platformVar}/*${APPSHOT_AVAILABILITY_MARKER}*/||"macOS"===${platformVar}||"windows"===${platformVar}}`);
  }
  for (const owner of state.owners) {
    next = next.replace(owner[0], owner[0].replace(owner[2],
      `${owner[1]}!=="linux"/*${APPSHOT_ROLLOUT_MARKER}*/&&${owner[2]}`));
  }
  if (state.module) next = currentSource.slice(0, state.module.start) + next + currentSource.slice(state.module.end);
  if (!appshotAvailabilityState(next)?.patched) {
    recordStrategy("linux-appshots-availability", "none");
    return currentSource;
  }
  recordStrategy("linux-appshots-availability", "upstream");
  return next;
}

function matchesLinuxAppshotAvailabilityContract(source) {
  return appshotAvailabilityState(source) !== null || appshotAvailabilityOwner(source) !== null;
}

function appshotCurrentWindowMenuPatterns() {
  return {
    menu: new RegExp(
      `\\[((?:${IDENT}\\.)?${IDENT})\\(\\{disabled:(${IDENT}(?:\\|\\|${IDENT})?),` +
        `intl:(${IDENT}),key:(["\\x60])chatgpt-context:attach-appshot\\4,target:(${IDENT})\\}\\)\\]`,
      "g",
    ),
    helper: new RegExp(
      `function(?: (${IDENT}))?\\(\\{disabled:(${IDENT}),(?:disabledReason:${IDENT},)?intl:(${IDENT}),key:(${IDENT}),(?:onCapture:${IDENT},)?target:(${IDENT})\\}\\)` +
        `\\{return\\{action:(?:${IDENT}\\?\\?\\()?\\(\\)=>${IDENT}(?:\\.${IDENT})*\\.dispatchHostMessage\\(` +
        `\\{type:(["\\x60])appshot-shortcut\\6\\}\\)\\)?,disabled:\\2\\|\\|null==\\5,key:\\4,label:`,
      "g",
    ),
  };
}

// Forwards only the current-window menu's self target, through the handler's
// own explicit-target parameter; every other event keeps upstream's fetch.
function appshotSelfForwarder(effect) {
  const selfTarget = `{name:\`ChatGPT Community\`,appName:\`ChatGPT Community\`,` +
    `bundleIdentifier:\`${APPSHOT_SELF_TARGET}\`,windowTitle:null,iconSmallDataURL:null,appIconDataUrl:null}`;
  return `codexLinuxAppshotEvent=>{${effect}(codexLinuxAppshotEvent?.codexLinuxAppshotTarget===\`self\`?` +
    `${selfTarget}:void 0)}`;
}

function appshotHandlerFetch(handlerSource, marker, target) {
  return new RegExp(`let (${IDENT})=${escapeRegExp(target)}\\?\\?\\(await (${IDENT})\\(\\)\\)\\.data`, "u")
    .exec(handlerSource.slice(marker, marker + 150));
}

function appshotShortcutRoute(source, marker, patched) {
  if (marker < 0) return null;
  const start = Math.max(0, marker - 500);
  const prefix = source.slice(start, marker);
  const headers = [...prefix.matchAll(new RegExp(
    `(?<handler>${IDENT})=async function\\((?<target>${IDENT})\\)\\{`, "g"))];
  if (headers.length !== 1) return null;
  const header = headers[0];
  const handler = header.groups.handler.replace(/[$]/g, "\\$");
  const tail = source.slice(marker, marker + 4000);
  const effects = [...tail.matchAll(new RegExp(
    `let (?<effect>${IDENT})=\\(0,${IDENT}\\.useEffectEvent\\)\\(${handler}\\);`, "g"))];
  if (effects.length !== 1) return null;
  const effect = effects[0].groups.effect.replace(/[$]/g, "\\$");
  const forward = patched ? escapeRegExp(appshotSelfForwarder(effects[0].groups.effect))
    : `\\(\\)=>\\{${effect}\\(\\)\\}`;
  const registrations = [...source.matchAll(new RegExp(
    `${IDENT}\\.${IDENT}\\((["\\x60])appshot-shortcut\\1,${IDENT},${forward}\\)`, "g"))];
  if (registrations.length !== 1 || registrations[0].index < marker ||
      registrations[0].index - marker > 4000) return null;
  return { header, headerStart: start + header.index, registration: registrations[0],
    effect: effects[0].groups.effect };
}

function appshotCurrentWindowMenuState(menuSource, helperSources, handlerSource) {
  const helpers = Array.isArray(helperSources) ? helperSources : [helperSources];
  const markerCount = menuSource.split(APPSHOT_CURRENT_WINDOW_MARKER).length - 1;
  const patched = markerCount > 0 || handlerSource.includes("codexLinuxAppshotEvent") ||
    helpers.some((source) => source.includes("codexLinuxAppshotTarget"));
  const received = "Appshot shortcut received";
  const marker = handlerSource.indexOf(received);
  if (marker < 0 || handlerSource.indexOf(received, marker + 1) !== -1) return { kind: "invalid" };
  const route = appshotShortcutRoute(handlerSource, marker, patched);
  if (!route) return { kind: "invalid" };
  if (patched) {
    const totalTargets = menuSource.split("codexLinuxAppshotTarget").length - 1 +
      helpers.reduce((sum, source) => sum + source.split("codexLinuxAppshotTarget").length - 1, 0);
    const helpersPatched = helpers.every((source) => source.includes(
      `dispatchHostMessage({type:"appshot-shortcut",` +
      `...(codexLinuxAppshotTarget==null?{}:{codexLinuxAppshotTarget})})`));
    return markerCount === 1 &&
      appshotHandlerFetch(handlerSource, marker, route.header.groups.target) != null &&
      totalTargets === 1 + 3 * helpers.length &&
      helpersPatched &&
      handlerSource.split(APPSHOT_SELF_TARGET).length === 2
      ? { kind: "patched" }
      : { kind: "invalid" };
  }

  const { menu, helper } = appshotCurrentWindowMenuPatterns();
  const menuMatches = [...menuSource.matchAll(menu)];
  const helperMatches = helpers.map((source) => [...source.matchAll(helper)]);
  const fetch = appshotHandlerFetch(handlerSource, marker, route.header.groups.target);
  if (menuMatches.length !== 1 || !fetch ||
      handlerSource.split(fetch[0]).length !== 2 ||
      !new RegExp(`if\\((?:${fetch[1]}==null|null==${fetch[1]})\\)`, "u")
        .test(handlerSource.slice(marker, marker + 500))) {
    return { kind: "invalid" };
  }
  if (helperMatches.some((matches) => matches.length !== 1)) return { kind: "invalid" };
  return {
    fetch,
    helper,
    helperMatches,
    kind: "current",
    menu,
    menuMatch: menuMatches[0],
    marker,
    route,
  };
}

function matchesLinuxAppshotCurrentWindowMenuContract(menuSource, helperSources, handlerSource) {
  const state = appshotCurrentWindowMenuState(menuSource, helperSources, handlerSource);
  return state.kind === "current" || state.kind === "patched";
}

function applyLinuxAppshotCurrentWindowMenuPatch(menuSource, helperSources, handlerSource) {
  const state = appshotCurrentWindowMenuState(menuSource, helperSources, handlerSource);
  if (state.kind === "patched") return { menuSource, helperSources, handlerSource, changed: false };
  if (state.kind !== "current") {
    if (menuSource.includes("chatgpt-context:attach-appshot") || handlerSource.includes("Appshot shortcut received")) {
      warn("Could not find one complete current AppShots menu owner", "Linux current-window AppShot patch");
    }
    return null;
  }

  const [menuCall, helper, disabledExpr, intl] = state.menuMatch;
  const selfItem = `{...${helper}({disabled:${disabledExpr},intl:${intl},` +
    `key:\`chatgpt-context:attach-current-community-appshot\`/*${APPSHOT_CURRENT_WINDOW_MARKER}*/,` +
    `target:null,codexLinuxAppshotTarget:\`self\`}),disabled:${disabledExpr},` +
    `label:${intl}.formatMessage({id:\`composer.appshotCapture.attachCurrentCommunity\`,` +
    `defaultMessage:\`Attach current ChatGPT Community window\`,` +
    `description:\`Dropdown item label to attach an appshot from the current ChatGPT Community window\`}),` +
    `searchTerms:[\`appshot\`,\`screenshot\`,\`ChatGPT Community\`,\`current window\`]}`;
  const helpersArray = Array.isArray(helperSources) ? helperSources : [helperSources];
  const patchedHelpers = state.helperMatches.map((matches) => {
    const helperTarget = matches[0][5];
    return matches[0][0]
      .replace(`target:${helperTarget}})`, `target:${helperTarget},codexLinuxAppshotTarget})`)
      .replace(/\{type:(["`])appshot-shortcut\1\}/u,
        `{type:$1appshot-shortcut$1,...(codexLinuxAppshotTarget==null?{}:{codexLinuxAppshotTarget})}`);
  });
  const patchedMenu = menuSource
    .replace(state.menuMatch[0], () => `[${menuCall.slice(1, -1)},${selfItem}]`);
  const patchedHelpersFull = state.helperMatches.map((matches, index) =>
    helpersArray[index].replace(matches[0][0], () => patchedHelpers[index]));
  const { registration, effect } = state.route;
  const forwardedRegistration = registration[0].replace(`()=>{${effect}()}`, () => appshotSelfForwarder(effect));
  const finalHandler = handlerSource.replace(registration[0], () => forwardedRegistration);
  return appshotCurrentWindowMenuState(patchedMenu, patchedHelpersFull, finalHandler).kind === "patched"
    ? { menuSource: patchedMenu, helperSources: patchedHelpersFull, handlerSource: finalHandler, changed: true }
    : null;
}

function appshotAssetPaths(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) return [];
  const paths = [];
  const visit = (directory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        paths.push(entryPath);
      }
    }
  };
  visit(assetsDir);
  return paths;
}

function patchLinuxAppshotCurrentWindowMenuAssets(extractedDir) {
  if (!fs.existsSync(path.join(extractedDir, "webview", "assets"))) {
    recordStrategy("linux-appshots-current-window-menu", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const menus = [];
  const handlers = [];
  const helpers = [];
  const { helper: helperPattern } = appshotCurrentWindowMenuPatterns();
  for (const assetPath of appshotAssetPaths(extractedDir)) {
    const source = fs.readFileSync(assetPath, "utf8");
    if (source.includes("chatgpt-context:attach-appshot") || source.includes(APPSHOT_CURRENT_WINDOW_MARKER)) {
      menus.push({ path: assetPath, source });
    }
    if (source.includes("Appshot shortcut received") || source.includes("codexLinuxAppshotEvent")) {
      handlers.push({ path: assetPath, source });
    }
    if ([...source.matchAll(new RegExp(helperPattern.source, "g"))].length === 1 ||
        (source.includes("codexLinuxAppshotTarget") && source.includes("dispatchHostMessage"))) {
      helpers.push({ path: assetPath, source });
    }
  }
  const helperFiles = helpers.filter(({ path: helperPath }) =>
    !menus.some(({ path: menuPath }) => menuPath === helperPath) &&
    !handlers.some(({ path: handlerPath }) => handlerPath === helperPath));
  if (menus.length !== 1 || handlers.length !== 1 || helperFiles.length === 0) {
    recordStrategy("linux-appshots-current-window-menu", "none");
    return { matched: 0, changed: 0, reason: "AppShots menu or handler asset not unique" };
  }
  const [{ path: menuPath, source: menuSource }] = menus;
  const [{ path: handlerPath, source: handlerSource }] = handlers;
  const helperSources = helperFiles.map(({ source }) => source);
  const state = appshotCurrentWindowMenuState(menuSource, helperSources, handlerSource);
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(menuSource, helperSources, handlerSource);
  if (!patched) {
    recordStrategy("linux-appshots-current-window-menu", "none");
    return { matched: 0, changed: 0, reason: "AppShots menu and handler contract changed" };
  }
  if (!patched.changed) {
    recordStrategy(
      "linux-appshots-current-window-menu",
      state.kind === "patched" ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0 };
  }
  const writtenHelpers = [];
  try {
    fs.writeFileSync(menuPath, patched.menuSource, "utf8");
    helperFiles.forEach(({ path: helperPath }, index) => {
      fs.writeFileSync(helperPath, patched.helperSources[index], "utf8");
      writtenHelpers.push(helperPath);
    });
    fs.writeFileSync(handlerPath, patched.handlerSource, "utf8");
  } catch (error) {
    fs.writeFileSync(menuPath, menuSource, "utf8");
    helperFiles.forEach(({ path: helperPath, source }) => {
      if (writtenHelpers.includes(helperPath)) fs.writeFileSync(helperPath, source, "utf8");
    });
    throw error;
  }
  recordStrategy("linux-appshots-current-window-menu", "upstream");
  return { matched: 1, changed: 1 + helperFiles.length + 1 };
}

// The Codex composer builds its own context menu and its own appshot entry.
// Upstream keeps that entry disabled until the frontmost-window query resolves,
// and Linux never resolves it, so the action stays greyed out. The Codex
// composer therefore has to receive the same current-window target the ChatGPT
// composer already uses.
function appshotCodexComposerPatterns() {
  return {
    // The run guard is upstream's composer-ownership check; the self target
    // flows through the same item, so require the guard to be present.
    menu: new RegExp(
      `push\\(\\{actionTarget:null==(?<target>${IDENT})\\?void 0:(?<action>${IDENT}),disabled:null==\\k<target>,` +
        `icon:"appshot",iconDataUrl:\\k<target>\\?\\.iconSmallDataURL,id:"capture-appshot",` +
        `label:null==\\k<target>\\?(?<props>${IDENT})\\.labels\\.attachAppshot:` +
        `\\k<props>\\.labels\\.attachApp\\(\\k<target>\\.name\\),run:async\\(\\)=>\\{null!=\\k<target>&&` +
        `\\(null==\\k<action>\\|\\|\\k<action>\\.isCurrent\\(\\)\\)&&await (?<capture>${IDENT})\\(\\k<target>\\)\\}\\}\\)`,
      "g",
    ),
    target: new RegExp(
      `target:(${IDENT})\\?null:(${IDENT})\\?\\?null,capture:(${IDENT})=>\\{`,
      "g",
    ),
  };
}

function appshotCodexComposerState(source) {
  const { menu, target } = appshotCodexComposerPatterns();
  const menuMatches = [...source.matchAll(menu)];
  if (menuMatches.length !== 1) return { kind: "invalid" };
  const menuMatch = menuMatches[0];
  const { target: targetVar, action, props, capture } = menuMatch.groups;
  if (new Set([targetVar, action, props, capture]).size !== 4) {
    return { kind: "invalid" };
  }
  const markerCount = source.split(APPSHOT_CODEX_COMPOSER_MARKER).length - 1;
  if (markerCount > 0) {
    return markerCount === 1 && source.includes(`bundleIdentifier:\`${APPSHOT_SELF_TARGET}\``)
      ? { kind: "patched" }
      : { kind: "invalid" };
  }
  const targetMatches = [...source.matchAll(target)];
  if (targetMatches.length !== 1) return { kind: "invalid" };
  return { kind: "current", menu, menuMatch, target, targetMatch: targetMatches[0] };
}

function matchesLinuxAppshotCodexComposerContract(source) {
  const state = appshotCodexComposerState(source);
  return state.kind === "current" || state.kind === "patched";
}

function applyLinuxAppshotCodexComposerPatch(source) {
  const state = appshotCodexComposerState(source);
  if (state.kind === "patched") return { source, changed: false };
  if (state.kind !== "current") return null;
  const [, fetching, data, captureParam] = state.targetMatch;
  const selfTarget = `{name:\`ChatGPT Community\`,appName:\`ChatGPT Community\`,` +
    `bundleIdentifier:\`${APPSHOT_SELF_TARGET}\`,windowTitle:null,iconSmallDataURL:null,appIconDataUrl:null}`;
  const patched = source.replace(state.target, () =>
    `target:${fetching}?null:${data}??${selfTarget}/*${APPSHOT_CODEX_COMPOSER_MARKER}*/,capture:${captureParam}=>{`);
  return appshotCodexComposerState(patched).kind === "patched"
    ? { source: patched, changed: true }
    : null;
}

function patchLinuxAppshotCodexComposerAssets(extractedDir) {
  if (!fs.existsSync(path.join(extractedDir, "webview", "assets"))) {
    recordStrategy("linux-appshots-codex-composer", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const { menu } = appshotCodexComposerPatterns();
  const owners = [];
  for (const assetPath of appshotAssetPaths(extractedDir)) {
    const source = fs.readFileSync(assetPath, "utf8");
    if ([...source.matchAll(menu)].length === 1) owners.push({ path: assetPath, source });
  }
  if (owners.length !== 1) {
    recordStrategy("linux-appshots-codex-composer", "none");
    return { matched: 0, changed: 0, reason: "Codex composer AppShot menu owner not unique" };
  }
  const owner = owners[0];
  const patched = applyLinuxAppshotCodexComposerPatch(owner.source);
  if (!patched) {
    recordStrategy("linux-appshots-codex-composer", "none");
    return { matched: 0, changed: 0, reason: "Codex composer AppShot target contract changed" };
  }
  if (!patched.changed) {
    recordStrategy("linux-appshots-codex-composer", "already-applied");
    return { matched: 1, changed: 0 };
  }
  fs.writeFileSync(owner.path, patched.source, "utf8");
  recordStrategy("linux-appshots-codex-composer", "upstream");
  return { matched: 1, changed: 1 };
}

function appshotAvailabilityOwner(source) {
  const accounts = [...source.matchAll(APPSHOT_ACCOUNT)];
  const gates = [...source.matchAll(APPSHOT_HOST_GATE)];
  const hostUses = [...source.matchAll(APPSHOT_HOST_USE)];
  if (accounts.length !== 1 || gates.length !== 1 || hostUses.length !== 1) return null;
  const [account] = accounts;
  const [gate] = gates;
  if (account.groups.gate !== gate.groups.gate || hostUses[0].groups.gate !== gate.groups.gate ||
      account.index >= gate.index || gate.index >= hostUses[0].index ||
      (gate.groups.patched == null && gate.groups.predicate.includes('"linux"'))) return null;

  // Intervening atoms now contain statements and callbacks. They must balance
  // without leaving the factory, where the same minified name could be reused.
  const between = `{${source.slice(account.index + account[0].length, gate.index)}}`;
  if (findMatchingBrace(between, 0) !== between.length - 1) return null;
  const markers = source.split(APPSHOT_AVAILABILITY_MARKER).length - 1;
  return markers === Number(gate.groups.patched != null) ? gate : null;
}

function linuxAppshotWaylandHelperSource() {
  return "function codexLinuxAppshotIsWayland(){return process.platform===`linux`&&((process.env.XDG_SESSION_TYPE||``).toLowerCase()===`wayland`||!!process.env.WAYLAND_DISPLAY)}";
}

// The chat shortcut plus the optional other-chat and Dot fields of getState().
const APPSHOT_HOTKEY_STATE_FIELDS =
  `configuredHotkey:this\\.hotkeys\\.chat,[^;]{0,120}?\\{otherChatHotkey:this\\.hotkeys\\.otherChat\\}:\\{\\},` +
  `\\.\\.\\.!this\\.dotEnabled\\?\\{\\}:\\{dotHotkey:this\\.hotkeys\\.dot,dotDestination:this\\.dotDestination,` +
  `spotSupported:null!=this\\.companionHandler\\},`;

function appshotHotkeyPatterns(source) {
  const guardCurrent = new RegExp(`if\\((["\\x60])darwin\\1!==process\\.platform\\)return null;` +
    `let (${IDENT})=(${IDENT})\\((${IDENT})\\)\\?\\?(${IDENT})\\(\\4\\)(?:\\?\\?(${IDENT})\\(\\4\\))?;`, "g");
  const guardPatched = new RegExp(`if\\(process\\.platform!=="darwin"&&\\(process\\.platform!=="linux"\\|\\|` +
    `codexLinuxAppshotIsWayland\\(\\)\\)\\)return null;let (${IDENT})=(${IDENT})\\((${IDENT})\\)\\?\\?` +
    `(${IDENT})\\(\\3\\)(?:\\?\\?(${IDENT})\\(\\3\\))?;`, "g");
  const preferredNormalizer = [...source.matchAll(guardCurrent)][0]?.[3] ??
    [...source.matchAll(guardPatched)][0]?.[2];
  const normalizerCall = preferredNormalizer == null
    ? "(?!)"
    : preferredNormalizer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    {
      current: new RegExp(`function (${IDENT})\\((${IDENT}),(${IDENT})=process\\.platform\\)` +
        `\\{return(["\\x60])darwin\\4===\\3&&null!=(${normalizerCall})\\(\\2\\)\\}`, "g"),
      patched: new RegExp(`function (${IDENT})\\((${IDENT}),(${IDENT})=process\\.platform\\)` +
        `\\{return\\(\\3===(["\\x60])darwin\\4\\|\\|\\3===\\4linux\\4&&!codexLinuxAppshotIsWayland\\(\\)\\)` +
        `&&(${normalizerCall})\\(\\2\\)!=null\\}`, "g"),
      replace: (_match, fn, hotkey, platform, _quote, normalize) =>
        `function ${fn}(${hotkey},${platform}=process.platform){return(${platform}===\`darwin\`||${platform}===\`linux\`&&!codexLinuxAppshotIsWayland())&&${normalize}(${hotkey})!=null}`,
    },
    {
      current: guardCurrent,
      patched: guardPatched,
      replace: (_match, _quote, _registered, normalizer, hotkey, fallback, alternative) =>
        `if(process.platform!=="darwin"&&(process.platform!=="linux"||codexLinuxAppshotIsWayland()))return null;` +
        `let ${_registered}=${normalizer}(${hotkey})??${fallback}(${hotkey})` +
        (alternative == null ? ";" : `??${alternative}(${hotkey});`),
    },
    {
      current: new RegExp(`(${IDENT})=new Set\\(\\["cmdorctrl","command","cmd","control","ctrl","alt","option","super"\\]\\),` +
        `(${IDENT})=new Set\\(\\[\\.\\.\\.\\1,"shift"\\]\\)`, "g"),
      patched: new RegExp(`(${IDENT})=new Set\\(\\["cmdorctrl","command","cmd","control","ctrl","alt","option","super","meta","win"\\]\\),` +
        `(${IDENT})=new Set\\(\\[\\.\\.\\.\\1,"shift"\\]\\)`, "g"),
      replace: (_match, base, shifted) =>
        `${base}=new Set(["cmdorctrl","command","cmd","control","ctrl","alt","option","super","meta","win"]),` +
        `${shifted}=new Set([...${base},"shift"])`,
    },
    {
      current: new RegExp(`void 0===(${IDENT})\\?this\\.hotkeys\\.chat=(["\\x60])win32\\2===process\\.platform\\?` +
        `((?:${IDENT}|"[^"]+")):((?:${IDENT}|"[^"]+")):this\\.hotkeys\\.chat=\\1`, "g"),
      patched: new RegExp(`void 0===(${IDENT})\\?this\\.hotkeys\\.chat=(["\\x60])win32\\2===process\\.platform\\?` +
        `((?:${IDENT}|"[^"]+")):process\\.platform==="linux"\\?null:((?:${IDENT}|"[^"]+")):` +
        `this\\.hotkeys\\.chat=\\1`, "g"),
      replace: (_match, stored, _quote, windowsDefault, macDefault) =>
        `void 0===${stored}?this.hotkeys.chat="win32"===process.platform?${windowsDefault}:` +
        `process.platform==="linux"?null:${macDefault}:this.hotkeys.chat=${stored}`,
    },
    {
      // Saving a chat shortcut must not implicitly claim a second, modifier-only
      // Dot shortcut on Linux. A stored Dot shortcut is still restored.
      // 26.1215 already gates the default Dot shortcut to darwin (`"darwin"!==process.platform||...`),
      // so recognize that upstream-owned contract as already satisfied without rewriting it.
      current: new RegExp(`(getStored\\((["\\x60])appshotDotHotkey\\2\\),${IDENT}=void 0===(${IDENT})\\?)` +
        `(null==\\((${IDENT})=this\\.hotkeys\\.chat\\)\\?null:(["\\x60])DoubleShift\\6===\\5\\?${IDENT}:` +
        `\\6DoubleShift\\6:\\3;)`, "g"),
      patched: new RegExp(`(getStored\\((["\\x60])appshotDotHotkey\\2\\),${IDENT}=void 0===(${IDENT})\\?)` +
        `process\\.platform==="linux"\\|\\|(null==\\((${IDENT})=this\\.hotkeys\\.chat\\)\\?null:` +
        `(["\\x60])DoubleShift\\6===\\5\\?${IDENT}:\\6DoubleShift\\6:\\3;)`, "g"),
      upstreamOwned: new RegExp(
        `getStored\\((["\\x60])appshotDotHotkey\\1\\);if\\(this\\.dotEnabled&&this\\.enabled\\)\\{` +
          `(?:var ${IDENT}(?:,${IDENT})*;)?let ${IDENT}=void 0===${IDENT}\\?` +
          `\\(${IDENT}=this\\.hotkeys\\.chat,${IDENT}=this\\.hotkeys\\.otherChat,"darwin"!==process\\.platform\\|\\|` +
          `null==${IDENT}\\|\\|\\[${IDENT},${IDENT}\\]\\.some\\(${IDENT}=>null!=${IDENT}&&"DoubleOption"===${normalizerCall}\\(${IDENT}\\)\\)` +
          `\\?null:"DoubleOption"\\):${IDENT};`,
        "g",
      ),
      replace: (_match, prefix, _quote, _stored, rest) => `${prefix}process.platform==="linux"||${rest}`,
    },
    {
      current: new RegExp(`supported:this\\.enabled&&\\((["\\x60])darwin\\1===process\\.platform\\|\\|` +
        `"win32"===process\\.platform&&null!=this\\.windowsCaptureNativeBridge&&` +
        `!this\\.windowsCaptureNativeBridgeFailed\\),(${APPSHOT_HOTKEY_STATE_FIELDS})` +
        `isActive:this\\.registrations\\.size>0(?!,linuxWayland)`, "g"),
      patched: new RegExp(`supported:this\\.enabled&&\\(process\\.platform==="linux"\\|\\|(["\\x60])darwin\\1===` +
        `process\\.platform\\|\\|"win32"===process\\.platform&&null!=this\\.windowsCaptureNativeBridge&&` +
        `!this\\.windowsCaptureNativeBridgeFailed\\),(${APPSHOT_HOTKEY_STATE_FIELDS})` +
        `isActive:this\\.registrations\\.size>0,linuxWayland:codexLinuxAppshotIsWayland\\(\\)`, "g"),
      replace: (_match, quote, fields) =>
        `supported:this.enabled&&(process.platform==="linux"||${quote}darwin${quote}===process.platform||` +
        `"win32"===process.platform&&null!=this.windowsCaptureNativeBridge&&` +
        `!this.windowsCaptureNativeBridgeFailed),${fields}isActive:this.registrations.size>0,` +
        `linuxWayland:codexLinuxAppshotIsWayland()`,
    },
  ];
}

function appshotHotkeyState(source) {
  const patterns = appshotHotkeyPatterns(source);
  const currentCounts = patterns.map(({ current, upstreamOwned }) =>
    [...source.matchAll(current)].length + (upstreamOwned ? [...source.matchAll(upstreamOwned)].length : 0));
  const patchedCounts = patterns.map(({ patched, upstreamOwned }) =>
    [...source.matchAll(patched)].length + (upstreamOwned ? [...source.matchAll(upstreamOwned)].length : 0));
  const needsRewrite = patterns.map(({ current }) => [...source.matchAll(current)].length);
  const alreadyRewritten = patterns.map(({ patched }) => [...source.matchAll(patched)].length);
  const helper = linuxAppshotWaylandHelperSource();
  const helperCount = source.split(helper).length - 1;
  if (currentCounts.every((count) => count === 1) &&
      alreadyRewritten.every((count) => count === 0) && helperCount === 0) {
    return { kind: "current", patterns };
  }
  if (patchedCounts.every((count) => count === 1) &&
      needsRewrite.every((count) => count === 0) && helperCount === 1) {
    return { kind: "patched", patterns };
  }
  return { kind: "invalid" };
}

function matchesLinuxAppshotHotkeyContract(source) {
  const state = appshotHotkeyState(source);
  return state.kind === "current" || state.kind === "patched";
}

function applyLinuxAppshotHotkeyPatch(source) {
  const state = appshotHotkeyState(source);
  if (state.kind === "patched") {
    recordStrategy("linux-appshots-hotkey", "already-applied");
    return source;
  }
  if (state.kind !== "current") {
    recordStrategy("linux-appshots-hotkey", "none");
    if (source.includes("appshotHotkey") || source.includes("appshot-hotkey-state")) {
      warn("Could not find one complete current AppShots hotkey owner", "Linux AppShots hotkey patch");
    }
    return source;
  }
  let patched = source;
  for (const { current, replace } of state.patterns) patched = patched.replace(current, replace);
  patched = linuxAppshotWaylandHelperSource() + patched;
  if (appshotHotkeyState(patched).kind !== "patched") {
    recordStrategy("linux-appshots-hotkey", "none");
    return source;
  }
  recordStrategy("linux-appshots-hotkey", "upstream");
  return patched;
}

// The rspack main process exposes AppShots capture as an `appshotCapture`
// app service class with `getFrontmostWindow()` and `start(params, onUpdate)`
// methods, built only for macOS and Windows. Capture updates flow back to the
// renderer through the `onUpdate` RPC callback (no view message). Linux
// constructs the same service and routes both methods to the self-contained
// helper appended to the owning chunk; the helper keeps a dup of the callback
// until the capture completes or fails.
const APPSHOT_FRONTMOST_CURRENT =
  /(async getFrontmostWindow\(\)\{return this\.abortController\.signal\.aborted\|\|this\.options\.origin\.isDestroyed\(\)\|\|this\.options\.windowManager\.accountWindows\.isCovered\(this\.options\.origin\)\?null:)(?="win32"===process\.platform\?)/g;
const APPSHOT_FRONTMOST_PATCHED =
  /async getFrontmostWindow\(\)\{return this\.abortController\.signal\.aborted\|\|this\.options\.origin\.isDestroyed\(\)\|\|this\.options\.windowManager\.accountWindows\.isCovered\(this\.options\.origin\)\?null:"linux"===process\.platform\?codexLinuxAppshotFrontmostWindow\(\):"win32"===process\.platform\?/g;
const APPSHOT_START_CURRENT = new RegExp(
  String.raw`async start\(\{(?<params>[^{}]*)\},(?<onUpdate>${IDENT})\)\{let\{(?<options>[^{}]*)\}=this\.options;if\(this\.abortController\.signal\.aborted\|\|(?<guardOrigin>${IDENT})\.isDestroyed\(\)\|\|(?<guardWindowManager>${IDENT})\.accountWindows\.isCovered\(\k<guardOrigin>\)\)return null;` +
    String.raw`(?<linux>if\("linux"===process\.platform\)return codexLinuxAppshotStartCapture\(\{origin:(?<linuxOrigin>${IDENT}),requestId:(?<linuxRequest>${IDENT}),bundleIdentifier:(?<linuxBundle>${IDENT}),onUpdate:(?<linuxUpdate>${IDENT}),signal:this\.abortController\.signal\}\);)?`,
  "g",
);
const APPSHOT_FACTORY_GUARD =
  '"darwin"===process.platform&&null!=this.options.requestComputerUseWorker&&null!=this.options.subscribeComputerUseCaptureWorkerEvent||"win32"===process.platform&&null!=this.options.windowsCaptureNativeBridge?new ';
const APPSHOT_FACTORY_CURRENT = `appshotCapture:${APPSHOT_FACTORY_GUARD}`;
const APPSHOT_FACTORY_PATCHED = `appshotCapture:"linux"===process.platform||${APPSHOT_FACTORY_GUARD}`;

function destructuredBinding(source, key) {
  const matches = [...source.matchAll(new RegExp(`(?:^|,)${key}:(${IDENT})(?=,|$)`, "g"))];
  return matches.length === 1 ? matches[0][1] : null;
}

function appshotMainProcessState(source) {
  const frontmostCurrent = [...source.matchAll(APPSHOT_FRONTMOST_CURRENT)];
  const frontmostPatched = [...source.matchAll(APPSHOT_FRONTMOST_PATCHED)];
  const starts = [...source.matchAll(APPSHOT_START_CURRENT)]
    .filter((match) => /(?:^|,)animationDestination:/.test(match.groups.params));
  const factoryCurrent = source.split(APPSHOT_FACTORY_CURRENT).length - 1;
  const factoryPatched = source.split(APPSHOT_FACTORY_PATCHED).length - 1;
  const helperCount = source.split(`function ${APPSHOT_HELPER_MARKER}(`).length - 1;
  if (starts.length !== 1 || !/onUpdate:[A-Za-z_$][\w$]*\.dup\(\),/.test(source)) {
    return { kind: "invalid" };
  }
  const [start] = starts;
  const binding = {
    bundleIdentifier: destructuredBinding(start.groups.params, "bundleIdentifier"),
    requestId: destructuredBinding(start.groups.params, "requestId"),
    origin: destructuredBinding(start.groups.options, "origin"),
    windowManager: destructuredBinding(start.groups.options, "windowManager"),
    onUpdate: start.groups.onUpdate,
  };
  if (Object.values(binding).some((value) => value == null) ||
      start.groups.guardOrigin !== binding.origin ||
      start.groups.guardWindowManager !== binding.windowManager) {
    return { kind: "invalid" };
  }
  if (frontmostCurrent.length === 1 && frontmostPatched.length === 0 &&
      start.groups.linux == null && factoryCurrent === 1 && factoryPatched === 0 &&
      helperCount === 0 && !source.includes(APPSHOT_HELPER_MARKER)) {
    return { kind: "current", frontmost: frontmostCurrent[0], start, binding };
  }
  if (frontmostCurrent.length === 0 && frontmostPatched.length === 1 &&
      start.groups.linux != null && factoryCurrent === 0 && factoryPatched === 1 &&
      helperCount === 1 &&
      start.groups.linuxOrigin === binding.origin &&
      start.groups.linuxRequest === binding.requestId &&
      start.groups.linuxBundle === binding.bundleIdentifier &&
      start.groups.linuxUpdate === binding.onUpdate) {
    return { kind: "patched" };
  }
  return { kind: "invalid" };
}

function matchesLinuxAppshotMainProcessContract(source) {
  return appshotMainProcessState(source).kind !== "invalid";
}

function applyLinuxAppshotMainProcessPatch(currentSource) {
  const state = appshotMainProcessState(currentSource);
  if (state.kind === "patched") {
    recordStrategy("linux-appshots-main-process", "already-applied");
    return currentSource;
  }
  if (state.kind !== "current") {
    recordStrategy("linux-appshots-main-process", "none");
    // The rspack main process spans several chunks; only one owns AppShots.
    warn("Could not find the AppShots capture service", "Linux AppShots main-process patch");
    return currentSource;
  }
  const { frontmost, start, binding } = state;
  const startEnd = start.index + start[0].length;
  const linuxStart =
    `if("linux"===process.platform)return codexLinuxAppshotStartCapture({origin:${binding.origin},` +
    `requestId:${binding.requestId},bundleIdentifier:${binding.bundleIdentifier},` +
    `onUpdate:${binding.onUpdate},signal:this.abortController.signal});`;
  const frontmostEnd = frontmost.index + frontmost[0].length;
  const edits = [
    { index: startEnd, text: linuxStart },
    { index: frontmostEnd, text: '"linux"===process.platform?codexLinuxAppshotFrontmostWindow():' },
    {
      index: currentSource.indexOf(APPSHOT_FACTORY_CURRENT) + "appshotCapture:".length,
      text: '"linux"===process.platform||',
    },
  ].sort((left, right) => right.index - left.index);
  let patchedSource = currentSource;
  for (const { index, text } of edits) {
    patchedSource = patchedSource.slice(0, index) + text + patchedSource.slice(index);
  }
  patchedSource = appendLinuxAppshotHelper(patchedSource);
  if (appshotMainProcessState(patchedSource).kind === "patched") {
    recordStrategy("linux-appshots-main-process", "upstream");
    return patchedSource;
  }
  recordStrategy("linux-appshots-main-process", "none");
  return currentSource;
}

async function codexLinuxAppshotResumeShortcut(binding) {
  const method = binding === undefined ? "GetResumeShortcut" : "SetResumeShortcut";
  const errors = {
    invalid: "Enter a shortcut such as Super+Shift+F12 or Ctrl+Alt+F9.",
    conflict: "GNOME couldn’t register that shortcut. It may already be in use.",
    "save-failed": "GNOME couldn’t save the shortcut. Your previous binding is still selected.",
    locked: "Unlock GNOME before changing the shortcut.",
  };
  const unavailable = { success: false, state: null, error: "The GNOME Computer Use extension is unavailable." };
  if (binding !== undefined && !/^[A-Za-z0-9_+ ]{1,64}$/.test(binding)) {
    return { success: false, state: null, error: errors.invalid };
  }
  const service = "com.openai.Codex.WindowControl";
  const args = ["call", "--session", "--dest", service, "--object-path", "/com/openai/Codex/WindowControl",
    "--method", `${service}.${method}`];
  if (binding !== undefined) args.push(JSON.stringify(binding));
  return new Promise(resolve => {
    require("node:child_process").execFile("gdbus", args, { encoding: "utf8", timeout: 2000, maxBuffer: 4096 }, (error, stdout, stderr) => {
      if (error && /org\.freedesktop\.DBus\.Error\.UnknownMethod/.test(stderr)) {
        return resolve({ ...unavailable, error: "GNOME is still running the previous Computer Use extension. Reload the GNOME session to apply the update." });
      }
      const match = !error && /^\('([A-Za-z0-9_+]+)', (true|false), '([a-z-]*)'\)\s*$/.exec(stdout);
      if (!match) return resolve(unavailable);
      const [, configuredHotkey, active, errorCode] = match;
      const message = Object.hasOwn(errors, errorCode) ? errors[errorCode] : "GNOME couldn’t change the shortcut.";
      resolve({
        success: errorCode === "",
        state: { configuredHotkey, isActive: active === "true" },
        error: errorCode === "" ? "" : message,
      });
    });
  });
}

function applyLinuxAppshotResumeSettingsPatch(source) {
  const helper = codexLinuxAppshotResumeShortcut.toString();
  if (source.includes(helper)) return source;
  const facade = new RegExp(
    `getState\\(\\)\\{return this\\.hotkeysService\\.getState\\(\\)\\}` +
    `setHotkey\\((${IDENT})\\)\\{return this\\.hotkeysService\\.setHotkey\\(\\1,(["\\x60])chat\\2\\)\\}`, "g");
  if ([...source.matchAll(facade)].length !== 1) {
    warn("Could not find one Appshots settings service", "GNOME resume shortcut settings patch");
    return source;
  }
  const prefix = JSON.stringify("codex-gnome-resume:");
  const patched = source.replace(facade, (_match, binding, _quote) =>
    `async getState(){let state=this.hotkeysService.getState();if(process.platform!=="linux")return state;` +
    `let resume=await codexLinuxAppshotResumeShortcut();return {...state,resumeShortcut:resume.state,resumeShortcutError:resume.error}}` +
    `setHotkey(${binding}){if(process.platform==="linux"&&typeof ${binding}==="string"&&${binding}.startsWith(${prefix}))` +
    `return codexLinuxAppshotResumeShortcut(${binding}.slice(${prefix}.length));` +
    `return this.hotkeysService.setHotkey(${binding},"chat")}`);
  return `${patched}\n;${helper}\n`;
}

function appendLinuxAppshotHelper(source) {
  return `${source}
;function codexLinuxAppshotRequire(e){return require(e)}
function codexLinuxAppshotBackendPath(){let e=codexLinuxAppshotRequire(\`node:fs\`),t=codexLinuxAppshotRequire(\`node:path\`),n=codexLinuxAppshotRequire(\`node:os\`),r=process.env.CODEX_ELECTRON_RESOURCES_PATH||process.resourcesPath,i=process.env.CODEX_HOME||(process.env.HOME?t.join(process.env.HOME,\`.codex\`):t.join(n.homedir(),\`.codex\`)),a=[process.env.CODEX_LINUX_COMPUTER_USE_BACKEND_SOURCE,r&&t.join(r,\`plugins\`,\`openai-bundled\`,\`plugins\`,\`unified-computer-use\`,\`bin\`,\`codex-computer-use-linux\`),i&&t.join(i,\`plugins\`,\`cache\`,\`openai-bundled\`,\`unified-computer-use\`,\`latest\`,\`bin\`,\`codex-computer-use-linux\`)];for(let t of a){if(typeof t!=\`string\`||t.length===0)continue;try{if(e.existsSync(t))return t}catch{}}return null}
function codexLinuxAppshotBackendJson(e,t=10000){let n=codexLinuxAppshotBackendPath();if(n==null)return Promise.reject(Error(\`Linux Computer Use backend is not installed\`));let r=codexLinuxAppshotRequire(\`node:child_process\`);return new Promise((i,a)=>{r.execFile(n,e,{encoding:\`utf8\`,timeout:t,maxBuffer:67108864},(e,t,n)=>{if(e!=null){a(Error((n||e.message||\`Linux Computer Use backend failed\`).trim()));return}try{i(JSON.parse(t))}catch(e){a(Error(\`Linux Computer Use backend returned invalid JSON\`))}})})}
function codexLinuxAppshotFirstString(...e){for(let t of e)if(typeof t==\`string\`&&t.trim().length>0)return t.trim();return null}
function codexLinuxAppshotDisplayName(e){let t=codexLinuxAppshotFirstString(e?.app_id,e?.wm_class);if(t==null)return codexLinuxAppshotFirstString(e?.title,\`Linux app\`);let n=t.replace(/\\.desktop$/i,\`\`),r=n.split(\`.\`).filter(Boolean).pop()||n,i=r.split(/[_-]+/).filter(Boolean).map(e=>e.length===1?e.toUpperCase():e[0].toUpperCase()+e.slice(1)).join(\` \`);return codexLinuxAppshotFirstString(i,e?.title,\`Linux app\`)}
function codexLinuxAppshotWindowForRenderer(e){if(e==null||typeof e!=\`object\`)return null;let t=codexLinuxAppshotDisplayName(e),n=codexLinuxAppshotFirstString(e.app_id,e.wm_class,e.pid!=null?\`pid:\${e.pid}\`:null,e.window_id!=null?\`window:\${e.window_id}\`:null,t),r=codexLinuxAppshotFirstString(e.title);return{name:t,appName:t,bundleIdentifier:n,windowTitle:r,iconSmallDataURL:null,appIconDataUrl:null}}
function codexLinuxAppshotFocusedWindowFromReport(e){let t=Array.isArray(e?.windows)?e.windows:[],n=t.find(e=>e?.focused)||null;return{focusedWindow:n,windows:t,backend:codexLinuxAppshotFirstString(e?.backend)}}
function codexLinuxAppshotOwnWindow(win){
  if(win==null||typeof win!==\`object\`)return false;
  const pid=typeof win.pid===\`number\`||typeof win.pid===\`string\`?Number(win.pid):NaN;
  if(Number.isSafeInteger(pid)&&pid>0)return pid===process.pid;
  const normalize=value=>typeof value===\`string\`?value.trim().replace(/\\.desktop$/i,\`\`).toLowerCase():\`\`;
  const appId=normalize(process.env.CODEX_LINUX_APP_ID||\`codex-desktop\`);
  const displayName=normalize(process.env.CODEX_LINUX_APP_DISPLAY_NAME||\`ChatGPT Community\`);
  return [win.app_id,win.wm_class].map(normalize).some(value=>value.length>0&&(value===appId||value===displayName));
}
function codexLinuxAppshotOwnOrPortalWindow(e){if(codexLinuxAppshotOwnWindow(e))return!0;let t=[e?.app_id,e?.wm_class].filter(e=>typeof e==\`string\`).join(\` \`).toLowerCase();return t.includes(\`xdg-desktop-portal\`)}
function codexLinuxAppshotExactOwnWindow(e){return Number(e?.pid)===process.pid&&codexLinuxAppshotOwnWindow(e)&&e?.focused===!0&&e?.hidden!==!0&&e?.mapped!==!1&&codexLinuxAppshotUsableBounds(e)}
function codexLinuxAppshotWindowId(e){if(typeof e===\`number\`&&Number.isFinite(e))return e;if(typeof e!==\`string\`||!/^0x[0-9a-f]+$/i.test(e))return null;let t=Number.parseInt(e.slice(2),16);return Number.isSafeInteger(t)?t:null}
function codexLinuxAppshotPreviousExternalWindow(e,t){let n=Array.isArray(e)?e:[],r=Array.isArray(t)?t:[];for(let e of r){if(e?.mapped===!1||e?.hidden===!0)continue;let t=codexLinuxAppshotWindowId(e?.window_id??e?.address),i=null;if(t!=null)i=n.find(e=>Number(e?.window_id)===t)??null;else{let a=codexLinuxAppshotFirstString(e?.wm_class,e?.app_id,e?.class,e?.initialClass),o=Number(e?.pid),s=a==null||e?.pid==null||!Number.isFinite(o)?[]:n.filter(e=>Number(e?.pid)===o&&codexLinuxAppshotFirstString(e?.wm_class,e?.app_id)===a);i=s.length===1?s[0]:null}if(i!=null&&i?.hidden!==!0&&!codexLinuxAppshotOwnOrPortalWindow(i))return i}return null}
function codexLinuxAppshotExecutablePath(e){let t=codexLinuxAppshotRequire(\`node:fs\`),n=codexLinuxAppshotRequire(\`node:path\`),r=[];for(let t of Array.isArray(e)?e:[])typeof t===\`string\`&&t.length>0&&(t.includes(n.sep)?r.push(t):r.push(...String(process.env.PATH||\`\`).split(n.delimiter).filter(Boolean).map(e=>n.join(e,t))));for(let e of r)try{t.accessSync(e,t.constants.X_OK);return e}catch{}return null}
function codexLinuxAppshotHyprlandPicker(){let e=codexLinuxAppshotExecutablePath([process.env.CODEX_LINUX_APPSHOT_PICKER,\`hyprland-preview-share-picker\`,\`hyprland-share-picker\`]);if(e==null)return null;let t=codexLinuxAppshotRequire(\`node:path\`).basename(e);return{path:e,preview:t===\`hyprland-preview-share-picker\`}}
function codexLinuxAppshotHyprlandPickerConfig(e){if(e?.preview!==!0)return{args:[],cleanup:()=>{}};let t=codexLinuxAppshotRequire(\`node:fs\`),n=codexLinuxAppshotRequire(\`node:path\`),r=codexLinuxAppshotRequire(\`node:os\`),i=process.env.HOME||r.homedir(),a=n.join(i,\`.config\`,\`hyprland-preview-share-picker\`,\`config.yaml\`);try{if(!t.existsSync(a))return{args:[],cleanup:()=>{}};let r=t.readFileSync(a,\`utf8\`),i=[...r.matchAll(/^default_page\\s*:\\s*([^\\r\\n#]+).*$/gm)];if(i.length!==1||i[0][1].trim().toLowerCase()===\`windows\`)return{args:[],cleanup:()=>{}};let o=r.slice(0,i[0].index)+\`default_page: windows\`+r.slice(i[0].index+i[0][0].length),s=n.join(n.dirname(a),\`.codex-appshots-\${process.pid}-\${codexLinuxAppshotRequire(\`node:crypto\`).randomBytes(8).toString(\`hex\`)}.yaml\`);t.writeFileSync(s,o,{encoding:\`utf8\`,flag:\`wx\`,mode:384});return{args:[\`--config\`,s],cleanup:()=>{try{t.unlinkSync(s)}catch{}}}}catch(e){return codexLinuxAppshotWarn(\`hyprland-picker-config-override-failed\`,{message:e instanceof Error?e.message:String(e)}),{args:[],cleanup:()=>{}}}}
function codexLinuxAppshotHyprlandInstanceSignature(){let e=codexLinuxAppshotFirstString(process.env.HYPRLAND_INSTANCE_SIGNATURE);if(e!=null)return e;let t=codexLinuxAppshotRequire(\`node:fs\`),n=codexLinuxAppshotRequire(\`node:path\`),r=process.env.XDG_RUNTIME_DIR||(typeof process.getuid===\`function\`?\`/run/user/\${process.getuid()}\`:null);if(r==null)return null;let i=n.join(r,\`hypr\`),a=codexLinuxAppshotFirstString(process.env.WAYLAND_DISPLAY),o=[];try{for(let e of t.readdirSync(i)){let r=n.join(i,e),s=n.join(r,\`.socket.sock\`),c=n.join(r,\`hyprland.lock\`);try{if(!t.statSync(s).isSocket())continue;let r=t.readFileSync(c,\`utf8\`).split(/\\r?\\n/),i=Number(r[0]),l=codexLinuxAppshotFirstString(r[1]);if(!Number.isInteger(i)||i<=0||!t.existsSync(\`/proc/\${i}\`))continue;o.push({signature:e,display:l,displayMatch:a!=null&&l===a,modified:t.statSync(s).mtimeMs})}catch{}}}catch{return null}o.sort((e,t)=>Number(t.displayMatch)-Number(e.displayMatch)||t.modified-e.modified||e.signature.localeCompare(t.signature));return o[0]?.signature??null}
function codexLinuxAppshotHyprlandEnv(){let e={...process.env},t=codexLinuxAppshotHyprlandInstanceSignature();return codexLinuxAppshotFirstString(e.HYPRLAND_INSTANCE_SIGNATURE)==null&&t!=null&&(e.HYPRLAND_INSTANCE_SIGNATURE=t),e}
function codexLinuxAppshotHyprctlArgs(e){let t=codexLinuxAppshotHyprlandInstanceSignature();return codexLinuxAppshotFirstString(process.env.HYPRLAND_INSTANCE_SIGNATURE)==null&&t!=null?[\`-i\`,t,...e]:e}
function codexLinuxAppshotPickerClean(e){let t=String(e??\`\`);for(let e of [\`[HC>]\`,\`[HT>]\`,\`[HE>]\`,\`[HA>]\`,\`\\r\`,\`\\n\`,\`\\t\`])t=t.split(e).join(\` \`);return t.trim()}
function codexLinuxAppshotHyprlandPickerData(e){let t=[],n=new Map,r=1;for(let i of Array.isArray(e)?e:[]){if(i?.hidden===!0||codexLinuxAppshotOwnOrPortalWindow(i))continue;let e=Number(i?.window_id),a=codexLinuxAppshotFirstString(i?.wm_class,i?.app_id,\`Linux app\`),o=codexLinuxAppshotFirstString(i?.title,a);if(!Number.isSafeInteger(e)||e<=0)continue;let s=String(r++);t.push(\`\${s}[HC>]\${codexLinuxAppshotPickerClean(a)}[HT>]\${codexLinuxAppshotPickerClean(o)}[HE>]\${e}[HA>]\`),n.set(s,i)}return{list:t.join(\`\`),windowsById:n}}
function codexLinuxAppshotHyprlandPickerSelection(e){if(typeof e!==\`string\`)return null;let t=\`[SELECTION]\`,n=e.lastIndexOf(t);if(n<0)return null;let r=e.slice(n+t.length).split(\`\\n\`,1)[0],i=\`/window:\`,a=r.indexOf(i);if(a<0)return null;let o=r.slice(a+i.length).trim();return o.length>0&&[...o].every(e=>e>=\`0\`&&e<=\`9\`)?o:null}
function codexLinuxAppshotHyprlandPickWindow(e){let t=codexLinuxAppshotHyprlandPicker(),n=codexLinuxAppshotHyprlandPickerData(e);if(t==null||n.windowsById.size===0)return Promise.resolve(null);let r=codexLinuxAppshotRequire(\`node:child_process\`),i=codexLinuxAppshotHyprlandPickerConfig(t);return new Promise(a=>{try{r.execFile(t.path,i.args,{encoding:\`utf8\`,timeout:120000,maxBuffer:1048576,env:{...codexLinuxAppshotHyprlandEnv(),GDK_BACKEND:\`wayland\`,QT_QPA_PLATFORM:\`wayland\`,XDPH_WINDOW_SHARING_LIST:n.list}},(e,t)=>{i.cleanup();if(e!=null){a(null);return}let r=codexLinuxAppshotHyprlandPickerSelection(t);a(r==null?null:n.windowsById.get(r)??null)})}catch{i.cleanup(),a(null)}})}
function codexLinuxAppshotHyprlandWindowAddress(e){let t=Number(e?.window_id);return Number.isSafeInteger(t)&&t>0?\`address:0x\${t.toString(16)}\`:null}
async function codexLinuxAppshotHyprlandFocusWindow(e){let t=codexLinuxAppshotHyprlandWindowAddress(e);if(t==null)return!1;let n=codexLinuxAppshotRequire(\`node:child_process\`),r={encoding:\`utf8\`,timeout:5000,maxBuffer:1048576,env:codexLinuxAppshotHyprlandEnv()};try{let e=await codexLinuxAppshotExecFile(n,\`hyprctl\`,codexLinuxAppshotHyprctlArgs([\`dispatch\`,\`hl.dsp.focus({ window = "\${t}" })\`]),r);if(String(e.stdout||\`\`).trim()===\`ok\`)return!0}catch{}try{let e=await codexLinuxAppshotExecFile(n,\`hyprctl\`,codexLinuxAppshotHyprctlArgs([\`dispatch\`,\`focuswindow\`,t]),r);return String(e.stdout||\`\`).trim()===\`ok\`}catch{return!1}}
function codexLinuxAppshotManagedCapture(e){return e===\`hyprland\`||e===\`x11\`||e===\`i3\`}
async function codexLinuxAppshotNativeGnomeCapture(e,t){let n=Number(e?.window_id),r=Number(t?.window_id);if(!Number.isSafeInteger(n)||n<=0||!Number.isSafeInteger(r)||r<=0||n===r)throw Error(\`Native GNOME AppShot requires distinct exact window ids\`);let i=await codexLinuxAppshotBackendJson([\`appshot-capture\`,String(n),String(r)],130000),a=i?.window,o=i?.screenshot;if(i?.backend!==\`gnome-shell-extension\`||i?.focus_restored!==!0||!codexLinuxAppshotSameWindow(a,e))throw Error(\`Native GNOME AppShot did not verify capture and focus restoration\`);if(typeof o?.data_url!==\`string\`||!o.data_url.startsWith(\`data:image/\`)||o.data_url.length===0)throw Error(\`Native GNOME AppShot screenshot was empty\`);return{window:a,focusRestored:!0,dataURL:o.data_url,width:o.width,height:o.height,source:o.source}}
function codexLinuxAppshotI3Program(){return codexLinuxAppshotExecutablePath([\`i3-msg\`])==null&&codexLinuxAppshotExecutablePath([\`swaymsg\`])!=null?\`swaymsg\`:\`i3-msg\`}
function codexLinuxAppshotI3Criteria(e){return e>=4294967296?\`[con_id="\${e-4294967296}"]\`:\`[id="\${e}"]\`}
function codexLinuxAppshotI3Socket(){let e=codexLinuxAppshotRequire(\`node:fs\`),t=codexLinuxAppshotRequire(\`node:path\`),n=[process.env.I3SOCK,process.env.SWAYSOCK].filter(e=>typeof e===\`string\`&&e.length>0),r=t=>{try{return e.statSync(t).isSocket()}catch{return!1}},i=(n,i)=>{try{return e.readdirSync(n).filter(i).map(e=>t.join(n,e)).filter(r).map(t=>({path:t,modified:e.statSync(t).mtimeMs})).sort((e,t)=>t.modified-e.modified)[0]?.path??null}catch{return null}},a=process.env.XDG_RUNTIME_DIR;for(let e of n)if(r(e))return e;if(typeof a===\`string\`&&a.length>0){let e=i(t.join(a,\`i3\`),e=>e.startsWith(\`ipc-socket.\`))??i(a,e=>e.startsWith(\`sway-ipc.\`)&&e.endsWith(\`.sock\`));if(e!=null)return e}return n[0]??null}
function codexLinuxAppshotI3StackingCovers(e){return(Array.isArray(e)?e:[]).every(e=>codexLinuxAppshotOwnOrPortalWindow(e)||Number(e?.window_id)<4294967296)}
async function codexLinuxAppshotFocusWindow(e,t){if(t===\`hyprland\`)return codexLinuxAppshotHyprlandFocusWindow(e);let n=Number(e?.window_id);if(!Number.isSafeInteger(n)||n<=0||!(t===\`x11\`||t===\`i3\`))return!1;let r=codexLinuxAppshotRequire(\`node:child_process\`),i=\`0x\${n.toString(16)}\`,c=t===\`i3\`?codexLinuxAppshotI3Criteria(n):null,s=t===\`i3\`?codexLinuxAppshotI3Socket():null;try{let e=await codexLinuxAppshotExecFile(r,t===\`i3\`?codexLinuxAppshotI3Program():\`wmctrl\`,t===\`i3\`?[...(s==null?[]:[\`-s\`,s]),\`\${c} focus\`]:[\`-i\`,\`-a\`,i],{encoding:\`utf8\`,timeout:5000,maxBuffer:1048576});if(t===\`x11\`)return!0;let n=JSON.parse(e.stdout);return Array.isArray(n)&&n.length>0&&n.every(e=>e?.success===!0)}catch{return!1}}
function codexLinuxAppshotDelay(e){return new Promise(t=>setTimeout(t,e))}
function codexLinuxAppshotWindowById(e,t){let n=Number(t?.window_id);return Number.isSafeInteger(n)?(Array.isArray(e)?e:[]).find(e=>Number(e?.window_id)===n)??null:null}
function codexLinuxAppshotUsableBounds(e){let t=e?.bounds;if(t==null||t.x==null||t.y==null||t.width==null||t.height==null)return!1;let n=[t.x,t.y,t.width,t.height].map(Number);return n.every(Number.isFinite)&&n[2]>0&&n[3]>0}
function codexLinuxAppshotBoundsKey(e){let t=e?.bounds;return codexLinuxAppshotUsableBounds(e)?[t.x,t.y,t.width,t.height].map(Number).join(\`:\`):null}
function codexLinuxAppshotWindowIdentity(e){if(e==null)return null;let t=Number(e.window_id),n=Number(e.pid),r=codexLinuxAppshotFirstString(e.app_id),i=codexLinuxAppshotFirstString(e.wm_class);return Number.isSafeInteger(t)&&t>0?\`window:\${t}:pid:\${Number.isFinite(n)?n:\`\`}:app:\${r??\`\`}:class:\${i??\`\`}\`:Number.isFinite(n)&&(r!=null||i!=null)?\`process:\${n}:app:\${r??\`\`}:class:\${i??\`\`}\`:null}
function codexLinuxAppshotSameWindow(e,t){let n=codexLinuxAppshotWindowIdentity(e),r=codexLinuxAppshotWindowIdentity(t);return n!=null&&n===r}
function codexLinuxAppshotCaptureReadyWindow(e,t,n=null){let r=codexLinuxAppshotWindowById(e,t);return r!=null&&codexLinuxAppshotSameWindow(r,t)&&r.focused===!0&&r.hidden!==!0&&r.mapped!==!1&&codexLinuxAppshotUsableBounds(r)&&(n==null||codexLinuxAppshotBoundsKey(r)===n)?r:null}
function codexLinuxAppshotValidReturnWindow(e){return codexLinuxAppshotOwnWindow(e)&&codexLinuxAppshotWindowIdentity(e)!=null&&e.hidden!==!0&&e.mapped!==!1&&codexLinuxAppshotUsableBounds(e)}
async function codexLinuxAppshotWaitForWindow(e,t=null,r=null){let n=null;for(let i=0;i<40;i++){let a=await codexLinuxAppshotBackendJson([\`windows\`],5000),o=codexLinuxAppshotFocusedWindowFromReport(a);if(r!=null&&o.backend!==r)throw Error(\`AppShot window backend changed during capture\`);let s=codexLinuxAppshotCaptureReadyWindow(o.windows,e,t),c=s==null?null:codexLinuxAppshotBoundsKey(s);if(c!=null&&c===n)return{...o,focusedWindow:s};n=c,await codexLinuxAppshotDelay(50)}throw Error(\`Linux window did not become capture-ready\`)}
async function codexLinuxAppshotPrepareWindowForCapture(e){if(e?.focusedWindow==null)return e;if(!codexLinuxAppshotManagedCapture(e.backend)){if(e.focusedWindow.focused!==!0)throw Error(\`Unsupported Linux backend for unfocused window capture\`);return e}if(e.backend===\`hyprland\`||e.focusedWindow.focused!==!0){if(!codexLinuxAppshotValidReturnWindow(e.returnWindow)||codexLinuxAppshotSameWindow(e.focusedWindow,e.returnWindow))throw Error(\`No safe ChatGPT return target for Linux capture\`);if(!await codexLinuxAppshotFocusWindow(e.focusedWindow,e.backend))throw Error(\`Could not activate selected Linux window\`)}let t=await codexLinuxAppshotWaitForWindow(e.focusedWindow,null,e.backend);await codexLinuxAppshotDelay(100);let n=await codexLinuxAppshotWaitForWindow(t.focusedWindow,codexLinuxAppshotBoundsKey(t.focusedWindow),e.backend);return{...e,...n,focusedWindow:n.focusedWindow}}
async function codexLinuxAppshotVerifyCapturedWindow(e,t,n=null){let r=await codexLinuxAppshotBackendJson([\`windows\`],5000),i=codexLinuxAppshotFocusedWindowFromReport(r),a=codexLinuxAppshotCaptureReadyWindow(i.windows,e,t);if(a==null||n!=null&&i.backend!==n)throw Error(\`Selected Linux window changed during capture\`);return a}
async function codexLinuxAppshotRestoreWindow(e,t=\`hyprland\`){if(!await codexLinuxAppshotFocusWindow(e,t))return!1;try{await codexLinuxAppshotWaitForWindow(e,null,t);return!0}catch{return!1}}
function codexLinuxAppshotPickerWindowForRenderer(){let e=\`window...\`;try{let t=String(codexLinuxAppshotRequire(\`electron\`).app.getLocale()||\`\`).toLowerCase();t.startsWith(\`es\`)&&(e=\`una ventana...\`),t.startsWith(\`zh\`)&&(e=\`窗口...\`)}catch{}return{name:e,appName:e,bundleIdentifier:\`codex-linux-appshot-picker\`,windowTitle:null,iconSmallDataURL:null,appIconDataUrl:null}}
function codexLinuxAppshotX11StackingCandidates(e){if(typeof e!==\`string\`)return[];let t=e.match(/0x[0-9a-f]+/gi)||[];return t.reverse().map(e=>({window_id:e}))}
function codexLinuxAppshotX11Stacking(){let e=codexLinuxAppshotRequire(\`node:child_process\`);return new Promise(t=>{e.execFile(\`xprop\`,[\`-root\`,\`_NET_CLIENT_LIST_STACKING\`],{encoding:\`utf8\`,timeout:2000,maxBuffer:1048576},(e,n)=>t(e==null?codexLinuxAppshotX11StackingCandidates(n):[]))})}
function codexLinuxAppshotX11Session(){let e=(process.env.XDG_SESSION_TYPE||\`\`).toLowerCase();return e===\`x11\`||e!==\`wayland\`&&!!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY}
async function codexLinuxAppshotResolvedWindow(e){let t=codexLinuxAppshotFocusedWindowFromReport(e);if(!codexLinuxAppshotOwnOrPortalWindow(t.focusedWindow))return t;let n=[];t.backend===\`gnome-shell-extension\`?n=t.windows.slice().reverse():(t.backend===\`x11\`||t.backend===\`i3\`&&codexLinuxAppshotI3StackingCovers(t.windows)||codexLinuxAppshotX11Session())&&(n=await codexLinuxAppshotX11Stacking());t.focusedWindow=codexLinuxAppshotPreviousExternalWindow(t.windows,n);return t}
function codexLinuxAppshotSelfWindow(e){let t=codexLinuxAppshotFocusedWindowFromReport(e),n=t.focusedWindow;if(!codexLinuxAppshotExactOwnWindow(n))throw Error(\`The current ChatGPT Community window is not the exact focused capture target\`);return{...t,focusedWindow:n,returnWindow:n,selfCapture:!0}}
async function codexLinuxAppshotFocusedWindow(e=!1,t=!1){let n=await codexLinuxAppshotBackendJson([\`windows\`],5000);if(t)return codexLinuxAppshotSelfWindow(n);let r=codexLinuxAppshotFocusedWindowFromReport(n),i=r.windows.find(e=>e?.focused&&codexLinuxAppshotValidReturnWindow(e))??r.windows.find(e=>codexLinuxAppshotValidReturnWindow(e))??null,a=r.backend===\`hyprland\`&&codexLinuxAppshotHyprlandPicker()!=null&&codexLinuxAppshotHyprlandPickerData(r.windows).windowsById.size>0;if(a){if(!e)return{...r,focusedWindow:null,picker:!0,returnWindow:i};if(i==null)throw Error(\`No ChatGPT window available for AppShots restoration\`);r.focusedWindow=await codexLinuxAppshotHyprlandPickWindow(r.windows);return{...r,picker:!0,returnWindow:i}}return{...await codexLinuxAppshotResolvedWindow(n),returnWindow:i}}
async function codexLinuxAppshotFrontmostWindow(){if(process.platform!==\`linux\`)return null;try{let e=await codexLinuxAppshotFocusedWindow();return e.picker?codexLinuxAppshotPickerWindowForRenderer():codexLinuxAppshotWindowForRenderer(e.focusedWindow)}catch{return null}}
function codexLinuxAppshotSend(e,t){try{e(t)}catch{}}
let codexLinuxAppshotCaptureQueue=Promise.resolve();
function codexLinuxAppshotUpdateSink(e,t){let n=e.dup(),r=!1,i=()=>{if(r)return;r=!0;try{n[Symbol.dispose]()}catch{}};t?.addEventListener?.(\`abort\`,i,{once:!0});return a=>{if(r)return;try{Promise.resolve(n(a)).catch(()=>{})}catch{}(a?.type===\`completed\`||a?.type===\`failed\`)&&i()}}
function codexLinuxAppshotStartCapture({origin:e,requestId:t,bundleIdentifier:n,onUpdate:o,signal:s}){if(process.platform!==\`linux\`||o==null||s?.aborted)return null;let r=codexLinuxAppshotUpdateSink(o,s);setTimeout(()=>{let i=()=>codexLinuxAppshotCapture({origin:e,requestId:t,bundleIdentifier:n,emit:r});codexLinuxAppshotCaptureQueue=codexLinuxAppshotCaptureQueue.then(i,i).catch(n=>{codexLinuxAppshotWarn(\`capture-failed\`,{requestId:t,message:n instanceof Error?n.message:String(n)}),codexLinuxAppshotSend(r,{type:\`failed\`,failureReason:\`linux_capture_failed\`})})},0);return{animationDuration:0,transitionSnapshotHeight:140,transitionSpringDampingFraction:1,transitionSpringResponse:0}}
async function codexLinuxAppshotCapture({origin:e,requestId:t,bundleIdentifier:n,emit:r}){let i=await codexLinuxAppshotFocusedWindow(!0,n===\`codex-linux-appshot-self\`),a=i.focusedWindow,o=i.returnWindow,y=i.selfCapture===!0,v=!y&&codexLinuxAppshotManagedCapture(i.backend)&&a!=null,s=!y&&v&&(i.backend===\`hyprland\`||a.focused!==!0),b=i.backend,g=!y&&b===\`gnome-shell-extension\`&&a!=null&&a.focused!==!0,c=null,l=null,u=null,d=!s;try{c=codexLinuxAppshotWindowForRenderer(a);if(c==null)throw Error(\`No selected Linux AppShot window\`);if(g){let[e,t]=await Promise.all([codexLinuxAppshotAccessibilityNodes(a,c.bundleIdentifier),codexLinuxAppshotNativeGnomeCapture(a,o)]);l=codexLinuxAppshotAccessibilityText(a,e.nodes,e.error);a=t.window,c=codexLinuxAppshotWindowForRenderer(a);if(c==null)throw Error(\`Native GNOME AppShot returned no selected window\`);u=t,d=t.focusRestored}else{i=y?i:await codexLinuxAppshotPrepareWindowForCapture(i),a=i.focusedWindow,c=codexLinuxAppshotWindowForRenderer(a);if(c==null)throw Error(\`No selected Linux AppShot window\`);let[e,t]=await Promise.all([codexLinuxAppshotAccessibilityNodes(a,c.bundleIdentifier),codexLinuxAppshotScreenshot(a,i.windows)]);if(t==null||typeof t.dataURL!=\`string\`||t.dataURL.length===0)throw Error(\`Linux AppShot screenshot was empty\`);(v||y)&&await codexLinuxAppshotVerifyCapturedWindow(a,codexLinuxAppshotBoundsKey(a),b),l=codexLinuxAppshotAccessibilityText(a,e.nodes,e.error),u=t}}finally{if(s){if(o==null||!await codexLinuxAppshotRestoreWindow(o,b)){codexLinuxAppshotWarn(\`appshot-restore-focus-failed\`,{windowId:o?.window_id});throw Error(\`Could not verify ChatGPT focus restoration\`)}d=!0}}if(!d)throw Error(\`ChatGPT focus restoration was not verified\`);codexLinuxAppshotSend(r,{type:\`metadata\`,app:{bundleIdentifier:c.bundleIdentifier,name:c.name,windowTitle:c.windowTitle,iconSmallDataURL:null}}),typeof l==\`string\`&&l.length>0&&codexLinuxAppshotSend(r,{type:\`axText\`,text:l}),codexLinuxAppshotSend(r,{type:\`screenshot\`,screenshotDataURL:u.dataURL}),codexLinuxAppshotSend(r,{type:\`completed\`,transitionSnapshotDataURL:u.dataURL})}
async function codexLinuxAppshotAccessibilityNodes(e,t){let n=[],r=new Set,a=o=>{let s=codexLinuxAppshotFirstString(o);s!=null&&!r.has(s)&&(r.add(s),n.push(s))};a(t),a(e?.app_id),a(e?.wm_class),a(e?.title);let o=null;for(let e of n){try{let t=await codexLinuxAppshotBackendJson(e.startsWith(\`-\`)?[\`state\`,\`--\`,e]:[\`state\`,e],10000);if(Array.isArray(t)&&t.length>0)return{nodes:t,candidate:e,error:null}}catch(e){o=e}}return{nodes:[],candidate:null,error:o instanceof Error?o.message:String(o||\`\`)}}
function codexLinuxAppshotWindowScopedNodes(window,nodes){
if(!Array.isArray(nodes)||nodes.length===0)return{nodes,error:null};
// Match the top-level roles in the backend's atspi_tree::is_window_role.
const roles=[\`frame\`,\`window\`,\`dialog\`,\`file chooser\`];
const windows=nodes.filter(node=>node?.depth===1&&roles.includes(node.role));
const title=codexLinuxAppshotFirstString(window?.title);
let matches=title==null?[]:windows.filter(node=>codexLinuxAppshotFirstString(node.name)===title);
if(matches.length===0&&title!=null){
const lowerTitle=title.toLowerCase();
matches=windows.filter(node=>codexLinuxAppshotFirstString(node.name)?.toLowerCase()===lowerTitle);
}
if(matches.length!==1)return{nodes:[],error:\`accessibility tree could not be pinned to the captured window\`};
const [selected]=matches,byIndex=new Map;
for(const node of nodes)if(Number.isSafeInteger(node?.index))byIndex.set(node.index,node);
function inScope(node){
while(node!=null){
if(node===selected)return true;
const parent=byIndex.get(node.parent_index);
if(parent==null||!(parent.depth<node.depth))return false;
node=parent
}
return false
}
return{nodes:nodes.filter(inScope),error:null}
}
function codexLinuxAppshotAccessibilityText(e,t,n){let c=codexLinuxAppshotWindowScopedNodes(e,t);if(c.error!=null)return null;t=c.nodes;let r=codexLinuxAppshotFirstString(e?.app_id,e?.wm_class,\`Linux app\`),i=codexLinuxAppshotFirstString(e?.title,\`\`),a=[\`Linux AppShot accessibility snapshot\`,\`Application: \${r}\`,\`Window: "\${i}"\`,\`\`,\`Elements:\`];if(!Array.isArray(t)||t.length===0){n&&a.push(\`- error text="\${String(n).slice(0,240)}"\`);return a.join(\`\\n\`)}for(let e of t.slice(0,120))a.push(codexLinuxAppshotNodeLine(e));return a.join(\`\\n\`)}
function codexLinuxAppshotNodeLine(e){let t=Number.isFinite(e?.depth)?Math.max(0,Math.min(12,e.depth)):0,n=\`  \`.repeat(t),r=codexLinuxAppshotFirstString(e?.role,\`node\`),i=codexLinuxAppshotFirstString(e?.name),a=codexLinuxAppshotFirstString(e?.text),o=Array.isArray(e?.states)?e.states.filter(Boolean).slice(0,8).join(\`,\`):null,s=e?.bounds?\` bounds=\${Math.round(Number(e.bounds.width)||0)}x\${Math.round(Number(e.bounds.height)||0)}+\${Math.round(Number(e.bounds.x)||0)}+\${Math.round(Number(e.bounds.y)||0)}\`:\`\`;return\`\${n}- \${r}\${i?\` name="\${codexLinuxAppshotCleanText(i,120)}"\`:\`\`}\${a?\` text="\${codexLinuxAppshotCleanText(a,160)}"\`:\`\`}\${s}\${o?\` states=\${o}\`:\`\`}\`}
function codexLinuxAppshotCleanText(e,t){return String(e).replace(/codex-linux-desktop-context:v1:[^\\s"']+/g,\`codex-linux-desktop-context:v1:<redacted>\`).replace(/[\\r\\n\\t]+/g,\` \`).replace(/"/g,\`'\`).trim().slice(0,t)}
function codexLinuxAppshotScreenshotCommands(e){let t=codexLinuxAppshotWindowId(e?.window_id),n=Number.isSafeInteger(t)&&t>0&&(e?.backend===\`x11\`||e?.backend===\`i3\`&&t<4294967296)?[{source:\`imagemagick-window\`,programs:[\`import\`,\`/usr/bin/import\`],args:[\`-window\`,\`0x\${t.toString(16)}\`],output:\`append\`}]:[];return[...n,{source:\`grim\`,programs:[\`grim\`,\`/usr/bin/grim\`],args:[],output:\`append\`},{source:\`spectacle\`,programs:[\`spectacle\`,\`/usr/bin/spectacle\`],args:[\`-b\`,\`-n\`],output:[\`-o\`]},{source:\`gnome-screenshot\`,programs:[\`gnome-screenshot\`,\`/usr/bin/gnome-screenshot\`],args:[],output:[\`-f\`]},{source:\`maim\`,programs:[\`maim\`,\`/usr/bin/maim\`],args:[],output:\`append\`},{source:\`scrot\`,programs:[\`scrot\`,\`/usr/bin/scrot\`],args:[],output:\`append\`},{source:\`imagemagick-import\`,programs:[\`import\`,\`/usr/bin/import\`],args:[\`-window\`,\`root\`],output:\`append\`}]}
async function codexLinuxAppshotScreenshot(e,t){
let n=codexLinuxAppshotRequire(\`node:fs\`),r=codexLinuxAppshotRequire(\`node:os\`),i=codexLinuxAppshotRequire(\`node:path\`),a=codexLinuxAppshotRequire(\`node:child_process\`),o=codexLinuxAppshotRequire(\`electron\`).nativeImage,s=codexLinuxAppshotCropRects(e,t);
if(s.length===0)return codexLinuxAppshotWarn(\`screenshot-crop-missing\`,{hasBounds:e?.bounds!=null}),null;
for(let c of codexLinuxAppshotScreenshotCommands(e))for(let l of c.programs){
let u=null;
try{
u=n.mkdtempSync(i.join(r.tmpdir(),\`codex-appshot-\`)),n.chmodSync(u,448);let d=i.join(u,\`source.png\`),f=i.join(u,\`crop.png\`),p=c.output===\`append\`?[...c.args,d]:[...c.args,...c.output,d];
await codexLinuxAppshotExecFile(a,l,p,{timeout:15000,maxBuffer:8388608});
if(!n.existsSync(d)){codexLinuxAppshotWarn(\`screenshot-output-missing\`,{source:c.source,program:l});continue}
let e=n.statSync(d);if(e.size<=0){codexLinuxAppshotWarn(\`screenshot-output-empty\`,{source:c.source,program:l});continue}
let t=await codexLinuxAppshotCropWithImageMagick({childProcess:a,fs:n,sourcePath:d,tmpPath:f,cropRects:c.source===\`imagemagick-window\`?null:s});
if(t!=null)return{dataURL:t.dataURL,width:t.width,height:t.height,source:\`\${c.source}:imagemagick-window-crop\`};
let h=codexLinuxAppshotCropNativeImage(o,d,c.source===\`imagemagick-window\`?null:s);
if(h!=null)return{dataURL:h.image.toDataURL(),width:h.width,height:h.height,source:\`\${c.source}:feature-window-crop\`}
}catch(e){codexLinuxAppshotWarn(\`screenshot-command-failed\`,{source:c.source,program:l,message:e instanceof Error?e.message:String(e),stderr:typeof e?.codexStderr===\`string\`?e.codexStderr.slice(0,200):\`\`})}
finally{if(u!=null)try{n.rmSync(u,{recursive:true,force:true})}catch{}}
}
return codexLinuxAppshotWarn(\`screenshot-all-commands-failed\`,{commandCount:codexLinuxAppshotScreenshotCommands(e).length}),null
}
function codexLinuxAppshotExecFile(e,t,n,r){return new Promise((i,a)=>{e.execFile(t,n,r,(e,t,n)=>{if(e!=null){e.codexStderr=String(n||\`\`);a(e);return}i({stdout:t,stderr:n})})})}
function codexLinuxAppshotCropNativeImage(e,t,n){let r=e.createFromPath(t),i=r.getSize();if(i.width<=0||i.height<=0)return codexLinuxAppshotWarn(\`screenshot-native-image-empty\`,{}),null;let a=codexLinuxAppshotFirstValidCrop(n,i);if(a==null)return codexLinuxAppshotWarn(\`screenshot-native-crop-invalid\`,{width:i.width,height:i.height,cropCount:n?.length??0}),null;let o=r.crop(a),s=o.getSize();return s.width<=0||s.height<=0?(codexLinuxAppshotWarn(\`screenshot-native-crop-empty\`,a),null):{image:o,width:s.width,height:s.height}}
async function codexLinuxAppshotCropWithImageMagick({childProcess:e,fs:t,sourcePath:n,tmpPath:r,cropRects:i}){try{let a=await codexLinuxAppshotExecFirst(e,[\`identify\`,\`/usr/bin/identify\`],[\`-format\`,\`%w %h\`,n],{timeout:5000,maxBuffer:1024},\`screenshot-identify-failed\`),o=String(a.stdout||\`\`).trim().split(/\\s+/).map(Number),s={width:o[0],height:o[1]},c=codexLinuxAppshotFirstValidCrop(i,s);if(c==null)return codexLinuxAppshotWarn(\`screenshot-identify-crop-invalid\`,{width:s.width,height:s.height,cropCount:i?.length??0}),null;await codexLinuxAppshotExecFirst(e,[\`convert\`,\`/usr/bin/convert\`],[n,\`-crop\`,\`\${c.width}x\${c.height}+\${c.x}+\${c.y}\`,\`+repage\`,r],{timeout:10000,maxBuffer:8388608},\`screenshot-convert-failed\`);if(!t.existsSync(r)||t.statSync(r).size<=0)return codexLinuxAppshotWarn(\`screenshot-convert-output-empty\`,{}),null;return{dataURL:\`data:image/png;base64,\${t.readFileSync(r).toString(\`base64\`)}\`,width:c.width,height:c.height}}catch(e){return codexLinuxAppshotWarn(\`screenshot-imagemagick-crop-failed\`,{message:e instanceof Error?e.message:String(e),stderr:typeof e?.codexStderr===\`string\`?e.codexStderr.slice(0,200):\`\`}),null}}
async function codexLinuxAppshotExecFirst(e,t,n,r,i){let a=null;for(let o of t)try{return await codexLinuxAppshotExecFile(e,o,n,r)}catch(e){a=e;codexLinuxAppshotWarn(i,{program:o,message:e instanceof Error?e.message:String(e),stderr:typeof e?.codexStderr===\`string\`?e.codexStderr.slice(0,200):\`\`})}throw a??Error(\`No command available\`)}
function codexLinuxAppshotWarn(e,t={}){try{console.warn(\`[linux-appshots] \${e}\`,t)}catch{}}
function codexLinuxAppshotCropRects(e,t){let n=e?.bounds;if(n==null)return[];let r=[n.x,n.y,n.width,n.height].map(Number);if(!r.every(Number.isFinite)||r[2]<=0||r[3]<=0)return[];let i=Math.round(r[0]),a=Math.round(r[1]),o=Math.round(r[2]),s=Math.round(r[3]),c=[{x:i,y:a,width:o,height:s}],l=Array.isArray(t)?t:[],u=l.map(e=>Number(e?.bounds?.x)).filter(Number.isFinite),d=l.map(e=>Number(e?.bounds?.y)).filter(Number.isFinite);if(u.length>0||d.length>0){let e=u.length>0?Math.min(...u):0,t=d.length>0?Math.min(...d):0;c.push({x:Math.round(i-e),y:Math.round(a-t),width:o,height:s})}return codexLinuxAppshotUniqueCropRects(c)}
function codexLinuxAppshotUniqueCropRects(e){let t=new Set,n=[];for(let r of e){let e=\`\${r.x}:\${r.y}:\${r.width}:\${r.height}\`;t.has(e)||(t.add(e),n.push(r))}return n}
function codexLinuxAppshotFirstValidCrop(e,t){if(e===null)return codexLinuxAppshotClampCrop({x:0,y:0,width:t.width,height:t.height},t);for(let n of e){let e=codexLinuxAppshotClampCrop(n,t);if(e!=null)return e}return null}
function codexLinuxAppshotClampCrop(e,t){if(!Number.isFinite(t?.width)||!Number.isFinite(t?.height)||t.width<=0||t.height<=0)return null;let n=Math.max(0,e.x),r=Math.max(0,e.y),i=Math.min(e.width,t.width-n),a=Math.min(e.height,t.height-r);return!Number.isFinite(i)||!Number.isFinite(a)||i<=0||a<=0?null:{x:n,y:r,width:i,height:a}}
`;
}

const descriptors = [
  {
    id: "linux-appshots-main-process",
    phase: "main-bundle",
    order: 142,
    apply: applyLinuxAppshotMainProcessPatch,
  },
  {
    id: "linux-appshots-hotkey",
    phase: "main-bundle",
    order: 143,
    apply: applyLinuxAppshotHotkeyPatch,
  },
  {
    id: "linux-appshots-resume-settings",
    phase: "main-bundle",
    order: 144,
    apply: applyLinuxAppshotResumeSettingsPatch,
  },
  {
    id: "linux-appshots-availability",
    phase: "webview-asset",
    order: 1090,
    assetNeedles: ["allowAppshots", "appshot-hotkey-state"],
    assetMatch: matchesLinuxAppshotAvailabilityContract,
    missingDescription: "AppShots availability bundle",
    skipDescription: "Linux AppShots availability patch",
    apply: applyLinuxAppshotAvailabilityPatch,
  },
  {
    id: "linux-appshots-current-window-menu",
    phase: "extracted-app:post-webview",
    order: 1091,
    apply: patchLinuxAppshotCurrentWindowMenuAssets,
    status: (result, warnings) => ({
      status: result?.matched === 1 ? result.changed ? "applied" : "already-applied" : "skipped-optional",
      reason: result?.reason ?? warnings[0] ?? null,
    }),
  },
  {
    id: "linux-appshots-codex-composer",
    phase: "extracted-app:post-webview",
    order: 1092,
    apply: patchLinuxAppshotCodexComposerAssets,
    status: (result, warnings) => ({
      status: result?.matched === 1 ? result.changed ? "applied" : "already-applied" : "skipped-optional",
      reason: result?.reason ?? warnings[0] ?? null,
    }),
  },
  {
    id: "linux-appshots-settings",
    phase: "extracted-app:post-webview",
    order: 1093,
    apply(extractedDir) {
      const result = patchAppshotSettingsAssets(appshotAssetPaths(extractedDir));
      recordStrategy("linux-appshots-settings", result.matched === 1 ? result.changed ? "upstream" : "already-applied" : "none");
      return result;
    },
    status: (result, warnings) => ({
      status: result?.matched === 1 ? result.changed ? "applied" : "already-applied" : "skipped-optional",
      reason: result?.reason ?? warnings[0] ?? null,
    }),
  },
];

module.exports = {
  applyLinuxAppshotAvailabilityPatch,
  applyLinuxAppshotCodexComposerPatch,
  applyLinuxAppshotCurrentWindowMenuPatch,
  patchLinuxAppshotCodexComposerAssets,
  patchLinuxAppshotCurrentWindowMenuAssets,
  applyLinuxAppshotHotkeyPatch,
  applyLinuxAppshotResumeSettingsPatch,
  applyLinuxAppshotMainProcessPatch,
  matchesLinuxAppshotAvailabilityContract,
  matchesLinuxAppshotCodexComposerContract,
  matchesLinuxAppshotCurrentWindowMenuContract,
  matchesLinuxAppshotHotkeyContract,
  matchesLinuxAppshotMainProcessContract,
  descriptors,
};
