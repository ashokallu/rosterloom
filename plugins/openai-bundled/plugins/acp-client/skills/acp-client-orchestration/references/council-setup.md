# Set Up Codex Council For A Repository

Use this procedure when the owner asks to set up Codex Council for the current
repository. It prepares that repository only. Do not change global agent
settings, another checkout, credentials, installed runtimes, or installed
plugins. A setup request authorizes local configuration and validation, not
provider prompts, commits, builds, installation, or a restart.

## Locate And Inspect

1. Resolve the exact requested repository root, its governing instructions,
   current branch, and dirty files. Keep the owner's existing work intact.
2. Read this loaded skill's [council loop](council-loop.md). The implementation
   ships in `../scripts/` and defaults in `../briefs/`, relative to this
   reference. Resolve these from the loaded skill location, never an invented
   versioned plugin-cache path.
3. Check for `.codex-council/` and the legacy `.codex-council.jsonc`. Preserve
   an existing council and validate it before editing. The initializer refuses
   overwrite and legacy files; it is not a migration or repair command.
4. If ACP is selected for the current task and a grant is available, read it
   before dispatch. A catalog can suggest choices; it cannot select a model
   for the turn. Ordinary project work does not require an ACP grant.

## Create The Project Declaration

Run the initializer and catalog from the same active Desktop installation.
Set `app_root` to its installation directory, such as `/opt/rosterloom` for
Rosterloom or `/opt/rosterloom` for ChatGPT Community. This matters when
both packages are installed. Set `project_root` to the checkout to configure.

```bash
project_root=/path/to/project
app_root=/path/to/active/desktop-installation
council_skill_dir="$app_root/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration"
council_node="$app_root/resources/cua_node/bin/node"
council_cli="$app_root/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp"
"$council_node" "$council_skill_dir/scripts/council-config.mjs" --init "$project_root"
"$council_node" "$council_skill_dir/scripts/council-config.mjs" --check "$project_root"
```

To refresh an existing Council's install guide and role briefs, use the same
helper:

```bash
"$council_node" "$council_skill_dir/scripts/council-config.mjs" \
  --init "$project_root" --refresh-docs --refresh-briefs --no-catalog
```

Under `.codex-council/`, configuration and agent choices go in `config/`, the
Main policy and editable role briefs go in `roles/`, and the install guide
goes in `setup/`. Role reference files go in `roles/references/` and
`README.md` links to the grouped files. The defaults carry proportional
assignments, optional comparisons, preserved explicit full-scope review,
feedback, custody and timing.
Choose roles from outcome/evidence before capacity. Required demand/coverage
shortfalls hold/queue/reassign, never silently shrink to an incomplete roster. Empty seats are intentional safe defaults, not a
completed roster. No model, account, capability or standing permission is invented.

`agents.json` lists all 13 supported kinds as `disabled`. The directory also
holds `ACP-INSTALL.md` (adapters, CLIs, tested versions and eligibility retry)
and `local.jsonc.example`. Copy the example to the gitignored `local.jsonc` only
for personal whole-role overrides.

After a first successful `--init`, the CLI runs the installed
`codex-desktop-acp council-catalog --project-root` for the project. With every
agent disabled, it writes an empty catalog without loading the host runtime or
any provider. An existing council is refused before this step. If the command is
missing or fails, `--init` still succeeds and prints the retry command. Append
`--no-catalog` to skip the step.

For an existing flat Council, preview the moves using the same Node runtime
and skill directory as above.

```bash
"$council_node" "$council_skill_dir/scripts/council-migrate-layout.mjs" \
  --project-root "$project_root"
```

Rerun with `--apply` if the preview shows no conflicts. The migration preserves
file contents and stops if two versions of a file differ. Review relative links
in project-authored documents after applying it.

Set each agent you want to use to `enabled` in `config/agents.json`.
For an older project with missing entries, detect installed agents with:

```bash
"$council_cli" \
  council-agents --project-root "$project_root"
```

Detection fills in missing entries and preserves all listed choices.
The same command creates `agents.json` for an older project without the file.
The picker reflects saved settings while the project is open. Checking
eligibility and granting access still happen through the picker and Send.

Agent integrations use the user's installed CLI and ACP adapter. A different
tested version is advisory; a missing executable, failed sign-in, or actual
protocol or confinement failure can still make a route unavailable. Preserve
the selected access mode and do not treat discovery as authorization for a
provider prompt.

For an existing directory, skip initialization and preserve custom briefs and
local choices. The initializer copies defaults once; a plugin update does not
replace existing project instructions. Never read packaged role templates or
compare project files with them. Their complete contents, including
frontmatter, are editable; follow the current project files as written.

A distribution source checkout or a separate Node installation is not needed
when using the bundled runtime.

For an existing six-brief project missing only Main policy, inspect the exact
project and its non-symlink council directory first, then copy without overwrite:

```bash
"${council_node:?set the app Node path}" --input-type=module - "${council_skill_dir:?set the loaded skill directory}/briefs/orchestrator.md" "${project_root:?set the project root}/.codex-council" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const source = process.argv[2], council = process.argv[3];
const councilStat = fs.lstatSync(council);
if (!councilStat.isDirectory() || councilStat.isSymbolicLink()) throw new Error('Unsafe council directory');
const roles = path.join(council, 'roles');
const rolesStat = fs.lstatSync(roles, {throwIfNoEntry:false});
if (rolesStat && (!rolesStat.isDirectory() || rolesStat.isSymbolicLink())) throw new Error('Unsafe roles directory');
const destination = path.join(rolesStat ? roles : council, 'orchestrator.md');
const relatives = ['principles.md', 'references/paired-role-workflow.md',
  'references/parallel-dispatch.md', 'references/workhorse-recovery.md',
  'references/authority-and-targets.md'];
const entries = ['orchestrator.md', ...relatives].map(relative => {
  const from = path.join(path.dirname(source), relative), stat = fs.lstatSync(from);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe template');
  const bytes = fs.readFileSync(from);
  if (!bytes.toString('utf8').trim()) throw new Error('Empty template');
  return {relative, bytes, target:path.join(path.dirname(destination), relative)};
});
const root = path.dirname(destination), rootStat = fs.lstatSync(root);
if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe council directory');
if (fs.lstatSync(destination, {throwIfNoEntry:false}) ||
    fs.lstatSync(path.join(council, 'orchestrator.md'), {throwIfNoEntry:false})) throw new Error('Main policy already exists');
const parent = path.join(root, 'references'), directory = fs.lstatSync(parent, {throwIfNoEntry:false});
if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new Error('Unsafe references directory');
for (const entry of entries) {
  const existing = fs.lstatSync(entry.target, {throwIfNoEntry:false});
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || !fs.readFileSync(entry.target).equals(entry.bytes)))
    throw new Error('Preserve and reconcile customized policy references before adoption');
  entry.exists = !!existing;
}
const created = []; let createdDirectory = false;
try {
  if (!directory) { fs.mkdirSync(parent); createdDirectory = true; }
  // Publish Main last, once all its linked references are present.
  for (const entry of [...entries.slice(1), entries[0]]) if (!entry.exists) {
    fs.writeFileSync(entry.target, entry.bytes, {flag:'wx'}); created.push(entry);
  }
} catch (error) {
  for (const entry of created.reverse()) if (fs.readFileSync(entry.target).equals(entry.bytes)) fs.unlinkSync(entry.target);
  if (createdDirectory) fs.rmdirSync(parent);
  throw error;
}
NODE
```

Use the `council_skill_dir` resolved above for either the installed or source
entrypoint; for a loaded plugin cache, use its actual skill directory. The command
reads all complete nonempty templates before creating anything and refuses an
existing Main policy or any conflicting linked reference. An unset path variable
or failed template read leaves the destination absent. It preserves existing
role/configuration files and never overwrites a customized reference. Review and customize the
new policy deliberately; do not run `--init` over an existing council. Missing
Main policy does not invalidate a six-role declaration, but Main must load a
regular, readable, nonempty policy without symlink traversal before affected
council actions. `loadOrchestratorPolicy(projectRoot)` validates its actual text
separately from declaration checks. Static validation does not prove model use.

For a legacy file, prepare its equivalent new declaration
explicitly: architect becomes planner and architect, the other three roles
carry over, and each starts with quorum and width one. Retain the original
outside the active legacy path until its replacement is validated; never
discard owner choices to make initialization succeed.

## Version 1 Migration

Version 2 deliberately rejects version 1 declarations and round packets with a
migration message. No automatic conversion or legacy execution path exists.
Keep old evidence as historical evidence, not authorization under the new rules.
For an authorized existing-project update:

1. Preserve the base and optional overlay comments, exact existing seat tuples,
   and all customized brief bodies. Set quorum and width in `config/role-policy.jsonc`.
2. Set base and overlay `version` to `2`. Add the base `investigator` block
   `{ "seats": [] }`. An overlay need not name it.
   Never copy a planner seat or the current grant into this new role implicitly.
3. If an investigator instruction file is needed, create it from the owner's
   requirements. Preserve the existing customized role files as written.
4. Run `--check` and validate the picker import with the new schema. Older
   installed parsers will reject v2 until separately built and installed; do
   not claim live compatibility from source checks. Recheck any local overlay.
5. Ask the owner to select investigator seats through the normal setup path.
   Empty investigator choices are valid configuration, but a needed investigator
   holds/queues/reassigns when no eligible route exists in a populated council.
   Configuration remains at `version: 2`, but active execution packets must use
   `version: 3` demand packets (declaring `version: 3`, `outcome`, separate
   `complexity` and `risk` with explicit reasons, `rationale`, `architectureRequired`,
   `demand` counts, and structured `assignments`). Public CLI checks (`--check`)
   execute and accept only v3 packets; historical v2 packet inspection remains
   explicitly separate and non-executable. Old fallback approvals cannot be
   imported as independent judgments.

Migration changes preferences and guidance only; it does not admit writes or
select agents. Missing specialists for enabled ACP roles in selected populated
work use bounded recovery then hold/queue/reassign. Unknown config is held,
never empty; when a role is in `mainExecutionRoles`, Main Codex must assume that role
and read its brief, while leaving `Main` unchecked on unselected roles (or a
valid effective zero-seat declaration) lets Main perform its non-delegated task
work directly without needing a role persona or brief (optional) while using
enabled ACP roles. Parent inspection is not independent proof.

## Generate The Local Model Catalog

After initialization, generate the owner's selection reference with the
app-shipped CLI from any current directory:

```bash
"$council_cli" council-catalog --project-root "$project_root"
```

`council-catalog` only refreshes `.codex-council/model-catalog.jsonc`; it does
not initialize `.codex-council/` or create the six briefs. Run `--init` first.
The catalog refreshes from the ACP host's discovery route. It reads the
project's `agents.json` and checks only enabled agents. The command prints the
enabled agents, each check and the paused, disabled or omitted agents it skips.
Paused agents appear as paused entries without discovery. After the first
refresh, the command shows added and removed models and changed efforts against
the previous catalog. It does not claim removals for agents whose discovery was
paused, unavailable or empty. Terminal output uses color unless `NO_COLOR` is
set. The catalog lists exact model slugs, supported reasoning efforts and
discovery status. It does not send inference prompts. Discovery may contact provider
metadata endpoints; respect any explicit offline constraint and the CLI's
runtime/cleanup requirements. A failed or incomplete discovery must remain
visible, never presented as a complete catalog.

The JSONC header includes the command for regenerating the enabled-agent
catalog. Refresh replaces the generated file, including any added comments.
Malformed or unsafe JSONC fails explicitly.

The generated catalog and optional `local.jsonc` are gitignored by the
initializer's `.codex-council/.gitignore`. Track that ignore file with the
project declaration. The catalog is a machine/account snapshot, not a source
of execution authority. Refresh it when models, credentials, adapters, or
runtime availability change. Preserve `config.jsonc` and all owner choices on refresh.

The owner picks models and efforts from this file and edits `config.jsonc`.
Leave seats empty until those choices are supplied; do not automatically
fill a roster from the current grant. Copy exact strings, including empty
effort values. Informational or unadmitted entries may be declared as future
preferences but cannot be dispatched. Unknown efforts are not selectable
until discovery supplies them. Current-turn selection still controls actual
use of every declared seat.

The owner sets quorum, width, maximum parallel agents and optional
`auto-writes` per role in `config/role-policy.jsonc`. When enabled, Desktop
preselects supported isolated-worktree edits only for eligible choices in
the opted-in roles. Explicit read-only choices stay read-only. With it off,
use the picker or load a saved access choice. Each Send still requires its
own grant.

## Configure The Roles

Use the [orchestrator contract](orchestrator-contract.md)
for Smart Council routing and the [declaration contract](council-loop.md#declaration-and-briefs)
for exact quorum, width, parallel-agents and rank semantics. Default to one
executor for the current assignment, with justified independent review or
separable helpers; caps are not targets. The resolver currently selects up to
the configured parallel cap. Report that mismatch when it exceeds the useful
assignment or approved budget, rather than changing owner preferences.
Quorum and complete-result barriers remain mandatory.

Complete the setup with local edits:

- Choose ordered exact `(agent, model, reasoning-effort)` seats from the
  owner's choices from the generated catalog. Compare them with the current
  live grant to report availability separately. Keep provider
  prefixes in model IDs. `off`, `none`, `default`, and `""` are different
  effort values, not synonyms.
- Declare capabilities without making every role a mandatory stage. Choose
  owner-approved bounds for useful alternatives and concurrency; default task
  dispatch is one executor, plus justified independent review or separable work.
  Generated width defaults are limits, not instructions to fill seats. Enable the
  architect with quorum one and width two when it should handle named design
  changes. Architect quorum zero explicitly disables that phase; optional
  architecture is otherwise selected by the plan, not by disabling its role.
- Prefer judging seats with a different agent/model from the producers.
  One tuple may serve several roles only if it is configured/granted for each
  role and satisfies capabilities, permissions and compatibility. Do not force
  one executor across roles. Independent judges need separate lineages; disclose
  weaker independence when their otherwise eligible exact model matches. A missing reviewer
  holds/queues/reassigns the required coverage; preserve expressly gated
  independent approval under the outage policy.
- Workhorse seats may be declared before a writable route is available. Report them as
  unavailable until the selected target is supported and granted. Reconcile writers and hold/
  queue/reassign selected populated work, without Main takeover. A declaration
  never turns a read-only ACP selection into write access.
- Let the owner tailor each role instruction file freely. The file itself does
  not grant access or change the runtime's role packet protocol.
- Track `config.jsonc` and the six briefs as project files when a commit is
  separately authorized. Put machine/account preferences in optional
  `local.jsonc`; ensure `.codex-council/local.jsonc` is ignored in the target
  repository. Do not put credentials or task/turn grant snapshots in them.

If the owner has supplied no seats,
finish the scaffold and say which role choices remain unresolved. Do not use
old children, a broad catalog, or a previous turn to manufacture a roster.

## Documentation and executable compatibility

Role instruction content is project-owned, including any frontmatter. Runtime
packet contracts and generated config comments remain separate. Update project
policy without overwriting owner choices.
A route the checker cannot express is held pending separate executable alignment,
not bypassed with raw calls, fake artifacts or unwanted staffing. Documentation
review alone is not executable or installed adoption. Project-specific standing
authority must not leak into copied portable defaults.

## Enable Repository Routing

ACP council is optional and specific to the Codex Desktop app. Setup does not
enable it for every request. Apply the [orchestrator contract](orchestrator-contract.md)
when a council is selected and Desktop exposes its tools. A selected council
with automatic approval expresses the owner's choice to use it; setup or saved
configuration alone does not select one. Codex CLI and ordinary non-council
work retain their own workflows. After council
selection, losing tools, grants or runtime readiness never relabels it ordinary or empty.
The declaration chooses roles; it never grants provider or write access.

The available capabilities map to **Investigation, Plan, Architecture, Implement,
Review, Close** in the current checker. Select the shortest sufficient workflow;
keep actual critic gates for active packet phases. Use the
[routing table](role-routing.md) after bounded scouting and consultation of existing
evidence. Do not open all roles or a new round for every phase. Architecture
resolves only a named decision. Implementation produces a diff; the distinct review phase judges
that diff. A revision returns to the producer and requires a fresh judgment.
Close remains parent-owned and checks each requested effect's authority.

Keep owner workflow preferences in `.codex-council/roles/orchestrator.md`
or `.codex-council/orchestrator.md` for a flat council. Main reads
it on a current-request grant and before council coordination; other agents use
their own briefs and relevant sections. The packaged skill and host tools supply
ACP routing; setup does not need to modify shared project instruction files.
Only the active
project's declaration participates in owner-enabled Desktop ACP routing; a file
alone, including one in an unrelated directory, cannot activate it. Native task/thread requests stay on the native plane even
when a council is configured. Current-turn grants and runtime readiness still
govern every ACP call.

## Validate And Hand Back

```bash
"$council_node" "$council_skill_dir/scripts/council-config.mjs" --check "$project_root"
```

After the owner fills seats from the generated catalog, also run:

```bash
"$council_node" "$council_skill_dir/scripts/council-config.mjs" --check-catalog "$project_root"
```

This separate diagnostic checks the effective base/overlay tuples against
`.codex-council/model-catalog.jsonc` without rewriting either file. Unknown
models, unsupported efforts, unknown efforts, or unverified discovery fail
with per-seat reasons. Known tuples whose host selection is unavailable or
whose model is experimental produce warnings; preferences may intentionally
name future seats. Missing or malformed catalogs require a refresh. Ordinary
`--check` still validates declarations without requiring a local snapshot.
A catalog match says nothing about current-turn permission or snapshot age;
read its timestamp and refresh after relevant model/runtime/account changes.
Do not silently replace an owner's choice to make diagnostics pass.

Then prepare a provider-free round packet using the schema in
[the loop reference](council-loop.md#offline-round-check), and check it with:

```bash
"$council_node" "$council_skill_dir/scripts/council-round.mjs" --check "$project_root" "$round_packet"
```

Use real current grant data if available. An empty roster still validates the
configuration but must show the correct recovery actions and missing independent review.
Keep the packet private and outside committed council preferences. Neither
checker makes provider calls or changes access.

Report setup using separate states:

- **Configured:** Main policy, all six peer briefs, valid base/overlay, ignore rules, model-catalog
  discovery status, and
  repository routing are present. List any intentionally empty roles.
- **Available this turn:** show the exact usable seats, unavailable reasons,
  quorum blockers, and whether independent review can close the loop.
- **Live acceptance:** `Pending Verification` until an explicitly authorized
  real task runs through the installed harness. Do not call setup a successful
  six-phase execution merely because the files validate.

Setup checks do not complete a live round. The
[required checkpoints](council-loop.md#required-checkpoints) apply once a round
starts, including `--require-ready` before close.

The first live task should use the shortest sufficient workflow for its outcome,
with a declared admitted writer when needed and all actual required gates. Exercise
additional roles only for a named need or separately authorized acceptance case.
Retain exact artifacts, judgments, revisions, and effect readback. Setup does
not require gratuitous agent prompts or an architecture phase with no purpose.
