"use strict";

const { codeTokens } = require("./minified-js.js");

// Minified names repeat across sibling and nested functions, so matching text
// that declares a name does not prove which declaration a use reaches. This
// resolves one name to its declaration inside one module factory or function.
// It is not a full parser: syntax it misreads can only add declarations or
// writes, and callers require exactly one expected declaration.

const DECLARATORS = new Set(["let", "const", "var"]);
const BLOCK_HEADERS = new Set(["if", "for", "while", "with", "switch", "catch", "await"]);
const CLOSING = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
const ASSIGNMENT = /^(?:(?:[-+*/%&|^]|\*\*|&&|\|\||\?\?|<<|>>>?)?=(?![=>])|\+\+|--)/;

function lexicalScope(source, open, params = []) {
  const tokens = codeTokens(source, open);
  if (tokens == null) return null;
  const last = tokens.length - 1;
  const is = (i, text) => tokens[i]?.kind === "punct" && tokens[i].text === text;
  const isWord = (i, text) => tokens[i]?.kind === "word" && !tokens[i].property &&
    (text == null || tokens[i].text === text);
  const isArrow = i => is(i, "=") && is(i + 1, ">") && tokens[i].end === tokens[i + 1].start;
  const isAssigned = i => i <= last && ASSIGNMENT.test(source.slice(tokens[i].start, tokens[i].start + 5));

  // Matching brackets, and the bracket that directly encloses each token.
  const pair = [], parent = [], stack = [];
  for (let i = 0; i <= last; i += 1) {
    if ([...CLOSING.values()].some(text => is(i, text))) {
      const from = stack.pop();
      if (from == null || CLOSING.get(tokens[from].text) !== tokens[i].text) return null;
      pair[from] = i;
      pair[i] = from;
    }
    parent[i] = stack.at(-1) ?? null;
    if (tokens[i].kind === "punct" && CLOSING.has(tokens[i].text)) stack.push(i);
  }

  const root = { from: 0, to: last, isFunction: true, names: new Map() };
  const scopes = [root];
  const declarations = [];
  const addScope = (from, to, isFunction) => {
    const scope = { from, to, isFunction, names: new Map() };
    scopes.push(scope);
    return scope;
  };
  // The first token after an expression: a separator or an enclosing bracket.
  const expressionEnd = (i, separators) => {
    while (i <= last && !separators.some(text => is(i, text)) && !(pair[i] < i)) {
      i = (pair[i] ?? i) + 1;
    }
    return i;
  };
  // Declares every name of a binding target and returns the token after it.
  const bindTarget = (i, declare) => {
    while (is(i, ".")) i += 1;
    if (isWord(i)) {
      declare(i);
      return i + 1;
    }
    if (!is(i, "{") && !is(i, "[")) return i;
    const object = is(i, "{"), close = pair[i];
    for (let at = i + 1; at < close;) {
      const keyEnd = is(at, "[") ? pair[at] + 1 : at + 1;
      const next = bindTarget(object && is(keyEnd, ":") ? keyEnd + 1 : at, declare);
      at = expressionEnd(next, [","]) + 1;
    }
    return close + 1;
  };
  const bindList = (from, to, declare) => {
    for (let at = from; at < to;) at = expressionEnd(bindTarget(at, declare), [","]) + 1;
  };
  const inScope = scope => token => declarations.push({ token, scope });
  const startsStatement = i => {
    const previous = isWord(i - 1, "async") ? i - 2 : i - 1;
    return is(previous, "{") || is(previous, "}") || is(previous, ";") ||
      /[\r\n]/.test(source.slice(tokens[previous].end, tokens[previous + 1].start));
  };

  for (const name of params) if (name) root.names.set(name, [0]);
  for (let i = 1; i < last; i += 1) {
    if (isArrow(i)) {
      const from = is(i - 1, ")") ? pair[i - 1] : i - 1;
      const to = is(i + 2, "{") ? pair[i + 2] : expressionEnd(i + 2, [",", ";"]) - 1;
      const declare = inScope(addScope(from, to, true));
      if (from === i - 1) declare(from);
      else bindList(from + 1, i - 1, declare);
    } else if ((isWord(i, "for") || isWord(i, "catch")) && (is(i + 1, "(") || isWord(i + 1, "await"))) {
      const header = is(i + 1, "(") ? i + 1 : i + 2, close = pair[header];
      const to = is(close + 1, "{") ? pair[close + 1] : expressionEnd(close + 1, [";"]);
      const scope = addScope(header, to, false);
      if (isWord(i, "catch")) bindList(header + 1, close, inScope(scope));
    } else if (is(i, "{") && !(is(i - 1, ">") && isArrow(i - 2))) {
      const header = is(i - 1, ")") ? pair[i - 1] : null;
      if (header == null || BLOCK_HEADERS.has(tokens[header - 1]?.text)) {
        addScope(i, pair[i], false);
        continue;
      }
      const scope = addScope(header, pair[i], true);
      bindList(header + 1, i - 1, inScope(scope));
      const keyword = [header - 2, header - 3].find(at => isWord(at, "function"));
      if (keyword != null && isWord(header - 1) && (keyword === header - 2 || is(header - 2, "*"))) {
        declarations.push(startsStatement(keyword)
          ? { token: header - 1, from: keyword } : { token: header - 1, scope });
      }
    } else if (isWord(i, "class") && isWord(i + 1) && !isWord(i + 1, "extends")) {
      declarations.push({ token: i + 1, from: i });
    } else if (isWord(i) && DECLARATORS.has(tokens[i].text) &&
        (isWord(i + 1) || is(i + 1, "{") || is(i + 1, "["))) {
      const hoisted = isWord(i, "var");
      for (let at = i + 1; ;) {
        at = bindTarget(at, token => declarations.push({ token, from: i, hoisted }));
        if (is(at, "=")) at = expressionEnd(at + 1, [",", ";"]);
        if (!is(at, ",")) break;
        at += 1;
      }
    }
  }

  const enclosing = i => scopes.filter(scope => scope.from <= i && i <= scope.to)
    .sort((a, b) => b.from - a.from || a.to - b.to);
  const declared = new Set();
  for (const { token, scope, from, hoisted } of declarations) {
    const owner = scope ?? enclosing(from).find(candidate => !hoisted || candidate.isFunction);
    const { text } = tokens[token];
    owner.names.set(text, [...owner.names.get(text) ?? [], token]);
    declared.add(token);
  }
  const owner = (name, i) => enclosing(i).find(scope => scope.names.has(name));
  const isWritten = i => {
    if (declared.has(i)) return false;
    if (isAssigned(i + 1)) return true;
    if (["+", "-"].some(text => is(i - 1, text) && is(i - 2, text))) return true;
    if (is(i - 1, "(") && isWord(i - 2, "for") && (isWord(i + 1, "of") || isWord(i + 1, "in"))) return true;
    // A name inside a destructuring assignment's target.
    for (let at = parent[i]; at != null && !is(at, "("); at = parent[at]) {
      if (is(pair[at] + 1, "=") && isAssigned(pair[at] + 1)) return true;
    }
    return false;
  };
  const tokenAt = offset => tokens.findLastIndex(token => token.start <= offset);

  // Every declaration and later write of the binding that `name` reaches at
  // `offset`. A factory parameter's declaration is the factory's open brace.
  function binding(name, offset) {
    const use = tokenAt(offset);
    const scope = use < 0 ? null : owner(name, use);
    if (scope == null) return null;
    const writes = [];
    for (let i = scope.from; i <= scope.to; i += 1) {
      if (isWord(i, name) && isWritten(i) && owner(name, i) === scope) writes.push(tokens[i].start);
    }
    return { declarations: scope.names.get(name).map(token => tokens[token].start), writes };
  }

  // The one declaration a never-reassigned name reaches, otherwise null.
  function declaration(name, offset) {
    const found = binding(name, offset);
    return found?.declarations.length === 1 && found.writes.length === 0 ? found.declarations[0] : null;
  }

  // The module id a namespace alias is imported from, otherwise null.
  function importedModule(alias, offset) {
    const at = declaration(alias, offset);
    const requireName = params[2];
    if (at == null || !requireName) return null;
    const call = source.slice(at + alias.length).match(/^=([A-Za-z_$][\w$]*)\(("[^"\\]+"|\d+)\)(?=[,;])/);
    if (call?.[1] !== requireName || declaration(requireName, at + alias.length + 1) !== open) return null;
    return String(JSON.parse(call[2]));
  }

  return { binding, declaration, importedModule };
}

module.exports = { lexicalScope };
