import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {saveConfig} from '../src/config.js';
import {executeWorkspaceIntegration} from '../src/workspaceIntegration.js';
import type {HostServerFrameOf} from '@rainver/protocol';

/**
 * A rebase plan prepared without an Agent session, over a real repository: the
 * batch's commits are replayed into the integration's own candidate worktree,
 * and `finish` publishes that chain — never the candidate, never a squash.
 */
let sandbox:string,root:string,base:string,mergeId:string,ref:{id:string;generation:number};
const location='folder-controlled',author={name:'Agent',email:'agent@example.test'};
const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
async function commit(file:string,text:string,message:string){await writeFile(join(root,file),text);git('add','.');git('commit','-qm',message);return git('rev-parse','HEAD');}
/** Commits on a branch of their own, as a conversation worktree saved them; the checkout returns to dev. */
async function batch(files:Array<[string,string,string]>,from='dev'){
 git('checkout','-q','-b',`work-${randomUUID()}`,from);const commits:string[]=[];
 for(const f of files)commits.push(await commit(...f));
 git('checkout','-q','dev');return commits;
}
const call=(action:'preview'|'prepare'|'seal'|'finish'|'preserve',source:string,extra:Partial<HostServerFrameOf<'workspace_integration'>>={})=>executeWorkspaceIntegration(root,{type:'workspace_integration',request_id:randomUUID(),
 workspace:{kind:'location',workspace_location_id:location,execution_workspace:{...ref,integration_id:mergeId}},source_commit:source,base_commit:base,target_ref:'refs/heads/dev',action,author,message:'Batch summary',...(action==='prepare'?{publication_strategy:'rebase' as const}:{}),...extra} as HostServerFrameOf<'workspace_integration'>);
type Prepared=Awaited<ReturnType<typeof call>>&{publication?:{strategy:string;chain_tip:string;chain_length:number}};
const finish=(source:string,prepared:Prepared)=>call('finish',source,{onto_commit:prepared.onto_commit!,candidate_commit:prepared.candidate_commit!,publication_strategy:'rebase',publication_chain_tip:prepared.publication!.chain_tip,publication_chain_length:prepared.publication!.chain_length});
beforeEach(async()=>{
 sandbox=await realpath(await mkdtemp(join(tmpdir(),'rainver-controlled-')));root=join(sandbox,'repo');const config=join(sandbox,'host');await mkdir(root);await mkdir(config);
 process.env.RAINVER_HOST_CONFIG_DIR=config;ref={id:randomUUID(),generation:1};mergeId=randomUUID();
 await saveConfig({server_url:'http://localhost:1',host_id:'host',trust:'trusted',token:'test',workspaces:{[location]:root}});
 git('init','-q','-b','dev');git('config','user.name','Writer');git('config','user.email','writer@example.test');
 base=await commit('file.txt','base\n','initial');
});
afterEach(async()=>{delete process.env.RAINVER_HOST_CONFIG_DIR;await rm(sandbox,{recursive:true,force:true});});

it('publishes the batch commits themselves when the target has not moved, and a repeat answers the same',async()=>{
 const [first,tip]=await batch([['a.txt','a\n','feat: first'],['b.txt','b\n','feat: second']]);
 const prepared=await call('prepare',tip!) as Prepared;
 expect(prepared,JSON.stringify(prepared)).toMatchObject({ok:true,outcome:'rebased',onto_commit:base,publication:{strategy:'rebase',chain_tip:tip,chain_length:2}});
 expect(prepared.candidate_commit).not.toBe(tip);
 expect(git('rev-parse',`${prepared.candidate_commit}^{tree}`)).toBe(git('rev-parse',`${tip}^{tree}`));
 expect(await call('prepare',tip!)).toEqual(prepared);
 expect(git('rev-parse','dev')).toBe(base);
 expect(await call('seal',tip!,{candidate_commit:prepared.candidate_commit!})).toMatchObject({ok:true});
 expect(await finish(tip!,prepared)).toMatchObject({ok:true,outcome:'merged',candidate_commit:tip});
 expect(git('rev-parse','dev')).toBe(tip);expect(git('rev-parse','dev^')).toBe(first);
 // A lost reply is answered again without publishing anything else.
 expect(await finish(tip!,prepared)).toMatchObject({ok:true,outcome:'merged',candidate_commit:tip});
});

it('replays onto a moved target with authors and messages, leaving a private baseline behind',async()=>{
 const [baseline]=await batch([['private.txt','the person\'s own note\n','private baseline']]);
 const [,tip]=await batch([['a.txt','a\n','feat: first'],['b.txt','b\n','feat: second']],baseline);
 base=baseline!;const moved=await commit('t.txt','t\n','target moved');
 const prepared=await call('prepare',tip!) as Prepared;
 expect(prepared,JSON.stringify(prepared)).toMatchObject({ok:true,outcome:'rebased',onto_commit:moved,publication:{chain_length:2}});
 expect(prepared.publication!.chain_tip).not.toBe(tip);
 // The unpublished chain stays reachable from the candidate until that is released.
 git('merge-base','--is-ancestor',prepared.publication!.chain_tip,`refs/heads/rainver/workspace-${ref.id}-g1-integration-${mergeId}`);
 expect(await finish(tip!,prepared)).toMatchObject({ok:true,outcome:'merged'});
 expect(git('log','--reverse','--format=%s|%an|%cn',`${moved}..dev`).split('\n')).toEqual(['feat: first|Writer|Agent','feat: second|Writer|Agent']);
 expect(git('ls-tree','--name-only','dev').split('\n')).toEqual(['a.txt','b.txt','file.txt','t.txt']);
});

it('answers a conflict without a resolution worktree, and prepares again after a target move',async()=>{
 const [tip]=await batch([['file.txt','agent\n','feat: edit']]);
 const prepared=await call('prepare',tip!) as Prepared;
 const moved=await commit('file.txt','target\n','target edit');
 // The verified candidate is stale: the target CAS refuses it.
 expect(await finish(tip!,prepared)).toMatchObject({ok:true,outcome:'main_moved'});
 expect(await call('prepare',tip!)).toMatchObject({ok:true,outcome:'conflict',onto_commit:moved,candidate_commit:null,conflicted_files:['file.txt']});
 expect(git('rev-parse','dev')).toBe(moved);expect(await readFile(join(root,'file.txt'),'utf8')).toBe('target\n');
});

it('refuses saved conflict markers and secret-like paths, and reports a batch the target already holds',async()=>{
 const [marked]=await batch([['file.txt','<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n','half resolved']]);
 expect(await call('prepare',marked!)).toMatchObject({ok:false,error:'native_candidate_has_unresolved_changes'});
 mergeId=randomUUID();
 const [,removed]=await batch([['.env','KEY=1\n','adds a secret'],['.env','','empties it']]);
 expect(await call('prepare',removed!)).toMatchObject({ok:false,error:'native_publication_chain_path_not_allowed'});
 mergeId=randomUUID();
 const [picked]=await batch([['a.txt','a\n','feat: picked']]);
 await commit('t.txt','t\n','target moved');git('cherry-pick',picked!);
 expect(await call('prepare',picked!)).toMatchObject({ok:true,outcome:'no_changes'});
});

it('keeps the person\'s overlapping uncommitted edit and publishes nothing over it',async()=>{
 const [tip]=await batch([['file.txt','agent\n','feat: edit']]);
 const prepared=await call('prepare',tip!) as Prepared;
 await writeFile(join(root,'file.txt'),'the person is editing\n');
 expect(await finish(tip!,prepared)).toMatchObject({outcome:'waiting_local_changes',conflicted_files:['file.txt']});
 expect(git('rev-parse','dev')).toBe(base);expect(await readFile(join(root,'file.txt'),'utf8')).toBe('the person is editing\n');
});

it('previews by the same rules without a ref, a candidate or a worktree, whatever the checkout holds',async()=>{
 const [first,tip]=await batch([['a.txt','a\n','feat: first'],['file.txt','agent\n','feat: second']]);
 await writeFile(join(root,'file.txt'),'the person is typing\n');
 const observed=()=>[git('for-each-ref'),git('worktree','list'),git('status','--porcelain')].join('\n'),before=observed();
 const preview=(source:string)=>call('preview',source,{publication_strategy:undefined});
 expect(await preview(tip!)).toEqual({ok:true,outcome:'rebased',main_branch:'dev',onto_commit:base,candidate_commit:null,conflicted_files:[],error:null});
 expect(observed()).toBe(before);
 git('checkout','-q','file.txt');const moved=await commit('file.txt','target\n','target edit'),later=observed();
 expect(await preview(tip!)).toMatchObject({ok:true,outcome:'conflict',onto_commit:moved,conflicted_files:['file.txt'],stopped_commit:tip});
 expect(await preview(first!)).toMatchObject({ok:true,outcome:'rebased',onto_commit:moved});
 git('cherry-pick',first!);expect(await preview(first!)).toMatchObject({ok:true,outcome:'no_changes'});git('reset','-q','--hard',moved);
 const [marked]=await batch([['m.txt','<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n','half resolved']]);
 expect(await preview(marked!)).toMatchObject({ok:false,error:'native_candidate_has_unresolved_changes'});
 expect(await call('preview',tip!,{target_ref:'refs/heads/gone'})).toMatchObject({ok:false,error:'integration_target_missing'});
 expect(await preview('0'.repeat(40))).toMatchObject({ok:false});
 expect(observed().split('\n').filter(line=>!line.includes('refs/heads/work-'))).toEqual(later.split('\n').filter(line=>!line.includes('refs/heads/work-')));
});
