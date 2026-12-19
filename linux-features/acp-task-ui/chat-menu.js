"use strict";

const { braceDepthAt, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const ID = "[A-Za-z_$][\\w$]*";

// Mark only the thread menu's onBeforeOpen callback. The shared action-menu
// repair below must leave other menus' refresh semantics untouched.
const THREAD_REFRESH_MARKER = "codexLinuxThreadMenuRefreshOptInV1";
const THREAD_REFRESH_FLAG = "__codexLinuxKeepMenuItems";
const THREAD_REFRESH_CALLBACK = /onBeforeOpen:(\(\)=>\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}),shortcuts:([A-Za-z_$][\w$]*),trigger:"click"/g;

// Find the innermost function body that declares at `declaration` and still
// encloses `use`. Brace depth is tokenized, so closed sibling scopes never count.
function enclosingFunctionBody(source, declaration, use) {
  for (let open = source.lastIndexOf("{", declaration - 1); open > 0; open = source.lastIndexOf("{", open - 1)) {
    if (braceDepthAt(source, open, declaration) !== 1) continue;
    if (!/(?:\)|=>)$/.test(source.slice(open - 2, open)) || braceDepthAt(source, open, use) < 1) return null;
    const close = findMatchingBrace(source, open);
    return close < 0 ? null : source.slice(open, close + 1);
  }
  return null;
}

// True only when `local` is bound once in `body`, by its `let`. Any other
// declaration, assignment or parameter of that name makes ownership unprovable.
function boundOnlyOnce(body, local) {
  const name = `(?<![\\w$.])${local.replaceAll("$", "\\$")}(?![\\w$])`;
  const count = pattern => [...body.matchAll(new RegExp(pattern, "g"))].length;
  return count(`${name}\\s*=(?![=>])`) === 1 &&
    count(`\\b(?:let|const|var|function|class)\\s+${name}`) === 1 &&
    count(`\\b(?:let|const|var)\\s[^;{}()=]*,\\s*${name}\\s*(?=[,;])`) === 0 &&
    count(`${name}\\s*(?:\\+\\+|--|(?:[-+*/%^]|\\*\\*|<<|>>>?|&&?|\\|\\|?|\\?\\?)=(?!=))`) === 0 &&
    count(`(?:\\+\\+|--)\\s*${name}`) === 0 &&
    count(`[\\[{][^\\[\\]{}()]*${name}[^\\[\\]{}()]*[\\]}]\\s*=(?![=>])`) === 0 &&
    count(`${name}\\s*=>`) === 0 &&
    count(`(?<!\\b(?:if|while|switch))\\([^()]*${name}[^()]*\\)\\s*(?:=>|\\{)`) === 0 &&
    count(`[(,]\\s*${name}\\s*\\)\\s*(?:=>|\\{)`) === 0;
}

// The thread menu memoizes its shortcut map into a temporary, binds one local to
// it, and reads that local in the same function. All three links must hold.
function readsThreadShortcuts(source, match) {
  const name = value => value.replaceAll("$", "\\$");
  const declarations = [...source.slice(0, match.index)
    .matchAll(new RegExp(`(?<=[;{}])let ${name(match[2])}=(${ID})(?=[,;])`, "g"))];
  const owners = declarations.flatMap(declaration => {
    const temporary = name(declaration[1]);
    const memo = new RegExp(`\\(${temporary}=\\{"archive-thread":[^{}]{0,600}"copy-working-directory":[^{}]{0,300}\\}` +
      `(?:,${ID}\\[\\d+\\]=${ID})*,(${ID})\\[(\\d+)\\]=${temporary}\\):${temporary}=\\1\\[\\2\\];$`);
    if (!memo.test(source.slice(Math.max(0, declaration.index - 2000), declaration.index))) return [];
    const body = enclosingFunctionBody(source, declaration.index, match.index);
    return body === null ? [] : [body];
  });
  return owners.length === 1 && boundOnlyOnce(owners[0], match[2]);
}

function threadRefreshMatches(source) {
  if (typeof source !== "string") return [];
  return [...source.matchAll(THREAD_REFRESH_CALLBACK)].filter(match => readsThreadShortcuts(source, match));
}

function matchesThreadMenuRefreshOptIn(source) {
  if (typeof source !== "string") return false;
  return source.includes(THREAD_REFRESH_MARKER) || threadRefreshMatches(source).length === 1;
}

function applyThreadMenuRefreshOptIn(source) {
  if (typeof source !== "string" || source.includes(THREAD_REFRESH_MARKER)) return source;
  const matches = threadRefreshMatches(source);
  if (matches.length !== 1) return source;
  const match = matches[0];
  const start = match.index + "onBeforeOpen:".length;
  return source.slice(0, start) + `/*${THREAD_REFRESH_MARKER}*/Object.assign(${match[1]},{${THREAD_REFRESH_FLAG}:!0})` +
    source.slice(start + match[1].length);
}

// Shared action-menu refresh. When an action menu's onBeforeOpen returns a
// promise, the menu runs its item pass a second time once that promise
// settles. For menus without a loadingMessage that pass first clears the
// list to [], which unmounts any open submenu (Open in, Copy) until the
// refreshed items arrive. A refresh pass that starts while items are already
// shown keeps them until the new list is ready only when the thread menu opts
// in above. The first open and all other menus remain unchanged.
const REFRESH_MARKER = "codexLinuxMenuRefreshKeepsItemsV1";
const REFRESH_PARAM = "codexLinuxRefresh";
const REFRESH_EMPTY_ANCHOR = '"context-menu-loading"';
const REFRESH_PASS_HEAD = /([A-Za-z_$][\w$]*)=\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>\{if\(\2\.signal\.aborted\)return\[\];let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\?\5\(\):([A-Za-z_$][\w$]*)\?\?\[\];if\("then"in \4&&"function"==typeof \4\.then\)\{/g;
const REFRESH_EMPTY_CLEAR = /([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\?\?\(null==([A-Za-z_$][\w$]*)\?\[\]:\[\{id:"context-menu-loading",message:\4,enabled:!1\}\]\),([A-Za-z_$][\w$]*)\.formatMessage\)\)/g;
// The items shown in a DOM menu: the pass keeps them only while they exist and the menu is not native.
const REFRESH_SHOWN = /let ([A-Za-z_$][\w$]*)=!([A-Za-z_$][\w$]*)&&null!=([A-Za-z_$][\w$]*)&&\3\.length>0\?\3:void 0;/g;
const REFRESH_CALL = /Promise\.resolve\(([A-Za-z_$][\w$]*)\)\.then\(\(\)=>([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\)\.catch\(t=>([A-Za-z_$][\w$]*)\(\3,t\)\)/g;
const RETAINABLE_PASS = new RegExp([
  "(?<pass>[\\w$]+)=\\((?<request>[\\w$]+),(?<retain>[\\w$]+)\\)=>\\{",
  "if\\(\\k<request>\\.signal\\.aborted\\)return\\[\\];",
  "let (?<result>[\\w$]+)=[\\w$]+\\?[\\w$]+\\(\\):(?<items>[\\w$]+)\\?\\?\\[\\];",
  "if\\([\\w$]+\\.[\\w$]+\\(\\k<result>\\)\\)\\{",
  "if\\(void 0!==\\k<retain>&&\\k<retain>\\)return Promise\\.resolve\\(\\k<result>\\)",
  "\\.then\\([\\w$]+=>[\\w$]+\\([\\w$]+,\\k<request>\\)\\);",
  "let [\\w$]+=!(?<native>[\\w$]+)&&null!=\\k<items>&&\\k<items>\\.length>0\\?\\k<items>:void 0;",
].join(""), "g");
const RETAINABLE_REFRESH = /(?<pending>[\w$]+)=(?<callback>[\w$]+)\?\.\(\);return null!=\k<pending>&&Promise\.resolve\(\k<pending>\)\.then\(\(\)=>(?<alias>[\w$]+)\((?<request>[\w$]+),(?<retain>[\w$]+)\)\)/g;

function retainableRefreshContract(source) {
  const passes = [...source.matchAll(RETAINABLE_PASS)];
  if (passes.length !== 1) return null;
  const [pass] = passes;
  const prefix = source.slice(Math.max(0, pass.index - 5000), pass.index);
  const refreshes = [...source.matchAll(RETAINABLE_REFRESH)];
  if (refreshes.length !== 2 ||
      !prefix.includes(`onBeforeOpen:${refreshes[0].groups.callback}}=`)) return null;
  const { alias, callback, request, retain } = refreshes[0].groups;
  if (refreshes.some(match => match.index <= pass.index ||
      match.groups.alias !== alias || match.groups.callback !== callback ||
      match.groups.request !== request || match.groups.retain !== retain) ||
      refreshes[1].index - refreshes[0].index > 400) return null;
  const menu = source.slice(pass.index, refreshes[0].index);
  if (!menu.includes(`let ${alias}=${pass.groups.pass};`) ||
      !menu.includes(`${alias}(${request},${retain})`)) return null;
  return { refreshes, alias, callback, request, retain, native: pass.groups.native, items: pass.groups.items };
}

function beforeOpenAlias(source, head) {
  const start = source.lastIndexOf("function", head.index);
  if (start < 0) return null;
  const owners = [...source.slice(start, head.index).matchAll(/onBeforeOpen:([A-Za-z_$][\w$]*)\}\s*=/g)];
  return owners.length === 1 ? owners[0][1] : null;
}

function matchesMenuRefreshAnchors(source) {
  if (typeof source !== "string") return false;
  if (source.includes(REFRESH_MARKER)) return true;
  if (!source.includes(REFRESH_EMPTY_ANCHOR)) return false;
  if (retainableRefreshContract(source)) return true;
  const heads = [...source.matchAll(REFRESH_PASS_HEAD)];
  return heads.length === 1 && beforeOpenAlias(source, heads[0]) !== null
    && [...source.matchAll(REFRESH_EMPTY_CLEAR)].length === 1
    && [...source.matchAll(REFRESH_SHOWN)].length === 1
    && [...source.matchAll(REFRESH_CALL)].length === 2;
}

function applyMenuRefreshKeepsItemsPatch(source) {
  if (typeof source !== "string" || source.includes(REFRESH_MARKER)) return source;
  if (!source.includes(REFRESH_EMPTY_ANCHOR)) return source;
  const native = retainableRefreshContract(source);
  if (native) {
    const { refreshes, alias, callback, request, retain, native: nativeMenu, items } = native;
    const flag = `${retain}||(!${nativeMenu}&&null!=${items}&&${items}.length>0&&${callback}?.${THREAD_REFRESH_FLAG}===!0)`;
    let patched = source;
    for (const match of refreshes.slice().reverse()) {
      const call = `${alias}(${request},${retain})`;
      const marker = match === refreshes[0] ? `/*${REFRESH_MARKER}*/` : "";
      const next = match[0].replace(call, () => `${marker}${alias}(${request},${flag})`);
      patched = patched.slice(0, match.index) + next + patched.slice(match.index + match[0].length);
    }
    return patched;
  }
  const heads = [...source.matchAll(REFRESH_PASS_HEAD)];
  const clears = [...source.matchAll(REFRESH_EMPTY_CLEAR)];
  const calls = [...source.matchAll(REFRESH_CALL)];
  const shown = [...source.matchAll(REFRESH_SHOWN)];
  if (heads.length !== 1 || clears.length !== 1 || calls.length !== 2 || shown.length !== 1) return source;
  const [head] = heads, [shownMatch] = shown;
  const beforeOpen = beforeOpenAlias(source, head);
  if (beforeOpen === null) return source;
  const [clear] = clears;
  const [firstCall, secondCall] = calls;
  // The clear must sit inside the same item pass, shortly after its head.
  if (clear.index < head.index || clear.index - head.index > 600) return source;
  // Both refresh calls must belong to the closure that aliases this pass.
  const alias = firstCall[2];
  if (secondCall[2] !== alias || secondCall.index - firstCall.index > 400) return source;
  if (!source.includes(`${alias}=${head[1]};`)) return source;
  const edits = [
    {
      start: head.index,
      end: head.index + head[0].length,
      text: `${head[1]}=(${head[2]},${head[3]},${REFRESH_PARAM})=>{/*${REFRESH_MARKER}*/if(${head[2]}.signal.aborted)return[];let ${head[4]}=${head[5]}?${head[5]}():${head[6]}??[];if("then"in ${head[4]}&&"function"==typeof ${head[4]}.then){`,
    },
    {
      start: clear.index,
      end: clear.index + clear[0].length,
      // A refresh keeps the items already shown. Native menus keep their upstream behaviour.
      // A DOM menu with nothing shown clears as upstream, so a first open still shows its
      // loading placeholder.
      text: `(${REFRESH_PARAM}&&(${shownMatch[2]}||(null!=${shownMatch[3]}&&${shownMatch[3]}.length>0)))||${clear[1]}(${clear[2]}(${clear[3]}??(null==${clear[4]}?[]:[{id:"context-menu-loading",message:${clear[4]},enabled:!1}]),${clear[5]}.formatMessage))`,
    },
    ...calls.map(call => ({
      start: call.index,
      end: call.index + call[0].length,
      text: `Promise.resolve(${call[1]}).then(()=>${call[2]}(${call[3]},${call[4]},!!(${beforeOpen}&&${beforeOpen}.${THREAD_REFRESH_FLAG}))).catch(t=>${call[5]}(${call[3]},t))`,
    })),
  ];
  let out = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

// A programmatic focus change can close the Copy submenu while its trigger or
// content is still hovered. Keep that specific submenu open until the pointer
// leaves; Escape and outside clicks continue through the upstream handlers.
const COPY_HOVER_MARKER = "codexLinuxCopyHoverV1";
const COPY_HOVER_ATTRIBUTE = "data-codex-copy-hover";
// Upstream 26.1120 added the `onContentKeyDownCapture` prop to the submenu
// item, so `defaultOpen` is no longer the first prop of the element. Accept a
// bounded run of sibling props before it, keeping the
// `defaultOpen:<id>.id===<id>,label:` comparison as the identifying anchor.
const COPY_ITEM = /\(0,[\w$]+\.jsx\)\([\w$]+\.[\w$]+\.FlyoutSubmenuItem,\{[^{}]{0,200}?defaultOpen:([\w$]+)\.id===[\w$]+,label:/g;
const COPY_TRIGGER = /onPointerEnter:([\w$]+),onPointerMove:\1,onPointerLeave:([\w$]+)=>\{([\w$]+)\(\),([\w$]+)&&\2\.preventDefault\(\)\}/g;
// Official 26.1215+ (React Compiler) hoists the onPointerLeave arrow into a
// memo-cached local variable assigned just above the trigger element.
const COPY_TRIGGER_HOISTED = /onPointerEnter:([\w$]+),onPointerMove:\1,onPointerLeave:([\w$]+)(?=,onKeyDown:)/g;
const COPY_CONTENT = /onInteractOutside:([\w$]+),onEscapeKeyDown:/g;
const COPY_REF = /let [\w$]+=[\w$]+,([\w$]+)=[\w$]+\.P\(([\w$]+),([\w$]+)\);return/g;
const COPY_FUNCTION = /function\s+([\w$]+)\(([\w$]+)\)\{/g;

function applyCopyHoverPatch(source) {
  if (typeof source !== "string" || source.includes(COPY_HOVER_MARKER)) return source;
  const items = [...source.matchAll(COPY_ITEM)];
  const inlineTriggers = [...source.matchAll(COPY_TRIGGER)];
  const hoistedTriggers = inlineTriggers.length === 0 ? [...source.matchAll(COPY_TRIGGER_HOISTED)] : [];
  if (items.length !== 1 || inlineTriggers.length + hoistedTriggers.length !== 1) return source;
  const isHoisted = hoistedTriggers.length === 1;
  const trigger = isHoisted ? hoistedTriggers[0] : inlineTriggers[0];
  const contents = [...source.matchAll(COPY_CONTENT)].filter(match =>
    match.index > trigger.index && match.index - trigger.index < 5000);
  if (contents.length !== 1) return source;
  const beforeStart = Math.max(0, trigger.index - 7000);
  const beforeTrigger = source.slice(beforeStart, trigger.index);
  const refs = [...beforeTrigger.matchAll(COPY_REF)];
  const functions = [...beforeTrigger.matchAll(COPY_FUNCTION)];
  if (refs.length !== 1 || functions.some(match => match.index > refs[0].index)) return source;
  const owner = functions.filter(match => match.index < refs[0].index).at(-1);
  if (!owner) return source;
  if (isHoisted) {
    const leaveName = trigger[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ownerBody = beforeTrigger.slice(owner.index);
    const leaveDefs = [...ownerBody.matchAll(new RegExp(
      `(?<![\\w$.])${leaveName}=([\\w$]+)=>\\{([\\w$]+)\\(\\),([\\w$]+)&&\\1\\.preventDefault\\(\\)\\}`,
      "g",
    ))];
    if (leaveDefs.length !== 1) return source;
  }
  const triggerRef = refs[0][3], content = contents[0];
  const hover = `"${COPY_HOVER_ATTRIBUTE}"`;
  const onEnter = `codexPointerEvent=>{if(codexPointerEvent.pointerType==="mouse")codexPointerEvent.currentTarget.setAttribute(${hover},"");${trigger[1]}(codexPointerEvent)}`;
  const onLeave = isHoisted
    ? `codexPointerEvent=>{codexPointerEvent.currentTarget.removeAttribute(${hover});return ${trigger[2]}(codexPointerEvent)}`
    : `${trigger[2]}=>{${trigger[2]}.currentTarget.removeAttribute(${hover}),${trigger[3]}(),${trigger[4]}&&${trigger[2]}.preventDefault()}`;
  const focusGuard = `onPointerEnter:codexPointerEvent=>{if(codexPointerEvent.pointerType==="mouse")codexPointerEvent.currentTarget.setAttribute(${hover},"")},` +
    `onPointerLeave:codexPointerEvent=>{codexPointerEvent.currentTarget.removeAttribute(${hover})},` +
    `onFocusOutside:codexFocusEvent=>{/*${COPY_HOVER_MARKER}*/let codexTrigger=${triggerRef}.current,` +
    `codexContent=codexTrigger?.ownerDocument.getElementById(codexTrigger.getAttribute("aria-controls")||"");` +
    `if(codexTrigger?.hasAttribute(${hover})||codexContent?.hasAttribute(${hover}))codexFocusEvent.preventDefault()},`;
  const edits = [
    { start: trigger.index, end: trigger.index + trigger[0].length,
      text: `onPointerEnter:${onEnter},onPointerMove:${trigger[1]},onPointerLeave:${onLeave},` +
        `onBlur:codexBlurEvent=>{let codexNode=codexBlurEvent.currentTarget;if(!codexNode.matches?.(":hover"))codexNode.removeAttribute(${hover})}` },
    { start: content.index, end: content.index, text: focusGuard },
  ];
  let result = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

function matchesCopyHoverAnchors(source) {
  return typeof source === "string" &&
    (source.includes(COPY_HOVER_MARKER) || applyCopyHoverPatch(source) !== source);
}

module.exports = {
  REFRESH_MARKER,
  THREAD_REFRESH_MARKER,
  matchesThreadMenuRefreshOptIn,
  applyThreadMenuRefreshOptIn,
  matchesMenuRefreshAnchors,
  applyMenuRefreshKeepsItemsPatch,
  COPY_HOVER_MARKER,
  COPY_HOVER_ATTRIBUTE,
  applyCopyHoverPatch,
  matchesCopyHoverAnchors,
};
