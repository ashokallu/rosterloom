"use strict";

const fs = require("node:fs");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { createAppshotSettings } = require("./settings-ui.js");

const MARKER = "/*codexLinuxAppshotSettings*/";
const ROUTE = /appshots:([\w$]+)\.([\w$]+)\(async\(\)=>\(\)=>null\)/g;
const IDENT = "[A-Za-z_$][\\w$]*";

function bindings(module) {
  const loader = module.params[2];
  if (!loader) return [];
  const escaped = loader.replace(/[$]/g, "\\$");
  return [...module.body.matchAll(new RegExp(`(?:var |let |,)(${IDENT})=${escaped}\\("([^"]+)"\\)`, "g"))];
}

function runtimeModules(routeModules, serviceModules) {
  const react = new Set(), jsx = new Set(), services = new Set();
  for (const module of routeModules) {
    if (!module.body.includes(".useState") || !module.body.includes(".jsx")) continue;
    for (const [, alias, id] of bindings(module)) {
      const name = alias.replace(/[$]/g, "\\$");
      if (new RegExp(`\\(0,${name}\\.useState\\)`).test(module.body)) react.add(id);
      if (new RegExp(`\\(0,${name}\\.jsx(?:s)?\\)`).test(module.body)) jsx.add(id);
    }
  }
  for (const module of serviceModules) {
    if (!module.body.includes("appshot-hotkey-state") || !module.body.includes(".appServices.appshot") ||
        !module.body.includes("configuredHotkey") || !module.body.includes(".getState()")) continue;
    for (const [, alias, id] of bindings(module)) {
      const name = alias.replace(/[$]/g, "\\$");
      if (new RegExp(`\\b${name}\\.appServices\\.appshot\\b`).test(module.body)) services.add(id);
    }
  }
  return react.size === 1 && jsx.size === 1 && services.size === 1 ?
    { react: [...react][0], jsx: [...jsx][0], services: [...services][0] } : null;
}

function patchAppshotSettingsAssets(paths) {
  const routes = [], services = [];
  for (const file of paths) {
    const source = fs.readFileSync(file, "utf8");
    if (source.includes("appshots:") && (source.includes("settings") || source.includes(MARKER))) {
      const current = [...source.matchAll(ROUTE)];
      const patched = source.split(MARKER).length - 1;
      if (current.length || patched) routes.push({ file, source, current, patched });
    }
    if (source.includes("appshot-hotkey-state") && source.includes(".appServices.appshot")) services.push(source);
  }
  if (routes.length !== 1 || services.length !== 1) return { matched: 0, changed: 0, reason: "Appshots settings owners unavailable or ambiguous" };
  const route = routes[0];
  if (route.patched === 1 && route.current.length === 0 &&
      route.source.includes(`(${createAppshotSettings.toString()})(`) && javascriptSourceParses(route.source))
    return { matched: 1, changed: 0 };
  if (route.patched || route.current.length !== 1) return { matched: 0, changed: 0, reason: "Appshots settings route changed" };
  const routeModules = rspackModules(route.source), serviceModules = rspackModules(services[0]);
  const owners = routeModules.filter(module => module.body.includes(route.current[0][0]));
  const ids = runtimeModules(routeModules, serviceModules);
  if (owners.length !== 1 || !owners[0].params[2] || !ids) return { matched: 0, changed: 0, reason: "Appshots settings dependencies unavailable or ambiguous" };
  const loader = owners[0].params[2], [, lazy, method] = route.current[0];
  const replacement = `appshots:${lazy}.${method}(async()=>(${createAppshotSettings.toString()})(${loader}(${JSON.stringify(ids.react)}),${loader}(${JSON.stringify(ids.jsx)}),${loader}(${JSON.stringify(ids.services)}).appServices?.appshot)${MARKER})`;
  const patched = route.source.replace(ROUTE, () => replacement);
  if (!javascriptSourceParses(patched)) return { matched: 0, changed: 0, reason: "Appshots settings syntax invalid" };
  fs.writeFileSync(route.file, patched, "utf8");
  return { matched: 1, changed: 1 };
}

module.exports = { patchAppshotSettingsAssets };
