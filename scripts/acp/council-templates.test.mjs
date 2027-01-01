import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { councilFilePath, initCouncilDirectory, loadCouncilDirectory, localizeInstallPrefix, ROLE_NAMES } from './council-config.mjs';
import { portableMain, portableWorkflow, checkPortableBriefs,
  checkPortableTroubleshooting, portableTroubleshooting, renderPortableTroubleshooting,
  writePortableTroubleshooting, readProjectGuidance } from './council-template-gen.mjs';
import { AGENT_EXECUTABLES } from './council-agents.mjs';
import { ACP_AGENT_KINDS } from '../../linux-features/acp-task-ui/host-agent-config.mjs';
import { TESTED_ACP_VERSIONS } from '../../linux-features/acp-task-ui/host-system-runtime.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const skill = path.join(repo, 'plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration');
const read = file => fs.readFileSync(file, 'utf8');
const { observePlanApproval, explainPlanApproval } = createRequire(import.meta.url)('../../linux-features/acp-task-ui/host-native-origin.js');

// Packaged docs name shipped scripts and package paths in inline code, not only
// in Markdown links. A renamed or missing target would leave an agent with a
// command that cannot run, so the doc check resolves both forms.
function inlineReferenceProblems(text, council) {
  const project = path.dirname(council);
  const roots = [council, project, skill, repo];
  const shippedScripts = new Set();
  for (const directory of [path.join(skill, 'scripts'), path.join(repo, 'scripts'), path.join(repo, 'scripts/acp')]) {
    if (!fs.existsSync(directory)) continue;
    for (const name of fs.readdirSync(directory)) if (/\.(?:mjs|js|sh|cjs)$/.test(name)) shippedScripts.add(name);
  }
  const problems = [];
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim();
    if (!token || /[<>*]/.test(token) || /^[@~/]/.test(token)) continue;
    const command = /^(?:node|bash|sh|flock)\s+(?:--?[\w-]+\s+)*(\S+\.(?:mjs|js|sh|cjs))/.exec(token);
    const pathToken = /^([\w.\/-]+\.(?:mjs|js|sh|cjs))(?:\s|$)/.exec(token);
    const candidate = command ? command[1] : pathToken ? pathToken[1] : null;
    if (candidate) {
      const resolves = roots.some(root => fs.existsSync(path.join(root, candidate))) ||
        shippedScripts.has(path.basename(candidate));
      if (!resolves) problems.push(token);
      continue;
    }
    const packagePath = /^(?:scripts|docs|linux-features|plugins|packaging|updater|launcher|nix|tests|references|briefs|\.codex|\.codex-council)\/(?:[\w.\/-]+)?$/.exec(token);
    if (packagePath) {
      const relative = token.replace(/\/$/, '');
      if (!roots.some(root => fs.existsSync(path.join(root, relative)))) problems.push(token);
    }
  }
  return problems;
}
test('active routing permits architecture without inventing a Planner predecessor', () => {
  const routing = read(path.join(skill, 'references/role-routing.md'));
  assert.doesNotMatch(routing, /Current packets (?:require an accepted plan first|still have accepted-plan prerequisites)/);
  assert.doesNotMatch(routing, /hold routes the legacy checker cannot express|unsupported legacy-checker route stays held/);
  assert.match(routing, /version 3 assignment may start without a Planner predecessor/);
});
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'council-templates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("generator check reports portable drift without writing and shipped briefs strip project authority", () => {
  const result = checkPortableBriefs();
  assert.equal(result.ok, true, result.drift.join("; "));
  const brief = read(path.join(skill, "briefs/orchestrator.md"));
  assert.doesNotMatch(brief, /\/home\/|## Repository application/);
  assert.match(brief, /template grants no standing cancellation or closure authority/);
  assert.match(brief, /Zero discretionary reviewers may suffice/);
  // The current project policy's existing-file handoff guidance must reach the
  // packaged brief and its portable reference copy, not just the source file.
  assert.match(brief, /\[existing-file handoffs\]\(references\/authority-and-targets\.md#existing-file-handoffs-and-route-selection\)/);
  const authority = read(path.join(skill, "briefs/references/authority-and-targets.md"));
  assert.match(authority, /## Existing-file handoffs and route selection/);
  assert.match(authority, /Do not retry the same declaration under a different spelling/);
});

test('portable Main holds generation when the cold-session policy loses its owner authority', () => {
  const current = readProjectGuidance(repo, 'orchestrator.md');
  assert.doesNotThrow(() => portableMain(current));
  for (const [rule, weaker] of [
    [/requesting\s+explicit\s+owner\s+authorization\s+for\s+a\s+replacement/, 'opening a replacement'],
    [/Close\s+the\s+retained\s+session\s+only\s+on\s+the\s+owner's\s+separate\s+closure\s+instruction/,
      'Close the retained session when it is cold'],
  ]) {
    const changed = current.replace(rule, weaker);
    assert.notEqual(changed, current, 'the control changes the policy');
    assert.throws(() => portableMain(changed), /review the changed cold-session policy/);
  }
});

test('Main and paired defaults track current guidance without inheriting effect authority', () => {
  assert.equal(read(path.join(skill, 'briefs/orchestrator.md')),
    portableMain(readProjectGuidance(repo, 'orchestrator.md')));
  assert.equal(read(path.join(skill, 'briefs/references/paired-role-workflow.md')),
    portableWorkflow(readProjectGuidance(repo, 'references/paired-role-workflow.md')));
  for (const relative of ['orchestrator.md', 'references/paired-role-workflow.md', ...ROLE_NAMES.map(role => role + '.md')]) {
    const text = read(path.join(skill, 'briefs', relative));
    assert.doesNotMatch(text, /\/home\/|codex-desktop-linux|## Repository application/);
    assert.doesNotMatch(text, /Owner authority covers the effects|Owner authority already covers|The owner has instructed|Fable v3/);
  }
  const policy = read(path.join(skill, 'briefs/orchestrator.md'));
  assert.match(policy, /template grants no standing cancellation or closure authority/);
  assert.match(policy, /Every ACP prompt is also shown to the human owner/);
});

test('Main briefs explain reuse decisions for mixed, empty and shared-model roles', () => {
  for (const file of [path.join(repo, '.codex-council/roles/orchestrator.md'), path.join(skill, 'briefs/orchestrator.md')]) {
    const text = read(file).replace(/\s+/g, ' ');
    for (const requirement of [
      /`reuse-from` is directional/,
      /Different models or efforts across roles/,
      /Destination role has no seats or is off this turn/,
      /One exact model is assigned to all roles/,
      /separate session lineages for Critic and Code reviewer/,
      /read-only sessions cannot become writers/,
      /reuse, fresh session or artifact handoff/,
      /Who gets what, and why/,
      /current grant and active tool contract before any provider prompt/,
      /automatic approval is off, a material change requires a newly displayed plan and a fresh structured decision/,
    ]) assert.match(text, requirement, file);
  }
});

test('Main and all six portable role briefs coordinate missing browser tools without claiming an independent verdict', () => {
  for (const relative of ['orchestrator.md', ...ROLE_NAMES.map(role => role + '.md')]) {
    for (const base of [path.join(skill, 'briefs')]) {
      const text = read(path.join(base, relative)).replace(/\s+/g, ' ');
      assert.match(text, /Browser and UI verification support/, relative);
      assert.match(text, /Main owns browser access|Main owns access to shared browsers/, relative);
      assert.match(text, /exact revision/, relative);
      assert.match(text, /screenshots/, relative);
      assert.match(text, /not an independent verdict|not become an independent judge verdict/, relative);
    }
  }
});

test('selected councils show a reasoned plan and respect current-grant approval mode', () => {
  const documents = ['SKILL.md', 'references/orchestrator-contract.md', 'briefs/orchestrator.md'];
  for (const relative of documents) {
    const text = read(path.join(skill, relative)).replace(/\s+/g, ' ');
    assert.match(text, /request_user_decision/, relative);
    assert.match(text, /autoApprovePlans: true/, relative);
    assert.match(text, /active tool contract|current grant/, relative);
    assert.match(text, /approval/, relative);
    assert.match(text, /digest, decision ID and version/, relative);
    if (relative !== 'SKILL.md') {
      assert.match(text, /uncertainty an Investigator will resolve|what uncertainty an Investigator will resolve/, relative);
      assert.match(text, /decision a Planner will enable|what decision a Planner will/, relative);
    }
    assert.match(text, /Feedback|feedback/, relative);
    assert.match(text, /read-only/, relative);
    assert.match(text, /silence, dismissal and timeout/, relative);
    assert.match(text, /without repeated approval|without asking for each one/, relative);
    assert.match(text, /hold dispatch/i, relative);
  }
});

test('Planner-first instructions preserve owner decisions and require explicit proposal approval', () => {
  for (const file of [path.join(repo, '.codex-council/roles/orchestrator.md'), path.join(skill, 'briefs/orchestrator.md')]) {
    const text = read(file).replace(/\s+/g, ' ');
    assert.match(text, /first `ACP round plan:` names only the exact Planner and its write-enabled target/, file);
    assert.match(text, /Current host-granted tuples take precedence over stale saved rosters/, file);
    assert.match(text, /at most three times for that proposal/, file);
    assert.match(text, /explicit structured approval before implementation, even if automatic ACP plan approval is enabled/, file);
    assert.match(text, /Feedback goes back to the Planner/, file);
    assert.match(text, /An enabled ACP role needs selected models/, file);
    assert.match(text, /Choices saved for a disabled role remain dormant without blocking the turn or dispatching that role/, file);
    assert.match(text, /proposal names each exact model and its assigned roles, including any model used in multiple roles/, file);
    assert.match(text, /An unassigned writer may implement generic work within its selected access/, file);
    assert.match(text, /Do not invent a prompt or repair cap/, file);
    assert.match(text, /required field must be a top-level Markdown list item/, file);
    assert.match(text, /Never replay an uncertain or already submitted request/, file);
  }
});

test('project and portable plan examples are observed by the host and reject malformed revisions', () => {
  const files = [path.join(repo, '.codex-council/roles/orchestrator.md'), path.join(skill, 'briefs/orchestrator.md')];
  for (const [index, file] of files.entries()) {
    const document = read(file);
    assert.match(document, /top-level Markdown list item beginning with `- `/);
    assert.match(document, /do not include it in the displayed plan/);
    const plan = document.match(/```text\n(ACP round plan:[\s\S]*?)\n```/)?.[1];
    assert.ok(plan, file + ': missing plan example');
    const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true };
    const source = { sourceThreadId: `doc-plan-${index}`, sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'send' };
    const notify = (method, params) => observePlanApproval(connection, { method, params: {
      threadId: source.sourceThreadId, turnId: source.sourceTurnId, ...params,
    } });
    const publish = text => notify('item/completed', { item: { type: 'agentMessage', id: 'plan', text } });
    notify('turn/started', { turn: { id: source.sourceTurnId, status: 'inProgress' } });
    publish(plan);
    assert.equal(explainPlanApproval(source), 'approval-not-observed', file);
    publish(plan.replace('- Objective:', 'Objective:'));
    assert.equal(explainPlanApproval(source), 'plan-not-observed', 'a malformed revision retires the previous plan');
    publish(plan.replace(/^- Bounds:.*$/m, '- Bounds:'));
    assert.equal(explainPlanApproval(source), 'plan-not-observed', 'an empty required field is rejected');
    publish('Introduction\n' + plan);
    assert.equal(explainPlanApproval(source), 'plan-not-observed', 'a plan must be its own message');
    publish('```text\n' + plan + '\n```');
    assert.equal(explainPlanApproval(source), 'plan-not-observed', 'a fenced plan is not observed');
    publish(plan.replace('- Council this turn: <exact roles, harnesses, models and efforts>',
      '- Council this turn:\n  - <exact roles, harnesses, models and efforts>'));
    assert.equal(explainPlanApproval(source), 'approval-not-observed', 'an indented list supplies a field value');
    publish(plan);
    assert.equal(explainPlanApproval(source), 'approval-not-observed', 'a corrected plan can be observed');
    publish(['ACP round plan:', '', '- Objective: Produce the implementation plan',
      '- Council this turn: Planner example / high', '- Who gets what, and why: Planner authors the proposal',
      '- Access: isolated write for the plan document',
      '- Bounds: No fixed prompt cap; respect owner-selected concurrency and Critic review limits'].join('\n'));
    assert.equal(explainPlanApproval(source), 'approval-not-observed', 'a Planner-only plan needs no numeric prompt cap');
    notify('turn/completed', { turn: { id: source.sourceTurnId } });
  }
});
test('fresh initialization resolves every local Markdown link and anchor inside its council', t => {
  const root = fixture(t); assert.equal(initCouncilDirectory(root).ok, true);
  const council = path.join(root, '.codex-council');
  const documents = ['README.md', 'orchestrator.md', 'references/paired-role-workflow.md', ...ROLE_NAMES.map(role => role + '.md')];
  for (const relative of documents) {
    const file = councilFilePath(council, relative);
    for (const [, link] of read(file).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (/^[a-z]+:/i.test(link)) continue;
      const [target, anchor] = link.split('#');
      const resolved = path.resolve(path.dirname(file), target || path.basename(file));
      assert.ok(resolved.startsWith(council + path.sep), relative + ': ' + link);
      const text = read(resolved);
      if (anchor) {
        const headings = [...text.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => heading.toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-'));
        assert.ok(headings.includes(anchor), relative + ': missing anchor ' + link);
      }
    }
    assert.deepEqual(inlineReferenceProblems(read(file), council), [], relative + ': unresolved inline command or path');
  }
  // Negative control: the inline half of the check fails closed on a stale
  // command and path, so a future rename cannot pass as a doc-only edit.
  assert.deepEqual(inlineReferenceProblems('Run `scripts/renamed-away.mjs` then read `docs/removed.md`.', council),
    ['scripts/renamed-away.mjs', 'docs/removed.md']);
});

test('the packaged troubleshooting copy is guarded and regenerable', t => {
  const guarded = checkPortableTroubleshooting();
  assert.equal(guarded.ok, true, guarded.drift.join('; '));
  const root = fixture(t);
  const skillRoot = path.join(root, 'plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration');
  fs.mkdirSync(path.join(root, 'docs/agents'), { recursive: true });
  fs.mkdirSync(path.join(skillRoot, 'references'), { recursive: true });
  fs.mkdirSync(path.join(skillRoot, 'briefs'), { recursive: true });
  const source = read(path.join(repo, 'docs/agents/acp-troubleshooting.md'));
  fs.writeFileSync(path.join(root, 'docs/agents/acp-troubleshooting.md'), source);
  fs.writeFileSync(path.join(skillRoot, 'references/acp-troubleshooting.md'),
    read(path.join(skill, 'references/acp-troubleshooting.md')));
  assert.equal(renderPortableTroubleshooting({ repository: root }), portableTroubleshooting(source));
  // --write's regeneration path produces the same copy the check expects.
  const rendered = writePortableTroubleshooting({ repository: root, destination: path.join(skillRoot, 'briefs') });
  assert.equal(read(path.join(skillRoot, 'references/acp-troubleshooting.md')), rendered);
  assert.equal(checkPortableTroubleshooting({ repository: root }).ok, true);
  // Negative control: a changed source document must be reported as drift.
  fs.writeFileSync(path.join(root, 'docs/agents/acp-troubleshooting.md'), source + '\n<!-- drift -->\n');
  assert.deepEqual(checkPortableTroubleshooting({ repository: root }),
    { ok: false, drift: ['references/acp-troubleshooting.md'] });
});
for (const relative of ['README.md', 'references/paired-role-workflow.md']) {
  for (const damage of ['missing', 'empty', 'symlink']) test(relative + ' ' + damage + ' holds init before creating project files', t => {
    const root = fixture(t), copy = path.join(root, 'skill');
    fs.cpSync(skill, copy, { recursive: true });
    const file = path.join(copy, 'briefs', relative), text = read(file);
    fs.unlinkSync(file);
    if (damage === 'empty') fs.writeFileSync(file, ' \n');
    if (damage === 'symlink') {
      const outside = path.join(root, 'outside.md'); fs.writeFileSync(outside, text); fs.symlinkSync(outside, file);
    }
    const result = spawnSync(process.execPath, [path.join(copy, 'scripts/council-config.mjs'), '--init', root], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(root, '.codex-council')), false);
  });
}

test('fresh councils contain the tracked agent configuration', t => {
  const root = fixture(t); assert.equal(initCouncilDirectory(root).ok, true);
  const council = path.join(root, '.codex-council');
  const config = JSON.parse(read(path.join(council, 'config/agents.json')));
  assert.equal(config.schemaVersion, 1);
  assert.deepEqual(Object.keys(config.agents), [...ACP_AGENT_KINDS]);
  assert.equal(Object.keys(config.agents).length, 12);
  assert.ok(Object.values(config.agents).every(state => state === 'disabled'));
  // Only the install prefix and the organized locations may differ from the packaged text.
  const packaged = relative => localizeInstallPrefix(read(path.join(skill, 'briefs', relative)));
  assert.equal(read(path.join(council, 'setup/ACP-INSTALL.md')), packaged('ACP-INSTALL.md')
    .replaceAll('](config.jsonc.example)', '](../config/config.jsonc.example)')
    .replaceAll('.codex-council/.brief-baselines.json', '.codex-council/config/.brief-baselines.json')
    .replaceAll('.codex-council/agents.json', '.codex-council/config/agents.json'));
  assert.equal(read(path.join(council, 'config/local.jsonc.example')), packaged('local.jsonc.example')
    .replaceAll('.codex-council/local.jsonc', '.codex-council/config/local.jsonc'));
  for (const flat of ['agents.json', 'config.jsonc', 'local.jsonc.example', 'ACP-INSTALL.md', 'orchestrator.md'])
    assert.equal(fs.existsSync(path.join(council, flat)), false, flat + ' has no second top-level copy');
  assert.match(read(path.join(council, 'README.md')), /\(setup\/ACP-INSTALL\.md\)/);
  assert.match(read(path.join(council, 'config/config.jsonc')), /ACP-INSTALL\.md/);
});

test('local.jsonc.example stays ignored-copy guidance and is a valid no-op overlay once copied', t => {
  const root = fixture(t); initCouncilDirectory(root);
  const council = path.join(root, '.codex-council');
  const example = read(path.join(council, 'config/local.jsonc.example'));
  assert.match(example, /cp -n \.codex-council\/config\/local\.jsonc\.example \.codex-council\/config\/local\.jsonc$/m);
  assert.match(example, /gitignored/);
  assert.match(example, /replaces that COMPLETE role block/);
  const before = loadCouncilDirectory(root);
  assert.equal(before.localText, null, 'the example itself is never loaded');
  fs.copyFileSync(path.join(council, 'config/local.jsonc.example'), path.join(council, 'config/local.jsonc'));
  const after = loadCouncilDirectory(root);
  assert.equal(after.localText, example, 'the documented destination is the overlay that loads');
  assert.equal(after.ok, true, after.errors.join('; '));
  assert.deepEqual(after.roles, before.roles);
});

test('ACP-INSTALL covers every agent kind, detection command and shared tested version', () => {
  const guide = read(path.join(skill, 'briefs/ACP-INSTALL.md'));
  const sections = new Map(guide.split(/^### /m).slice(1).map(section => {
    const kind = /^[^\n]*: `([a-z-]+)`\n/.exec(section)?.[1];
    return [kind, section.split(/^## /m)[0]];
  }));
  assert.deepEqual([...sections.keys()].sort(), [...ACP_AGENT_KINDS]);
  for (const [kind, commands] of Object.entries(AGENT_EXECUTABLES)) {
    const section = sections.get(kind);
    for (const command of commands) assert.ok(section.includes(`\`${command}\``), `${kind}: ${command}`);
    assert.match(section, /- Tested: /, kind);
    assert.match(section, /https:\/\//, `${kind}: official route`);
    for (const version of Object.values(TESTED_ACP_VERSIONS[kind] ?? {}))
      assert.ok(section.includes(`\`${version}\``), `${kind}: ${version}`);
  }
  for (const text of ['## Retry eligibility', 'council-agents', 'council-catalog', '**Refresh council**']) assert.ok(guide.includes(text), text);
});

test('paired workflow independently retains effect gates after portable generation',()=>{
 const text=read(path.join(skill,'briefs/references/paired-role-workflow.md'));
 assert.doesNotMatch(text,/Owner authority covers the effects|Owner authority already covers|The owner has instructed|Fable v3|## Repository application/);
 assert.match(text,/explicit owner closure authority/);assert.match(text,/Cancellation is not rollback, writer release or completion/);assert.match(text,/no standing producer exception/);
});

test('portable principles never inherit source-project approval or provenance',()=>{
 const text=read(path.join(skill,'briefs/principles.md'));
 assert.match(text,/Editable default principles; adopt and customize per project/);
 assert.doesNotMatch(text,/Owner-approved|SHA-256|715d65|original .*draft|comparison study/);
 assert.doesNotMatch(read(path.join(skill,'briefs/orchestrator.md')),/This standing instruction/);
 assert.match(read(path.join(skill,'briefs/references/workhorse-recovery.md')),/explicit owner authority for the exact closure or a/);
});

test('writer recovery preserves custody across reuse and fresh-worktree fallback',()=>{
 const canonical=read(path.join(skill,'references/workhorse-recovery.md'));
 const portable=read(path.join(skill,'briefs/references/workhorse-recovery.md'));
 for(const [name,text] of [['canonical',canonical],['portable',portable]]){
  const normalized=text.replace(/\s+/g,' ');
  assert.match(normalized, /A refused target transfer does not by itself rule out a new isolated worktree/);
  assert.match(normalized, /snapshot as a copy, not a transfer or proof of writer release/);
  assert.match(normalized,/never pass a different clone off as the original checkout/,name+' lost the clone-stand-in refusal');
  assert.match(normalized,/## Scope This contract governs \*\*writer recovery\*\*/,name+' lost the writer-recovery scope');
  assert.match(normalized,/It does not govern a cross-seat responsibility transfer/,name+' lost the cross-seat exclusion');
  assert.match(normalized,/It never implements same-checkout writer recovery/,name+' lost the lane non-substitution rule');
  assert.match(normalized,/Same harness and model are allowed, not required/,name+' retained a same-tuple-only recovery rule');
  assert.match(normalized,/different harness, model or effort needs an exact owner-selected current-turn tuple/,name+' lost owner selection for a changed successor tuple');
  assert.match(normalized,/acp_send_child_task` with `reopen_child_id`/,name+' lost the exact-successor native route');
  assert.match(normalized,/acp_prepare_child_transfer` with the exact source child and history head/,name+' lost writer transfer preparation');
  assert.match(normalized,/acp_dispatch_child_transfer` with the transfer ID, a fresh `intent_id`/,name+' lost writer transfer dispatch evidence');
  assert.match(normalized,/acp_settle_child_transfer` and the dispatch intent ID/,name+' lost writer transfer settlement');
  assert.match(normalized,/native writable send still has no existing-target-path field/,name+' invented a target-path input');
  assert.match(normalized,/source marked `reconciliation-required` remains fenced until the host records a release for that exact writer and verifies its retained checkout/,name+' weakened the reconciliation fence');
  assert.match(normalized,/shared source default remains `dispatchCapabilities.targetTransfer: false`/,name+' claimed global enablement');
  assert.doesNotMatch(normalized,/Fresh Same-Kind Successor|Writer Reassignment Is Operationally Held|transfer route is read-only/,name+' retained stale recovery guidance');
 }
 const design=read(path.join(repo,'docs/acp-session-terminal-resume.md'));
  assert.match(design, /cross-seat responsibility transfer/);
  assert.match(design, /workhorse-recovery\.md/, "name the same-checkout recovery contract");
  assert.match(design, /for same-checkout writer recovery/);
  assert.match(design, /\*\*custody identity\*\*/);
  assert.match(design, /A clone has a separate custody identity/);
});

test('native parallel examples execute in fresh async cells with only the advertised host globals',async()=>{
 const files=['references/parallel-dispatch.md','briefs/references/parallel-dispatch.md'];const durable=new Map();
 for(const file of files){const cells=[...read(path.join(skill,file)).matchAll(/```js\n([\s\S]*?)\n```/g)].map(m=>m[1]);assert.equal(cells.length,2);
  for(const code of cells){assert.ok(code.startsWith('// @exec: '));const directive=JSON.parse(code.split('\n')[0].slice(10));assert.equal(directive.yield_time_ms,1000);assert.doesNotMatch(code,/\b(?:require|process|console|Buffer|return|import)\b/);
   for(const isError of [false,true]){const events=[];const sensitive='private-fixture-value';
    const receipt={isError,content:[{type:'text',text:JSON.stringify({childId:sensitive,report:sensitive,source:sensitive})}]};
    const context=vm.createContext({console:undefined,tools:{mcp__codex_app__acp_send_child_task:async args=>{events.push('native');assert.equal(args.target_mode,'read-only');return receipt;}},store:(k,v)=>{events.push('store');assert.equal(v,receipt);durable.set(k,v);},load:k=>durable.get(k),text:v=>{events.push('text');assert.equal(v.includes(sensitive),false);assert.deepEqual(JSON.parse(v),{stored:true,toolError:isError});}});
    await new vm.Script('(async()=>{'+code+'\n})()').runInContext(context);assert.deepEqual(events,['native','store','text']);assert.equal(vm.runInContext('typeof process',context),'undefined');
   }
  }
 }
});
