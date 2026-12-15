"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { applyCopyHoverPatch, COPY_HOVER_ATTRIBUTE, COPY_HOVER_MARKER } = require("./chat-menu.js");
const { descriptors } = require("./patch.js");
const { applyMenuRefreshKeepsItemsPatch } = require("./chat-menu.js");

// Upstream 26.1120 inserts an `onContentKeyDownCapture` prop ahead of
// `defaultOpen` on the Copy submenu item, so the anchor must still match when
// other props precede it.
const source = '(0,i.jsx)(m.ms.FlyoutSubmenuItem,{onContentKeyDownCapture:e=>e$(e,n.submenu??[]),defaultOpen:n.id===eu,label:0});' +
  'function ed(e){let eY=c,e$=m.P(C,ej);return {' +
  'onPointerEnter:eW,onPointerMove:eW,onPointerLeave:e=>{eK(),eI&&e.preventDefault()},' +
  'content:{onInteractOutside:ec,onEscapeKeyDown:escape}}}';

// Evaluates the owner function from the patched source, as the renderer does, so
// the hover and focus handlers run against the props the owner really receives.
function ownerFunction(patched, triggerRef) {
  const body = patched.slice(patched.indexOf("function ed("));
  const factory = new Function("i", "m", "c", "C", "eW", "eK", "eI", "ec", "escape", "ej", `${body}\nreturn ed;`);
  return factory({ jsx: () => null }, { P: () => ({ current: null }) }, {}, {}, () => {}, () => {}, true, () => {},
    () => {}, triggerRef);
}

function element() {
  const attributes = new Map();
  return {
    setAttribute: (name, value) => attributes.set(name, String(value)),
    removeAttribute: name => attributes.delete(name),
    hasAttribute: name => attributes.has(name),
    getAttribute: name => attributes.get(name) ?? null,
  };
}

test("Copy hover protection declines ambiguous upstream shapes", () => {
  const patched = applyCopyHoverPatch(source);
  const descriptor = descriptors.find(item => item.id === "acp-thread-menu-copy-hover");
  assert.ok(descriptor && descriptor.assetMatch(source));
  assert.equal(descriptor.assetMatch(source.replace("onInteractOutside", "other")), false);
  assert.notEqual(patched, source);
  assert.ok(patched.includes(COPY_HOVER_MARKER));
  assert.equal(applyCopyHoverPatch(patched), patched);
  assert.equal(applyCopyHoverPatch(source + source), source + source);
  assert.equal(applyCopyHoverPatch(source.replace("onInteractOutside", "other")), source.replace("onInteractOutside", "other"));
  assert.ok(patched.includes("onEscapeKeyDown:escape"));
});

test("Copy stays open on focus changes only while its trigger or submenu is hovered", () => {
  const patched = applyCopyHoverPatch(source);
  const trigger = element(), content = element();
  trigger.ownerDocument = { getElementById: () => content };
  const menu = ownerFunction(patched, { current: trigger })({});
  const focusOutside = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    menu.content.onFocusOutside(event);
    return event.prevented;
  };
  assert.equal(focusOutside(), false);
  menu.onPointerEnter({ pointerType: "mouse", currentTarget: trigger });
  assert.equal(trigger.hasAttribute(COPY_HOVER_ATTRIBUTE), true);
  assert.equal(focusOutside(), true);
  menu.onPointerLeave({ currentTarget: trigger, preventDefault() {} });
  assert.equal(focusOutside(), false);
  menu.content.onPointerEnter({ pointerType: "mouse", currentTarget: content });
  assert.equal(focusOutside(), true);
  menu.content.onPointerLeave({ currentTarget: content });
  assert.equal(focusOutside(), false);
  menu.onPointerEnter({ pointerType: "touch", currentTarget: trigger });
  assert.equal(trigger.hasAttribute(COPY_HOVER_ATTRIBUTE), false, "only mouse hover marks the trigger");
});

test("Copy hover survives focus changes while the pointer remains over its trigger", () => {
  const patched = applyCopyHoverPatch(source);
  const trigger = element();
  trigger.ownerDocument = { getElementById: () => element() };
  const menu = ownerFunction(patched, { current: trigger })({});
  menu.onPointerEnter({ pointerType: "mouse", currentTarget: trigger });
  assert.equal(trigger.hasAttribute(COPY_HOVER_ATTRIBUTE), true);
  trigger.matches = selector => selector === ":hover";
  menu.onBlur({ currentTarget: trigger });
  assert.equal(trigger.hasAttribute(COPY_HOVER_ATTRIBUTE), true);
  trigger.matches = () => false;
  menu.onBlur({ currentTarget: trigger });
  assert.equal(trigger.hasAttribute(COPY_HOVER_ATTRIBUTE), false);
});

// A synthetic menu shaped like the refresh pass: an item pass, a clear to the loading
// placeholder, and two post-promise calls that share the pass.
const refreshSource = [
  "function Menu(e){let{items:Q,loadingMessage:es,onBeforeOpen:em}=e,J=()=>Promise.resolve([{id:\"fresh\"}]),eS=!1,",
  "eI={formatMessage:a=>a},S=(a,b)=>a,ej=(a,b)=>{},ev=a=>(sink.push(a),a),j,X,Y;",
  "j=(e,t)=>{if(e.signal.aborted)return[];let n=J?J():Q??[];",
  "if(\"then\"in n&&\"function\"==typeof n.then){let i=!eS&&null!=Q&&Q.length>0?Q:void 0;",
  "ev(S(i??(null==es?[]:[{id:\"context-menu-loading\",message:es,enabled:!1}]),eI.formatMessage));return n}return n};",
  "let eV=j;",
  "X=(e,t)=>{let n=void 0!==t&&t;let p=em?.();return null!=p&&Promise.resolve(p).then(()=>eV(e,n)).catch(t=>ej(e,t))};",
  "Y=(e,t)=>{let n=void 0!==t&&t;let p=em?.();return null!=p&&Promise.resolve(p).then(()=>eV(e,n)).catch(t=>ej(e,t))};",
  "return{X,Y}}",
].join("");

test("menu refresh keeps shown items but a first open still shows its loading placeholder", async () => {
  const sink = [];
  const patched = applyMenuRefreshKeepsItemsPatch(refreshSource);
  assert.notEqual(patched, refreshSource);
  const Menu = new Function("sink", `${patched}\nreturn Menu;`)(sink);
  const beforeOpen = Object.assign(() => Promise.resolve(), { __codexLinuxKeepMenuItems: true });
  const signal = { aborted: false };
  const isPlaceholder = list => list.length === 1 && list[0].id === "context-menu-loading";
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const firstOpen = Menu({ onBeforeOpen: beforeOpen, loadingMessage: "Loading" });
  await firstOpen.X({ signal });
  await flush();
  assert.ok(sink.some(isPlaceholder), "the first open shows its loading placeholder");
  sink.length = 0;
  const shown = Menu({ items: [{ id: "a" }], onBeforeOpen: beforeOpen, loadingMessage: "Loading" });
  await shown.Y({ signal }, true);
  await flush();
  assert.equal(sink.some(isPlaceholder), false, "a refresh keeps the items already shown");
});
