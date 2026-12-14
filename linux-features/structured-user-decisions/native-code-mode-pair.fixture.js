"use strict";

// Run one code-mode call through a CLI and the signed codex-code-mode-host with a
// loopback fixture provider, inside a sandbox with no network. The build runs it on
// the staged pair: node native-code-mode-pair.fixture.js ABSOLUTE_CODEX ABSOLUTE_HOST
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

function runPair(codex, host) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-code-mode-"));
  try {
    const binary = path.join(root, "codex");
    const binds = ["--ro-bind", codex, binary];
    if (host) binds.push("--ro-bind", host, path.join(root, "codex-code-mode-host"));
    const result = spawnSync("/usr/bin/bwrap", ["--unshare-net", "--unshare-pid", "--die-with-parent",
      "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", root, root, ...binds,
      "--chdir", root, "--clearenv", "--setenv", "HOME", root, "--setenv", "CODEX_HOME", root,
      "--setenv", "PATH", "/usr/bin:/bin", process.execPath, __filename, "--sandboxed", binary, root],
    { encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, "code-mode fixture failed");
    return JSON.parse(result.stdout);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function checkPair(codex, host) {
  const { status, outputs } = runPair(codex, host);
  assert.equal(status, "completed");
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].at(-1).text, "PAIR_42");
}

async function sandboxed(binary, cwd) {
  const outputs = [];
  let responses = 0;
  const event = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    if (!request.url.endsWith("/responses")) return response.writeHead(404).end();
    outputs.push(...JSON.parse(text).input.filter(item => item.type === "custom_tool_call_output"));
    const id = `response-${++responses}`;
    const item = responses === 1
      ? { type: "custom_tool_call", call_id: "call", name: "exec", input: 'text("PAIR_" + (6 * 7))' }
      : { type: "message", role: "assistant", id: "message", content: [{ type: "output_text", text: "done" }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(event({ type: "response.created", response: { id } }) +
      event({ type: "response.output_item.done", item }) +
      event({ type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null,
        output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = `{name="fixture",base_url="http://127.0.0.1:${server.address().port}/v1",` +
    'wire_api="responses",requires_openai_auth=false}';
  const child = spawn(binary, ["-c", "features.code_mode_host=true", "-c", "features.code_mode=true",
    "-c", 'model_provider="fixture"', "-c", `model_providers.fixture=${provider}`, "app-server", "--stdio"],
  { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let nextId = 0, complete;
  const completed = new Promise(resolve => { complete = resolve; });
  readline.createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (message.method === "turn/completed") complete(message.params.turn.status);
    else if (!message.method) pending.get(message.id)?.(message);
  });
  const request = async (method, params) => {
    const id = ++nextId;
    const reply = new Promise(resolve => pending.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    const { error, result } = await reply;
    if (error) throw Error(`${method} failed`);
    return result;
  };
  await request("initialize", { clientInfo: { name: "compatibility", title: "Compatibility", version: "0" },
    capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const { thread } = await request("thread/start",
    { model: "gpt-5", approvalPolicy: "never", sandbox: "read-only", cwd });
  await request("turn/start", { threadId: thread.id,
    input: [{ type: "text", text: "offline fixture", text_elements: [] }] });
  const status = await completed;
  child.kill();
  console.log(JSON.stringify({ status, outputs: outputs.map(item => item.output) }));
  process.exit(0);
}

module.exports = { checkPair, runPair };

if (require.main === module) {
  const args = process.argv.slice(2);
  const check = args[0] === "--sandboxed" ? sandboxed(...args.slice(1)) : (async () => {
    assert.ok(args.length === 2 && args.every(path.isAbsolute), "Expected absolute codex and host paths");
    checkPair(...args);
    console.log("Staged codex ran a code-mode call through the signed host");
  })();
  check.catch(error => { console.error(error.message); process.exit(1); });
}
