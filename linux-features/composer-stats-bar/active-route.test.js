"use strict";

const assert = require("node:assert/strict");
const vm = require("node:vm");
const test = require("node:test");
const { applyActiveRoutePatch } = require("./patch.js");

test("active-route patch observes memory-history navigation and is idempotent", () => {
  const source = `class Router {
    constructor(){this.active={history:{entries:[{pathname:"/local/example"}],index:0}};this.listeners=new Set}
    get location(){return this.active.history.entries[this.active.history.index]}
    publish(e){this.previous=this.active,this.active=e,this.listeners.forEach(e=>e())}
  } globalThis.router=new Router;`;
  const patched = applyActiveRoutePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyActiveRoutePatch(patched), patched);
  let refreshes = 0;
  const context = { __codexLinuxStatsBar: { ensureBar() { refreshes += 1; } } };
  vm.runInNewContext(patched, context);
  void context.router.location;
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/local/example");
  // publish installs the next tab; the capture must already read that tab.
  context.router.publish({ history: { entries: [{ pathname: "/dots/home" }], index: 0 } });
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/dots/home");
  assert.equal(refreshes, 1);
  context.router.active.history.entries[0].pathname = "/local/example";
  context.router.publish(context.router.active);
  assert.equal(context.__codexLinuxStatsBarActivePath(), "/local/example");
  assert.equal(refreshes, 2);
});

test("active-route patch fails closed when the router anchor is ambiguous", () => {
  const getter = "get location(){return this.active.history.entries[this.active.history.index]}";
  const publish = "publish(e){this.previous=this.active,this.active=e,this.listeners.forEach(";
  const ambiguous = getter + getter + publish;
  assert.equal(applyActiveRoutePatch(ambiguous), ambiguous);
  const rebound = getter + publish.replace("this.active=e", "this.active=other");
  assert.equal(applyActiveRoutePatch(rebound), rebound);
});
