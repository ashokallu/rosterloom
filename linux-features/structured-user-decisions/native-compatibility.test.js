"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { desktopVersion, run, startupConfig, startup } = require("./native-launch-check.cjs");
const { checkPair, runPair } = require("./native-code-mode-pair.fixture.js");

const fixture = process.env.CODEX_STRUCTURED_USER_DECISIONS_NATIVE_FIXTURE;
function digest(file) {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
const plain = value => JSON.parse(JSON.stringify(value));

function closingDelimiter(source, start, open, close) {
  assert.equal(source[start], open, `Signed ${open} boundary missing`);
  let depth = 0, quote = null, escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === open) depth += 1;
    else if (character === close && --depth === 0) return index;
  }
  assert.fail(`Signed ${open}${close} boundary missing`);
}

// Extract the actual signed functions, not copies of their implementations.
function signedSource(source, anchor) {
  const at = source.indexOf(anchor);
  assert.ok(at >= 0 && source.indexOf(anchor, at + 1) < 0, `Ambiguous signed anchor: ${anchor}`);
  const start = source.lastIndexOf("function", at);
  assert.ok(start >= 0 && !/[\w$]/.test(source[start - 1] ?? "") && !/[\w$]/.test(source[start + 8] ?? ""),
    "Signed function boundary missing");
  const parametersStart = source.indexOf("(", start);
  const parametersEnd = closingDelimiter(source, parametersStart, "(", ")");
  let bodyStart = parametersEnd + 1;
  while (/\s/.test(source[bodyStart])) bodyStart += 1;
  const bodyEnd = closingDelimiter(source, bodyStart, "{", "}");
  return source.slice(start, bodyEnd + 1);
}
function signedFunction(source, anchor, bindings) {
  return vm.runInNewContext(`(${signedSource(source, anchor)})`, bindings, { timeout: 1000 });
}

function signedCallArgument(source, anchor, callee) {
  const at = source.indexOf(anchor);
  assert.ok(at >= 0 && source.indexOf(anchor, at + 1) < 0, `Ambiguous signed anchor: ${anchor}`);
  const call = `${callee}(`;
  const start = source.lastIndexOf(call, at);
  assert.ok(start >= 0, `Signed ${callee} call missing`);
  const expressionStart = start + call.length;
  const expressionEnd = closingDelimiter(source, expressionStart, "(", ")");
  assert.equal(source[expressionEnd + 1], ")", `Signed ${callee} call boundary missing`);
  return source.slice(expressionStart, expressionEnd + 1);
}


// Staging replaces only `codex`, so the candidate runs beside the signed host.
test("real pinned CLI runs a code-mode call through the signed host", {
  skip: !fixture, timeout: 180000,
}, () => {
  const { candidate, codeModeHost } = JSON.parse(fs.readFileSync(fixture, "utf8"));
  for (const input of [candidate, codeModeHost]) assert.equal(digest(input.path), input.sha256);
  checkPair(candidate.path, codeModeHost.path);
  // Without its host the same call cannot run, so the result above came from it.
  assert.doesNotMatch(JSON.stringify(runPair(candidate.path).outputs), /PAIR_42/);
});

test("real pinned CLI interoperates with signed native-input and startup contracts", {
  skip: !fixture, timeout: 120000,
}, async () => {
  const inputs = JSON.parse(fs.readFileSync(fixture, "utf8"));
  for (const name of ["candidate", "upstream", "asar", "rendererAsar"]) {
    assert.equal(digest(inputs[name].path), inputs[name].sha256, `${name} identity changed`);
  }
  const provenance = JSON.parse(fs.readFileSync(inputs.provenance, "utf8"));
  assert.equal(provenance.tag, "rust-v0.181.0-alpha.33");
  assert.equal(provenance.commit, "cc4a41c7a94a85d3fa2207e8b2a0fd4ae1bbdcf9");
  assert.equal(provenance.sha256, inputs.candidate.sha256);
  assert.equal(provenance.patchSha256, createHash("sha256")
    .update(fs.readFileSync(path.join(__dirname, "codex-0.181.0-alpha.33.patch")))
    .update(fs.readFileSync(path.join(__dirname, "../project-codex-skills-only/codex-0.181.0-alpha.33.patch")))
    .digest("hex"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-cli-compat-"));
  try {
    const startupResults = [];
    for (const [name, version] of [["candidate", "0.181.0-alpha.33"], ["upstream", "0.180.0-alpha.5.1"]]) {
      assert.equal(run(root, inputs[name].path, ["--version"]), `codex-cli ${version}`);
      const startupHelp = run(root, inputs[name].path, ["app-server", "--print-startup-config",
        "--startup-client-info", JSON.stringify({ name: "codex_desktop", title: "Codex Desktop", version: desktopVersion }), "--help"]);
      for (const flag of ["--print-startup-config", "--startup-client-info", "--startup-sign-out"])
        assert.ok(startupHelp.includes(flag), `${name} lacks signed Desktop startup option ${flag}`);
      const home = path.join(root, `${name}-startup-home`);
      fs.mkdirSync(home);
      startupResults.push(startupConfig(home, inputs[name].path, version));
      fs.writeFileSync(path.join(home, "config.toml"), "model = [\n");
      startupConfig(home, inputs[name].path, version, true);
      run(root, inputs[name].path, ["app-server", "generate-json-schema", "--experimental", "--out", path.join(root, name)]);
    }
    const startupContracts = startupResults.map(({ appServerVersion, ...contract }) => contract);
    assert.deepEqual(startupContracts[0], startupContracts[1], "Startup requirements differ from signed upstream");
    const schema = (name, file) => JSON.parse(fs.readFileSync(path.join(root, name, file)));
    for (const file of ["ToolRequestUserInputParams.json", "ToolRequestUserInputResponse.json",
      "v1/InitializeParams.json", "v2/ConfigReadParams.json"]) {
      assert.deepEqual(schema("candidate", file), schema("upstream", file), `${file} drifted`);
    }
    const params = schema("candidate", "ToolRequestUserInputParams.json");
    assert.ok(params.required.includes("isBlocking"));
    assert.deepEqual(params.properties.autoResolutionMs.default, null);
    for (const key of ["isOther", "isSecret"]) {
      assert.equal(params.definitions.ToolRequestUserInputQuestion.properties[key].default, false);
    }
    const asar = require(inputs.asarTool);
    const select = (anchor, archive, prefix) => {
    let selected = null;
    for (const file of asar.listPackage(archive)) {
      if (!file.startsWith(prefix) || !file.endsWith(".js")) continue;
      const source = asar.extractFile(archive, file.slice(1)).toString("utf8");
      if (!source.includes(anchor)) continue;
      assert.equal(selected, null, `Signed source owner is ambiguous: ${anchor}`);
      selected = source;
    }
    assert.ok(selected, `Signed source owner changed: ${anchor}`);
    return selected;
  };

  const initializationAnchor = "method:\"initialize\",params:{clientInfo:";
    const initializationSource = select(initializationAnchor, inputs.asar.path, "/.vite/");
    const initializationText = signedCallArgument(initializationSource, initializationAnchor,
      "this.messageDelivery.sendMessage");
  const uiExtension = initializationText.match(/\[([\w$]+)\.([\w$]+)\]:\1\.([\w$]+)\(\{isDilEnabled:/);
  const elicitation = initializationText.match(/\{\[([\w$]+)\.([\w$]+)\]:\{form:\{\}\}\}/);
  const notifications = initializationText.match(/optOutNotificationMethods:\[\.\.\.([\w$]+)\.([\w$]+)\([\w$]+\.hostId\)\?([\w$]+)\.([\w$]+):\3\.([\w$]+),/);
  const trace = initializationText.match(/([\w$]+)\.([\w$]+)\(\)\?\?void 0/);
  const requestId = initializationText.match(/\{id:([\w$]+),method:"initialize"/);
  assert.ok(uiExtension && elicitation && notifications && trace && requestId,
    "Signed initialization dependencies changed");
  // Run the signed UI-capability helper and bind the keys its module exports,
  // so a changed key, MIME list or helper cannot pass as a stubbed value.
  const uiCapabilityText = signedSource(initializationSource, '"text/x-dil;profile=mcp-app"');
  const uiExport = `${uiExtension[3]}:${uiCapabilityText}`;
  const uiKeyExport = `${uiExtension[2]}:"io.modelcontextprotocol/ui"`;
  // The signed bundle also exports a result checker between the two UI
  // properties. Allow flat helpers, but never cross an export object boundary.
  const afterCapability = initializationSource.indexOf(uiExport) + uiExport.length;
  const keyOffset = initializationSource.indexOf(uiKeyExport);
  assert.match(initializationSource.slice(afterCapability, keyOffset),
    /^(?:,[\w$]+:function\([^()]*\)\{[^{}]*\})*,$/);
  const elicitationExport = `${elicitation[2]}:"openai/elicitation"`;
  for (const signedExport of [uiExport, uiKeyExport, elicitationExport]) {
    assert.equal(initializationSource.split(signedExport).length, 2, "Signed initialization export changed");
  }
  const baseMimeTypes = uiCapabilityText.match(/mimeTypes:\[\.\.\.([\w$]+),/);
  assert.ok(baseMimeTypes, "Signed UI MIME dependency changed");
  const baseMimeLists = [...initializationSource.matchAll(/([\w$]+)=(\["text\/html;profile=mcp-app"(?:,"[^"]+")*\])/g)]
    .filter(([, name]) => name === baseMimeTypes[1]);
  assert.equal(baseMimeLists.length, 1, "Signed UI MIME list changed");

  const optOutMethods = ["item/agentMessage/delta"];
  // Several exports can live on one minified module namespace identifier, so merge
  // properties into it instead of letting a later computed key replace the object.
  const context = {};
  const bindExport = (namespace, property, value) => { (context[namespace] ??= {})[property] = value; };
  bindExport(uiExtension[1], uiExtension[2], "io.modelcontextprotocol/ui");
  bindExport(uiExtension[1], uiExtension[3], vm.runInNewContext(`(${uiCapabilityText})`,
    { [baseMimeTypes[1]]: JSON.parse(baseMimeLists[0][2]) }));
  bindExport(elicitation[1], elicitation[2], "openai/elicitation");
  bindExport(notifications[1], notifications[2], () => false);
  bindExport(notifications[3], notifications[4], optOutMethods);
  bindExport(notifications[3], notifications[5], optOutMethods);
  bindExport(trace[1], trace[2], () => undefined);
  context[requestId[1]] = "compat-initialize";
  const buildInitialization = vm.runInNewContext(
    "(function () { return " + initializationText + "; })", context);
  const initialization = JSON.parse(JSON.stringify(buildInitialization.call({
    options: {
      hostId: "local",
      clientInfo: { name: "codex_desktop", title: "Codex Desktop", version: desktopVersion },
      supportsOpenAIFormElicitation: true,
      isMcpAppsDilEnabled: () => true,
      supportsAttestationRequests: () => true,
    },
  })));
  assert.equal(initialization.id, "compat-initialize");
  assert.equal(initialization.method, "initialize");
  const capabilities = initialization.params.capabilities;
  assert.equal(capabilities.explicitGatewayOauth, true);
  assert.equal(capabilities.experimentalApi, true);
  assert.equal(capabilities.requiredHumanApproval, true);
  assert.equal(capabilities.mcpServerOpenaiFormElicitation, true);
  assert.equal(capabilities.requestAttestation, true);
  assert.deepEqual(capabilities.extensions, {
    "io.modelcontextprotocol/ui": {
      mimeTypes: ["text/html;profile=mcp-app", "text/html+skybridge", "text/x-dil;profile=mcp-app"],
    },
    "openai/elicitation": { form: {} },
  });
  assert.deepEqual(capabilities.optOutNotificationMethods, [...optOutMethods, "turn/diff/updated"]);
    for (const name of ["candidate", "upstream"]) {
      const home = path.join(root, `${name}-home`);
      fs.mkdirSync(home);
      await startup(home, inputs[name].path, plain(initialization.params));
    }
    const frontend = select("Unexpected user input request method", inputs.rendererAsar.path, "/webview/assets/");
    const replyText = signedSource(frontend, "Unexpected user input request method");
    assert.match(replyText, /\.dispatchAppServerResponse\(/);
  const reply = vm.runInNewContext("(" + replyText + ")");

  const blockingAnchors = [...frontend.matchAll(/function\s*[\w$]*\s*\(\{mcpServerElicitationKind:[\w$]+,pendingRequestType:[\w$]+,requests:[\w$]+,resumeState:[\w$]+,threadRuntimeStatus:[\w$]+,userInputRequestId:[\w$]+\}\)/g)];
    assert.equal(blockingAnchors.length, 1, "Signed blocking-state owner changed");
    const blockingText = signedSource(frontend, blockingAnchors[0][0]);
    const approvals = [...blockingText.matchAll(/(?:&&|return )([\w$]+)\.([\w$]+)\([\w$]+\)\?(?:[\w$]+\?[\w$]+\(\):)?[\w$]+\(\):/g)];
    assert.equal(approvals.length, 2, "Signed approval-classification dependencies changed");
    const approvalDependencies = {};
    for (const [, dependency, classifier] of approvals) {
      (approvalDependencies[dependency] ??= {})[classifier] = () => false;
    }
    const blocking = signedFunction(frontend, blockingAnchors[0][0], approvalDependencies);
    assert.deepEqual(plain(blocking({ pendingRequestType: "userInput", requests: [],
      resumeState: "running", userInputRequestId: "request-1" })), {
      autoResolution: null, blocking: true, kind: "input", requestId: "request-1", source: "userInput",
    });
    const requests = new Map(), dispatched = [];
    const host = { getStreamRole: () => null, getConversationRequest: (_, id) => requests.get(id),
      logger: { info() {}, error() {} },
      dispatchAppServerResponse: (method, response, thread) => dispatched.push(plain({ method, response, thread })),
      applyUserInputResponse() {} };
    const choices = [{ label: "Approve", description: "Approve the action" },
      { label: "Decline", description: "Decline the action" },
      { label: "Give feedback", description: "Steering only" }];
    for (const [questionId, answerId, options, answers] of [
      ["decision", "decision", choices, ["Approve"]],
      ["decision", "decision", choices, ["Decline"]],
      ["decision", "decision", choices, ["Give feedback"]],
      ["feedback", "feedback", null, ["Approve"]],
      ["decision", "decision", null, ["free text"]],
      ["decision", "wrong-question", choices, ["Approve"]],
      ["decision", null, choices, []],
    ]) {
      const requestId = `request-${requests.size}`;
      requests.set(requestId, { method: "item/tool/requestUserInput", params: {
        threadId: "thread", turnId: "turn", itemId: "item", isBlocking: true,
        autoResolutionMs: null, questions: [{ id: questionId, header: "Input", question: "Confirm?",
          isOther: false, isSecret: false, options }],
      } });
      const response = { answers: answerId == null ? {} : { [answerId]: { answers } } };
      reply(host, "thread", requestId, response);
      assert.deepEqual(dispatched.at(-1), { method: "item/tool/requestUserInput",
        response: { id: requestId, result: response }, thread: "thread" });
    }
    const before = dispatched.length;
    reply(host, "thread", "missing", { answers: {} });
    requests.set("wrong-method", { method: "item/tool/call" });
    reply(host, "thread", "wrong-method", { answers: {} });
    assert.equal(dispatched.length, before);
    console.log(JSON.stringify({ state: "native-cli-compatibility-verified", providerPrompts: 0,
      candidateSha256: inputs.candidate.sha256, upstreamSha256: inputs.upstream.sha256,
      asarSha256: inputs.asar.sha256, network: "denied", installedAcceptance: "pending" }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
