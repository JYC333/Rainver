import {mkdir,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {expect,it} from 'vitest';
import {recordWorkspaceLaunch} from '../src/modules/projectFolders/executionWorkspaces.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {accepted,advance,commit,daemonModule,git,LOCATION,openTurn,row,runJobs,SPACE,state,useWorkspaceMergeFixture} from './support/workspaceMergeFixture.js';

const db=useWorkspaceMergeFixture(import.meta.filename);
const basis=async(id:string)=>(await db.pool.query('SELECT base_commit,source_commit FROM workspace_change_sets WHERE id=$1',[id])).rows[0];
const runFor=(id:string)=>new PgRunRepository(db.pool).getRun(SPACE,id).then(run=>run!);

it.each([
 {edits:'uncommitted',report:true,extra:true,lostRetry:true},
 {edits:'committed',report:true,extra:false,lostRetry:false},
 {edits:'uncommitted',report:false,extra:false,lostRetry:true},
 {edits:'committed',report:false,extra:true,lostRetry:true,legacy:true},
 {edits:'checkpointed',report:true,extra:true,lostRetry:false},
] as const)('publishes $edits work before the retry (first report: $report, retry edits: $extra, lost retry report: $lostRetry)',async({edits,report,extra,lostRetry,...options})=>{
 const first=await openTurn();
 const initial=await first.launchReport(),run=await runFor(first.runId);
 if(report)await recordWorkspaceLaunch(db.pool,run,initial);
 await first.write('code.txt','first launch\n',edits==='committed'?'Implement code':undefined);
 if(edits==='checkpointed')await first.save();
 else first.release();
 if('legacy' in options){
  const receipt=join(process.env.RAINVER_HOST_CONFIG_DIR!,'workspace-launches',`${first.runId}:${first.workspaceId}:g${initial.generation}`);
  const {first_launch:_,...legacyReport}=initial;
  await rm(`${receipt}:first.json`);
  await writeFile(`${receipt}.json`,JSON.stringify(legacyReport));
  await writeFile(`${receipt}:s${initial.launch_sequence}.json`,JSON.stringify(legacyReport));
 }

 const retry=await openTurn({retryRunId:first.runId});
 const latest=await retry.launchReport();
 expect(latest.launch_sequence).toBeGreaterThan(initial.launch_sequence!);
 expect(latest.start_commit).not.toBe(initial.start_commit);
 if(extra)await retry.write('guide.txt','retry launch\n','Document code');
 if(!lostRetry)await recordWorkspaceLaunch(db.pool,run,latest);
 // When a known launch was superseded, the first settlement records the
 // newer launch; the next settles that exact sequence.
 if(report&&lostRetry)await retry.save();
 await retry.end();
 await recordWorkspaceLaunch(db.pool,run,initial);
 expect(await basis(first.changeSetId)).toEqual({base_commit:initial.start_commit,source_commit:retry.git('rev-parse','HEAD')});
 expect(await state(first.changeSetId)).toBe('open');

 const merge=await accepted(first.changeSetId);
 await advance(merge.id);
 expect((await row(first.changeSetId)).status).toBe('merged');
 expect(git('show','dev:code.txt')).toBe('first launch');
 if(extra)expect(git('show','dev:guide.txt')).toBe('retry launch');
});

it('refuses native prepare and launch recording when the first receipt cannot be recovered',async()=>{
 const first=await openTurn();
 const launch=await first.launchReport();
 await first.write('code.txt','preserved\n');
 first.release();
 const receipt=join(process.env.RAINVER_HOST_CONFIG_DIR!,'workspace-launches',`${first.runId}:${first.workspaceId}:g${launch.generation}`);
 await rm(`${receipt}:first.json`);
 await rm(`${receipt}:s${launch.launch_sequence}.json`);
 // A legacy report with a skipped sequence carries no proof of the first start.
 const {first_launch:_,...legacy}=launch;
 await writeFile(`${receipt}.json`,JSON.stringify({...legacy,launch_sequence:launch.launch_sequence!+1}));
 const retry=await openTurn({retryRunId:first.runId});
 try{
  const latest=await retry.launchReport();
  expect(latest.first_launch).toBeNull();
  await expect(recordWorkspaceLaunch(db.pool,await runFor(first.runId),latest)).rejects.toThrow('workspace_first_launch_identity_missing');
  const attempt=await retry.act('prepare');
  expect(attempt.progress).toMatchObject({error:'workspace_first_launch_identity_missing'});
  expect(await basis(first.changeSetId)).toEqual({base_commit:null,source_commit:null});
  expect(await row(first.changeSetId)).toBeUndefined();
  expect(retry.git('show','HEAD:code.txt')).toBe('preserved');
  expect(git('rev-parse','dev')).toBe(launch.start_commit);
 }finally{retry.release();}
});

it('sets the first launch after idle synchronization as the new batch base',async()=>{
 const first=await openTurn();
 await first.write('code.txt','previous batch\n','Previous batch');
 await first.end();
 await advance((await accepted(first.changeSetId)).id);
 const moved=await commit('upstream.txt','target only\n','Advance target');
 const next=await openTurn();
 const launch=await next.launchReport();
 expect(launch.start_commit).toBe(moved);
 await next.write('guide.txt','current batch\n','Current batch');
 await next.end();
 expect(await basis(next.changeSetId)).toMatchObject({base_commit:moved});
 await advance((await accepted(next.changeSetId)).id);
 expect(git('show','dev:guide.txt')).toBe('current batch');
 expect(git('show','dev:upstream.txt')).toBe('target only');
});

it('recovers a lost report during native prepare and publishes the entire batch after an explicit rebase',async()=>{
 const first=await openTurn();
 await first.write('code.txt','first launch\n');
 first.release();
 const retry=await openTurn({retryRunId:first.runId});
 await retry.write('guide.txt','retry launch\n','Document code');
 const onto=await commit('upstream.txt','target only\n','Advance target');
 try{
  const {progress}=await retry.act('prepare',{publication:{strategy:'rebase'}});
  expect(progress).toMatchObject({status:'prepared'});
  expect(await basis(retry.changeSetId)).toMatchObject({base_commit:onto});
  const tip=progress.commit as string;
  expect(retry.git('show',`${tip}:code.txt`)).toBe('first launch');
  expect(retry.git('show',`${tip}:guide.txt`)).toBe('retry launch');
  const published=await retry.act('publish',{verification:{commit:tip,checks:[],note:'Checked both files'}});
  expect(published.progress).toMatchObject({status:'merged'});
  expect(git('show','dev:code.txt')).toBe('first launch');
  expect(git('show','dev:guide.txt')).toBe('retry launch');
 }finally{retry.release();}
});

it.each(['before receipt','restoring ignored files'])('settles a takeover interrupted %s with no third launch',async(point)=>{
 const first=await openTurn();
 const initial=await first.launchReport();
 await recordWorkspaceLaunch(db.pool,await runFor(first.runId),initial);
 await first.write('code.txt','saved from the first launch\n');
 first.release();
 const config=process.env.RAINVER_HOST_CONFIG_DIR!;
 const {setDurableIoForTest}=await daemonModule('durableFile');
 const next=initial.launch_sequence!+1;
 const ignoredPath=join(config,'task-worktrees-quarantine',LOCATION);
 let backedUp=false,blockedRestore=false;
 const restore=setDurableIoForTest({async rename(from:string,to:string){
  const versioned=to.endsWith(`:s${next}.json`);
  if(versioned&&point==='before receipt')throw new Error('interrupted receipt');
  await rename(from,to);
  if(versioned&&point==='restoring ignored files'){
   // Takeover may already have used this directory. Break it only after the
   // new receipt is on disk, so the failure is in ignored-file restoration.
   await mkdir(dirname(ignoredPath),{recursive:true});
   backedUp=await rename(ignoredPath,`${ignoredPath}.test-backup`).then(()=>true,(error:NodeJS.ErrnoException)=>{
    if(error.code==='ENOENT')return false;
    throw error;
   });
   await writeFile(ignoredPath,'cannot restore into this path');blockedRestore=true;
  }
 }});
 try{
  await expect(openTurn({retryRunId:first.runId})).rejects.toThrow(point==='before receipt'?/interrupted receipt/:/ENOTDIR/);
 }finally{
  restore();
  if(blockedRestore)await rm(ignoredPath,{force:true});
  if(backedUp)await rename(`${ignoredPath}.test-backup`,ignoredPath);
 }
 await first.end();
 await runJobs('execution_workspace_checkpoint');
 const binding=(await db.pool.query('SELECT launch_sequence,checkpoint_state FROM execution_workspace_runs WHERE run_id=$1',[first.runId])).rows[0];
 expect(binding).toEqual({launch_sequence:next,checkpoint_state:'saved'});
 const {readTaskRecord}=await daemonModule('taskWorktree');
 const {workspaceWorktreeKey}=await daemonModule('worktreeIdentity');
 expect(await readTaskRecord(LOCATION,workspaceWorktreeKey({id:initial.id,generation:initial.generation}))).toBeNull();
 await advance((await accepted(first.changeSetId)).id);
 expect((await row(first.changeSetId)).status).toBe('merged');
 expect(git('show','dev:code.txt')).toBe('saved from the first launch');
 const following=await openTurn();
 try{expect(following.git('show','HEAD:code.txt')).toBe('saved from the first launch');}
 finally{following.release();}
});
