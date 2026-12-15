"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { lexicalScope } = require("./lexical-bindings.js");

// Resolve `name` at the `USE` marker in a module factory body. Returns the text
// that starts at its only declaration, or null when that is not proven.
function resolve(body, name = "x") {
  const source = `{${body}}`;
  const at = lexicalScope(source, 0, ["e", "t", "n"])?.declaration(name, source.indexOf("USE"));
  return at == null ? null : source.slice(at, at + 5);
}

test("a name reaches its declaration through scopes that do not rebind it", () => {
  for (const body of [
    "let x=1;USE(x)",
    "let a=f(1,2),x=1,b;function g(a){return()=>USE(x)}",
    "let x=1;function g(x){return x}let h=x=>x;USE(x)",
    "let x=1;{let x=2}for(let x of y){}try{}catch(x){}USE(x)",
    "let x=1;if(x){USE(x)}",
    "let x=1;let o={x:2,y:o.x=3};o.x++;USE(x)",
    'let x=1;let s="x=2",r=/x=3/,q=`x=4${`x=5`}`;/*x=6*/USE(x)',
    "let x=1;USE(x==2||x<=3||x>=4||x!==5||(e=>x))",
    "let x=1;class A{m(x){return x}}USE(x)",
  ]) assert.equal(resolve(body)?.startsWith("x="), true, body);
  assert.equal(resolve("function x(){}USE(x)"), "x(){}");
  assert.equal(resolve("let{y:x}=e;USE(x)"), "x}=e;");
  assert.equal(resolve("let x=1;function g({a:[x=2]}){USE(x)}"), "x=2]}");
  assert.equal(resolve("var g=function x(){USE(x)}"), "x(){U");
});

test("a shadowing declaration is the one a use reaches", () => {
  for (const [body, expected] of [
    ["let x=1;function g(x){USE(x)}", "x){US"],
    ["let x=1;function g(a=f(),x,b){USE(x)}", "x,b){"],
    ["let x=1;let g=x=>USE(x)", "x=>US"],
    ["let x=1;let g=(a,{x})=>[USE(x)]", "x})=>"],
    ["let x=1;function g(){let a=f(1),x;USE(x)}", "x;USE"],
    ["let x=1;function g(){if(a){var x=2}USE(x)}", "x=2}U"],
    ["let x=1;for(let x of y){USE(x)}", "x of "],
    ["let x=1;try{}catch(x){USE(x)}", "x){US"],
    ["let x=1;function g(){USE(x);function x(){}}", "x(){}"],
    ["let x=1;({m(x){USE(x)}})", "x){US"],
  ]) assert.equal(resolve(body), expected, body);
});

test("unbound, repeated and reassigned names have no proven declaration", () => {
  for (const body of [
    "USE(x)",
    "function g(){let x=1}USE(x)",
    "{let x=1}USE(x)",
    "var x=1;var x=2;USE(x)",
    "function x(){}function x(){}USE(x)",
    "let x=1;x=2;USE(x)",
    "let x=1;x+=2;USE(x)",
    "let x=1;x??=2;USE(x)",
    "let x=1;++x;USE(x)",
    "let x=1;x--;USE(x)",
    "let x=1;[a,x]=f();USE(x)",
    "let x=1;({a:x}=f());USE(x)",
    "let x=1;for(x of y){}USE(x)",
    "let x=1;function later(){x=2}USE(x)",
  ]) assert.equal(resolve(body), null, body);
  assert.equal(lexicalScope("{let x=1;", 0), null);
  assert.equal(lexicalScope("{(]}", 0), null);
});

test("an alias names a module only through the factory's own require", () => {
  const imported = (body) => {
    const source = `{${body}}`;
    return lexicalScope(source, 0, ["e", "t", "n"]).importedModule("x", source.indexOf("USE"));
  };
  assert.equal(imported('var a=n("a"),x=n("id+/");USE(x.y)'), "id+/");
  assert.equal(imported("var x=n(42);USE(x.y)"), "42");
  for (const body of [
    'var x=t("id");USE(x.y)',
    'var x=n("id").y;USE(x.y)',
    'var n=q,x=n("id");USE(x.y)',
    'n=q;var x=n("id");USE(x.y)',
    'var x=n("id");function g(x){USE(x.y)}',
    'function g(){var x=n("id")}USE(x.y)',
  ]) assert.equal(imported(body), null, body);
});
