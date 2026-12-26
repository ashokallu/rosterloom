#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { checkSocketWorkspace, createSocketWorkspace } from '../.codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs';

const script=fileURLToPath(import.meta.url);
const repo=path.resolve(path.dirname(script),'..');
const { runGuardedCommand, runtimeReport }=createRequire(import.meta.url)(
  '../.codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js');
const commands=[
  ['/usr/bin/python3','-B','-m','unittest','scripts/test_build_runner.py','scripts/test_owner_terminal.py','scripts/test_preserve_build_evidence.py'],
  [process.execPath,'--test','scripts/lib/build-workflow-durable-state.test.mjs',
    'scripts/lib/acp-upgrade-cleanup.test.mjs',
    'scripts/ci/custom-build-guard.test.js',
    'scripts/test-agent-doc-contracts.mjs','scripts/ui-preview.test.mjs',
    'linux-features/acp-task-ui/host-credential-expiry.test.mjs',
    'linux-features/acp-task-ui/host-native-origin.test.js'],
  [process.execPath,'scripts/validate-agent-workflows.mjs'],
];

if(process.argv.length===3&&process.argv[2]==='--list'){
  console.log(JSON.stringify({commands,executesTests:false,providerModelPrompts:0}));
}else if(process.argv.length===3&&process.argv[2]==='--internal-checks'){
  checkSocketWorkspace(process.env.TMPDIR);
  for(const [command,...args] of commands){
    // Python fixtures resolve Node from PATH too. Keep them on this runner's
    // concrete Node binary rather than resolving a version-manager shim to mise.
    const result=spawnSync(command,args,{cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',
      PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH??'')},stdio:'inherit'});
    if(result.status!==0){
      console.error(JSON.stringify({state:'MAINTAINER_CHECK_FAILED',command,args,exitCode:result.status,signal:result.signal}));
      process.exitCode=1;break;
    }
  }
}else if(process.argv.length!==2){
  console.error('Usage: node scripts/check-maintainer-workflows.mjs [--list]');process.exitCode=1;
}else{
  let workspace, run;
  const previousTmpdir=process.env.TMPDIR;
  try{
    const root=process.env.CODEX_MAINTAINER_TMP_ROOT??process.env.XDG_CACHE_HOME??path.join(os.homedir(),'.cache');
    workspace=createSocketWorkspace(root);
    const before=fs.lstatSync(workspace.tmpdir);
    const evidenceRoot=path.join(process.env.XDG_STATE_HOME??path.join(os.homedir(),'.local/state'),
      'rosterloom/maintainer-checks');
    fs.mkdirSync(evidenceRoot,{recursive:true,mode:0o700});
    const evidenceStat=fs.lstatSync(evidenceRoot);
    if(!path.isAbsolute(evidenceRoot)||fs.realpathSync(evidenceRoot)!==evidenceRoot||!evidenceStat.isDirectory()||
        evidenceStat.uid!==process.getuid()||(evidenceStat.mode&0o077))throw Error('Private canonical maintainer evidence root required');
    run=fs.mkdtempSync(path.join(evidenceRoot,'run-'));
    console.log(JSON.stringify({state:'MAINTAINER_CHECK_WORKSPACE_READY',...workspace,evidence:run}));
    const appRoot=fs.existsSync('/opt/rosterloom')?'/opt/rosterloom':null;
    const runtime=runtimeReport(appRoot,false);
    process.env.TMPDIR=workspace.tmpdir;
    const result=await runGuardedCommand({phase:'js-skill-validation',repo,
      roles:[{name:'tmpdir',path:workspace.tmpdir},{name:'eval_workspace',path:run}],
      logFile:path.join(run,'checks.log'),appRoot,requireRunning:(runtime?.main_count??0)>0,
      command:process.execPath,commandArguments:[script,'--internal-checks']});
    fs.writeFileSync(path.join(run,'guard.json'),JSON.stringify(result.report,null,2)+'\n',{flag:'wx',mode:0o600});
    if(result.exitCode!==0||!result.report.ok||result.report.attention_required||result.report.process_group_empty!==true)
      throw Error('Guarded maintainer checks stopped; inspect '+run);
    const after=fs.lstatSync(workspace.tmpdir);
    if(before.dev!==after.dev||before.ino!==after.ino||after.isSymbolicLink()||fs.realpathSync(workspace.tmpdir)!==workspace.tmpdir)
      throw Error('Maintainer workspace identity changed');
    // Fixtures own their contents. Do not recursively discard unknown residue.
    fs.rmdirSync(workspace.tmpdir);
    console.log(JSON.stringify({state:'MAINTAINER_WORKFLOWS_PASSED',workspaceRemoved:true,evidence:run,providerModelPrompts:0}));
  }catch(error){
    console.error(JSON.stringify({state:'MAINTAINER_WORKFLOWS_STOPPED',reason:String(error),retainedWorkspace:workspace?.tmpdir??null,evidence:run??null}));
    process.exitCode=1;
  }finally{
    if(previousTmpdir===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=previousTmpdir;
  }
}
