"use strict";

const { findMatchingBrace } = require("./minified-js.js");

const ID = "[A-Za-z_$][\\w$]*";
const DESCRIPTION = 'description:"Read the current app terminal output';
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Resolve the terminal definition and name only from the actual export object.
// A handler inside that object may contain nested properties with the same value.
function findRspackTerminalExports(module) {
  const [, exportsParam, requireParam] = module.params;
  if (!exportsParam || !requireParam) return null;
  // The name binding must be declared once and assigned nowhere else: a second
  // binding or a later reassignment of the same literal makes the published
  // name ambiguous, and a declaration list can hold more than one of them.
  const names = [...module.body.matchAll(/let ([A-Za-z_$][\w$]*)="read_thread_terminal"/g)];
  const assignments = [...module.body.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)="read_thread_terminal"/g)];
  if (names.length !== 1 || assignments.length !== 1 || names[0][1] !== assignments[0][1]) return null;
  const name = names[0][1];
  const exportCalls = [...module.body.matchAll(new RegExp(
    `(?<![\\w$.])${escape(requireParam)}\\.d\\(${escape(exportsParam)},\\{\\},\\{`, "g",
  ))];
  if (exportCalls.length !== 1) return null;
  const open = exportCalls[0].index + exportCalls[0][0].length - 1;
  const close = findMatchingBrace(module.body, open);
  if (close < 0) return null;
  const object = module.body.slice(open, close + 1);
  const topLevel = (index) => index > 0 &&
    findMatchingBrace(`${object.slice(0, index)}}`, 0) === index;
  // The definition is either written inline in the export object, or built
  // once in a local binding that the export object re-exports by name. Both
  // shapes resolve through the same name binding and description, and either
  // shape must resolve to exactly one exported definition.
  const inlineSchemas = [...object.matchAll(new RegExp(
    `(${ID}):\\{name:${escape(name)},${DESCRIPTION}`, "g",
  ))].filter((match) => topLevel(match.index));
  const boundSchemas = [...object.matchAll(new RegExp(
    `(?:\\{|,)(${ID}):(${ID})(?=[,}])`, "g",
  ))].filter((match) => topLevel(match.index + 1) && match[2] !== name)
    .filter((match) => [...module.body.matchAll(new RegExp(
      `(?<![\\w$.])${escape(match[2])}=(?:${ID}(?:\\.${ID})*\\()?\\{name:${escape(name)},${DESCRIPTION}`, "g",
    ))].length === 1);
  const schemas = [...inlineSchemas, ...boundSchemas];
  const exportedNames = [...object.matchAll(new RegExp(
    `(?:\\{|,)(${ID}):${escape(name)}(?=[,}])`, "g",
  ))].filter((match) => match[1] !== "name" && topLevel(match.index + 1));
  if (schemas.length !== 1 || exportedNames.length !== 1) return null;
  return { schemaExport: schemas[0][1], nameExport: exportedNames[0][1] };
}

module.exports = { findRspackTerminalExports };
