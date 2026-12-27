import {execFileSync} from 'node:child_process';
import {readdirSync} from 'node:fs';
import {cp,lstat,mkdir,mkdtemp,open,readFile,readdir,readlink,realpath,rename,rm,stat,symlink,writeFile,type FileHandle} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

/** Which names a directory lists first is up to the file system, and one attempt
 * reads only the first 512 manifests. So a case can set the order in which the
 * real entries are listed, by prefix; without one it is the file system's own.
 * `before` runs right before a path is opened, looked at, listed, renamed or removed: what it
 * does to the real directory happens in just that moment, and what it throws is the outcome. */
type Call='open'|'lstat'|'opendir'|'rename'|'rm';
const disk=vi.hoisted(()=>({first:[] as string[],before:undefined as ((call:Call,name:string)=>Promise<void>)|undefined}));
vi.mock('node:fs/promises',async importOriginal=>{
 const fs=await importOriginal<typeof import('node:fs/promises')>();
 const name=(path:unknown)=>String(path).split('/').at(-1)!;
 return {...fs,async opendir(...args:Parameters<typeof fs.opendir>){
  // Listed through a handle, whose name is what it is open on.
  if(disk.before)await disk.before('opendir',name(await fs.realpath(args[0])));
  const directory=await fs.opendir(...args),{first}=disk;
  if(!first.length)return directory;
  const entries=[];for await(const entry of directory)entries.push(entry);
  const rank=(e:{name:string})=>{const i=first.findIndex(prefix=>e.name.startsWith(prefix));return i<0?first.length:i;};
  return entries.sort((a,b)=>rank(a)-rank(b));
 },
 async open(...args:Parameters<typeof fs.open>){
  await disk.before?.('open',name(args[0]));
  // This would wait for a writer, in a thread that nothing can end. So it fails instead.
  if(name(args[0])==='manifest.json'&&!(Number(args[1])&fs.constants.O_NONBLOCK)&&await fs.stat(args[0]).then(s=>s.isFIFO(),()=>false))throw new Error('blocked by a FIFO');
  return fs.open(...args);
 },
 async lstat(...args:Parameters<typeof fs.lstat>){await disk.before?.('lstat',name(args[0]));return fs.lstat(...args);},
 async rm(...args:Parameters<typeof fs.rm>){await disk.before?.('rm',name(args[0]));return fs.rm(...args);},
 async rename(...args:Parameters<typeof fs.rename>){await disk.before?.('rename',name(args[0]));return fs.rename(...args);},
 };
});
import {declareIgnoredRoot,governIgnored,preserveIgnoredWorkspaceFiles,resumeIgnoredWorkspace,sweepRetiredIgnored,type IgnoredTransaction} from '../src/workspaceIgnored.js';
import {setDurableIoForTest} from '../src/durableFile.js';
import {isLeaseBusy} from '../src/locationLease.js';

const LOCATION='folder-1',ENV='new unique environment';
let root:string,config:string,dir:string,source:string;
beforeEach(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'rainver-ignored-admission-')));
 config=join(root,'config');source=join(root,'source');dir=join(config,'task-worktrees-quarantine',LOCATION);
 process.env.RAINVER_HOST_CONFIG_DIR=config;
 await mkdir(dir,{recursive:true});await mkdir(source);
 execFileSync('git',['init','-q'],{cwd:source});
 await writeFile(join(source,'.gitignore'),'.env\n');await writeFile(join(source,'.env'),ENV);
});
/** The transaction a case has open, which it ends itself unless it fails. */
let unfinished:IgnoredTransaction|undefined;
const leased=()=>isLeaseBusy(`ignored-quota/${config}/${LOCATION}`);
let durableIo:(()=>void)|undefined;
afterEach(async()=>{disk.before=undefined;durableIo?.();durableIo=undefined;vi.restoreAllMocks();if(leased())await unfinished?.rollback().catch(()=>{});unfinished=undefined;delete process.env.RAINVER_HOST_CONFIG_DIR;await rm(root,{recursive:true,force:true});});

/** Snapshots under the active suffix, as this and earlier Hosts left them. */
async function snapshots(prefix:string,amount:number,patch:Record<string,unknown>={}){
 for(let i=0;i<amount;i++){
  const key=prefix+i,base=join(dir,key+'-preserved-ignored'),shell=patch.state==='rolled_back';
  await mkdir(join(base,'files',...(shell?[]:['build'])),{recursive:true});
  if(!shell)await writeFile(join(base,'files','build','output'),key);
  await writeFile(join(base,'manifest.json'),JSON.stringify({version:2,location_id:LOCATION,workspace_key:key,original_root:source,paths:['build'],state:'preserved',retention:'owner_review',bytes:0,...patch}));
 }
}
const retired=(amount:number,prefix='old-')=>snapshots(prefix,amount,{retired_paths:['build'],retired_at:new Date().toISOString()});
const activeName=(key:string)=>key+'-preserved-ignored',retiredName=(key:string)=>key+'-retired-ignored';
/** A retired snapshot that cannot be renamed, as a mount point cannot. Counts how often that was tried. */
async function busySnapshot(){
 await retired(1,'old-busy');const busy={tried:0};
 disk.before=async(call,name)=>{
  if(call!=='rename'||name!==activeName('old-busy0'))return;
  busy.tried++;throw Object.assign(new Error('EBUSY: resource busy or locked, rename'),{code:'EBUSY'});
 };
 return busy;
}
/** A retired snapshot whose new name something unknown has. */
const takenName=async()=>{await retired(1,'old-taken');const neighbour=join(dir,retiredName('old-taken0'));await mkdir(neighbour);return neighbour;};
/** What a rollback leaves that was interrupted between its record and the removal of its base. */
const shells=(amount:number)=>snapshots('shell-',amount,{state:'rolled_back'});
const names=async(prefix:string,suffix:string)=>(await readdir(dir)).filter(n=>n.startsWith(prefix)&&n.endsWith(suffix));
const migrated=async()=>(await names('old-','-retired-ignored')).length;

/** Preserves the source as its cleanup does. It is repeated only while it answers
 * `workspace_ignored_scan_pending`, and that has to have migrated something each
 * time: so this ends, and a pending answer without progress fails. */
async function preserve(first?:string|string[]){
 for(let pending=0;;pending++){
  const before=await migrated();let refused:string;
  disk.first=[first??[]].flat();
  try{await (await preserveIgnoredWorkspaceFiles(source,config,LOCATION,'waiting')).commit();return {answer:'admitted',pending,migrated:await migrated()};}
  catch(e){refused=(e as Error).message;}
  finally{disk.first=[];}
  // Refused: the only copy of these bytes is still where it was.
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
  if(refused!=='workspace_ignored_scan_pending')return {answer:refused,pending,migrated:await migrated()};
  expect(await migrated()).toBeGreaterThan(before);
 }
}
const preservedEnv=()=>readFile(join(dir,'waiting-preserved-ignored','files','.env'),'utf8');

describe.runIf(process.platform==='linux')('admission of an ignored snapshot',()=>{
 // Exactly how it goes depends on what is listed first: a full quota ends the migration. Where it ends does not.
 it.each([
  {order:'retired first',first:'old-',full:{pending:1,migrated:512},freed:{pending:0}},
  {order:'retired last',first:'live-',full:{pending:0,migrated:0},freed:{pending:1}},
  {order:'as the file system lists them',first:undefined,full:{},freed:{}},
 ])('migrates over 512 retired manifests without spending the 128 active quota or bypassing corrupt slots: $order',async({first,full,freed})=>{
  await retired(600);await snapshots('live-',127);
  const corrupt=join(dir,'live-corrupt-preserved-ignored','manifest.json');
  await mkdir(join(corrupt,'..'));await writeFile(corrupt,'{');
  expect(await preserve(first)).toMatchObject({answer:'workspace_ignored_quota',...full});
  expect(await names('old-','')).toHaveLength(600);

  await governIgnored(config,LOCATION,'discard','live-0',true);
  expect(await preserve(first)).toMatchObject({answer:'admitted',migrated:600,...freed});
  expect(await preservedEnv()).toBe(ENV);
  expect(await names('live-','-preserved-ignored')).toHaveLength(127);
  expect(await readFile(corrupt,'utf8')).toBe('{');
 });

 it('keeps migrated snapshots listed and restorable, and expires them as any retired one',async()=>{
  await retired(600);await snapshots('live-',2);
  expect(await preserve()).toMatchObject({answer:'admitted',migrated:600});
  expect((await governIgnored(config,LOCATION,'list','old-599')).items).toMatchObject([{key:'old-599',retired_paths:['build']}]);
  const restore=join(root,'restored');await mkdir(restore);
  await governIgnored(config,LOCATION,'restore','old-599',false,restore);
  expect(await readFile(join(restore,'build','output'),'utf8')).toBe('old-599');
  // One page may stop early at its I/O time budget. Its durable frontier says whether there is more.
  for(let i=0;i<600;i++)if(await sweepRetiredIgnored(config,LOCATION,Date.now()+31*86400_000)===undefined)break;
  expect(await names('old-','')).toEqual([]);
  expect(await readFile(join(dir,'live-1-preserved-ignored','files','build','output'),'utf8')).toBe('live-1');
  expect(await preservedEnv()).toBe(ENV);
 });

 it('blocks visibly, and not as pending, behind more rollback shells than one attempt reads, until the owner discards some',async()=>{
  await shells(513);
  const before=(await readdir(dir)).sort();
  for(let i=0;i<2;i++)expect(await preserve()).toEqual({answer:'workspace_ignored_quota_inventory_limit',pending:0,migrated:0});
  expect((await readdir(dir)).sort()).toEqual([...before,'waiting-blocked-ignored.json'].sort());
  expect((await governIgnored(config,LOCATION,'list','waiting')).items).toMatchObject([{key:'waiting',blocked_reason:'Error: workspace_ignored_quota_inventory_limit'}]);

  await governIgnored(config,LOCATION,'discard','shell-0',true);
  expect(await preserve()).toMatchObject({answer:'admitted',pending:0});
  expect(await preservedEnv()).toBe(ENV);
  expect(await names('shell-','-preserved-ignored')).toHaveLength(512);
  expect(await names('waiting','-blocked-ignored.json')).toEqual([]);
 });

 it.each([
  // 512 are read: with the shells first, 12 retired ones each time until all that is left fits.
  {left:500,first:'shell-',ends:{answer:'admitted',pending:2,migrated:30}},
  {left:500,first:'old-',ends:{answer:'admitted',pending:1,migrated:30}},
  // The shells alone are too many. What is reached before them is migrated, and then it blocks.
  {left:600,first:'shell-',ends:{answer:'workspace_ignored_quota_inventory_limit',pending:0,migrated:0}},
  {left:600,first:'old-',ends:{answer:'workspace_ignored_quota_inventory_limit',pending:1,migrated:30}},
 ])('is pending only for as long as it migrates: $left shells and 30 retired, $first first',async({left,first,ends})=>{
  await shells(left);await retired(30);
  expect(await preserve(first)).toEqual(ends);
  expect(await names('shell-','-preserved-ignored')).toHaveLength(left);
  expect(await names('old-','')).toHaveLength(30);
 });

 it('does not take an unknown neighbour for progress or replace it, even an empty one',async()=>{
  await snapshots('live-',127);await retired(1);
  const neighbour=join(dir,'old-0-retired-ignored');await mkdir(neighbour);
  expect(await preserve()).toMatchObject({answer:'workspace_ignored_quota',pending:0});
  expect(await readdir(neighbour)).toEqual([]);
  expect(await readFile(join(dir,'old-0-preserved-ignored','files','build','output'),'utf8')).toBe('old-0');
 });

 it.each([
  // The 128th slot is an active snapshot, or a retired one whose new name is taken.
  {slots:'128 active',live:128,neighbour:false,first:'old-'},
  {slots:'127 active and one taken name',live:127,neighbour:true,first:'old-taken'},
  {slots:'127 active and one taken name',live:127,neighbour:true,first:'old-busy'},
 ])('answers a full quota, and not a migration that would fail: $slots, $first first',async({live,neighbour,first})=>{
  await snapshots('live-',live);await retired(3);const busy=await busySnapshot();
  if(neighbour)await takenName();
  const before=(await readdir(dir)).sort();
  expect(await preserve(first)).toEqual({answer:'workspace_ignored_quota',pending:0,migrated:neighbour?1:0});
  expect(busy.tried).toBe(0);
  expect((await readdir(dir)).sort()).toEqual([...before,'waiting-blocked-ignored.json'].sort());
  expect((await governIgnored(config,LOCATION,'list','waiting')).items).toMatchObject([{key:'waiting',blocked_reason:'workspace_ignored_quota'}]);
 });

 it.each(['old-taken','old-busy'])('reports a migration that fails with one slot left, and admits once it works: %s first',async first=>{
  await snapshots('live-',126);const busy=await busySnapshot();const neighbour=await takenName();
  expect(await preserve(first)).toMatchObject({answer:expect.stringMatching(/^EBUSY/),pending:0});
  expect(busy.tried).toBe(1);
  expect((await governIgnored(config,LOCATION,'list','waiting')).items).toMatchObject([{key:'waiting',blocked_reason:expect.stringMatching(/EBUSY/)}]);

  disk.before=undefined;
  expect(await preserve(first)).toMatchObject({answer:'admitted',pending:0});
  expect(await preservedEnv()).toBe(ENV);
  expect(await names('old-busy','')).toEqual(['old-busy0-retired-ignored']);
  expect(await names('old-taken','-preserved-ignored')).toHaveLength(1);
  expect(await readdir(neighbour)).toEqual([]);
 });

 /** Runs `act` once, right before `name` is looked at or renamed, or before that is done for the `nth` time. */
 const once=(call:Call,name:string,act:()=>Promise<unknown>,nth=1)=>{
  let seen=0;disk.before=async(c,n)=>{if(c===call&&n===name&&++seen===nth)await act();};
 };
 /** Something that does not hold the lease takes the new name of old-a0. */
 let taken:number|undefined;
 async function takeA(){const path=join(dir,retiredName('old-a0'));await mkdir(path);taken=(await stat(path)).ino;}
 async function expectBothKept(){
  const path=join(dir,retiredName('old-a0'));
  expect((await stat(path)).ino).toBe(taken);expect(await readdir(path)).toEqual([]);
  expect(await readFile(join(dir,activeName('old-a0'),'files','build','output'),'utf8')).toBe('old-a0');
 }

 it.each([
  {when:'while another name is checked',order:['old-a','old-b'],call:'lstat',name:retiredName('old-b0')},
  {when:'while another one is renamed',order:['old-b','old-a'],call:'rename',name:activeName('old-b0')},
 ] as const)('does not replace an empty directory that takes a new name $when',async({order,call,name})=>{
  await snapshots('live-',126);await retired(1,'old-a');await retired(1,'old-b');
  once(call,name,takeA);
  // 126 and the one that stays: there is a slot left.
  expect(await preserve([...order])).toMatchObject({answer:'admitted',pending:0});
  await expectBothKept();
  expect(await names('old-b','')).toEqual([retiredName('old-b0')]);
 });

 /** Preserves, and returns each attempted migration and each sync of the Location's directory, in order. */
 async function migration(order:string[],expected:Record<string,unknown>,act:(name:string)=>Promise<void>,other?:(call:Call,name:string)=>Promise<void>){
  const steps:string[]=[],location=(await stat(dir)).ino;
  const handle=await open(dir),proto=Object.getPrototypeOf(handle) as typeof handle;await handle.close();
  const sync=proto.sync,spy=vi.spyOn(proto,'sync').mockImplementation(async function(this:typeof handle){
   if((await this.stat()).ino===location)steps.push('sync');return sync.call(this);
  });
  disk.before=async(call,name)=>{await other?.(call,name);if(call==='rename'){steps.push(name);await act(name);}};
  try{expect(await preserve(order)).toMatchObject(expected);}finally{spy.mockRestore();disk.before=undefined;}
  // The receipt of the refusal is written after the admission, with a sync of its own.
  return steps.slice(0,steps.findIndex(step=>step.startsWith('waiting-blocked-ignored.json')));
 }

 it('makes durable what it renamed before a migration fails',async()=>{
  await snapshots('live-',126);await retired(1,'old-a');await retired(1,'old-b');
  expect(await migration(['old-a','old-b'],{answer:'EIO',pending:0,migrated:1},async name=>{
   if(name===activeName('old-b0'))throw Object.assign(new Error('EIO'),{code:'EIO'});
  })).toEqual([activeName('old-a0'),activeName('old-b0'),'sync']);
 });

 it('counts a name taken during the migration, and stops at a full quota with what it renamed made durable',async()=>{
  await snapshots('live-',127);for(const prefix of ['old-a','old-b','old-c'])await retired(1,prefix);
  const steps=await migration(['old-b','old-a','old-c'],{answer:'workspace_ignored_quota',pending:0},async name=>{
   if(name===activeName('old-b0'))await takeA();
  });
  // Neither old-a, whose name is taken, nor old-c, after the quota was full.
  expect(steps).toEqual([activeName('old-b0'),'sync']);
  await expectBothKept();
  expect(await names('old-c','')).toEqual([activeName('old-c0')]);

  // With a slot free again, the rest is migrated. What is taken stays, on both sides.
  await governIgnored(config,LOCATION,'discard','live-0',true);await governIgnored(config,LOCATION,'discard','live-1',true);
  expect(await preserve()).toMatchObject({answer:'admitted',pending:0});
  expect(await names('old-c','')).toEqual([retiredName('old-c0')]);
  await expectBothKept();
 });

 /** Everything at a path, by inode, name and content. */
 async function census(path:string,at='.'):Promise<unknown[]>{
  const st=await lstat(path).catch(()=>null);if(!st)return [];
  const content=st.isFile()?await readFile(path,'utf8'):st.isSymbolicLink()?await readlink(path):'';
  const inside=st.isDirectory()?await Promise.all((await readdir(path)).sort().map(name=>census(join(path,name),join(at,name)))):[];
  return [[at,st.ino,content],...inside.flat()];
 }
 /** What a retired snapshot at `base` is by the time it would be renamed; `away` is a free path. */
 const manifestOf=(base:string)=>join(base,'manifest.json');
 const rewrite=(patch:Record<string,unknown>)=>async(base:string)=>writeFile(manifestOf(base),JSON.stringify({...JSON.parse(await readFile(manifestOf(base),'utf8')),...patch}));
 /** Only the directory itself shows this one: its inode and its manifest stay. */
 const otherFiles=async(base:string,away:string)=>{await rename(join(base,'files'),away);await mkdir(join(base,'files'));await writeFile(join(base,'files','theirs'),'theirs');};
 const changes:Array<{kind:string;change:(base:string,away:string)=>Promise<unknown>}>=[
  {kind:'another directory',change:async(base,away)=>{await rename(base,away);await mkdir(base);await writeFile(join(base,'theirs'),'theirs');}},
  {kind:'a copy with something unknown in it',change:async(base,away)=>{await rename(base,away);await cp(away,base,{recursive:true});await writeFile(join(base,'files','theirs'),'theirs');}},
  // It may get the very inode numbers again.
  {kind:'an equal copy in its place',change:async(base,away)=>{await cp(base,away,{recursive:true});await rm(base,{recursive:true});await cp(away,base,{recursive:true});}},
  {kind:'a file',change:async(base,away)=>{await rename(base,away);await writeFile(base,'theirs');}},
  {kind:'a link to it',change:async(base,away)=>{await rename(base,away);await symlink(away,base);}},
  {kind:'gone',change:(base,away)=>rename(base,away)},
  {kind:'without a manifest',change:base=>rm(manifestOf(base))},
  {kind:'with an equal copy of its manifest',change:async(base,away)=>{const text=await readFile(manifestOf(base),'utf8');await rename(manifestOf(base),away);await writeFile(manifestOf(base),text);}},
  {kind:'with a FIFO for a manifest',change:async base=>{await rm(manifestOf(base));execFileSync('mkfifo',[manifestOf(base)]);}},
  {kind:'with a link to its manifest',change:async(base,away)=>{await rename(manifestOf(base),away);await symlink(away,manifestOf(base));}},
  {kind:'one whose files are being moved, in the same file',change:rewrite({state:'preserving'})},
  {kind:'one with more in it than was declared, in the same file',change:rewrite({paths:['build','.env']})},
  {kind:"another key's, in the same file",change:rewrite({workspace_key:'other'})},
  {kind:"another Location's, in the same file",change:rewrite({location_id:'other'})},
  {kind:'one with other files',change:otherFiles},
 ];
 /** Under one lease the retired name is looked at once after all were read, and again right before the rename. */
 const looks=[{when:'after it was read',nth:1},{when:'after it was opened again',nth:2}];
 it.each(changes.flatMap(c=>looks.map(look=>({...c,...look}))))('does not migrate a retired snapshot that is $kind $when, and counts it',async({change,nth})=>{
  await snapshots('live-',127);await retired(1,'old-a');
  const base=join(dir,activeName('old-a0')),spare=join(root,'spare'),before=await inode(join(source,'.env'));
  await cp(base,spare,{recursive:true});
  let changed:unknown[]|undefined;const listed=(await readdir(dir)).sort();
  once('lstat',retiredName('old-a0'),async()=>{await change(base,join(root,'away'));changed=await census(base);},nth);
  // It has the 128th slot. Without that, this would be admitted.
  expect(await preserve('old-a')).toEqual({answer:'workspace_ignored_quota',pending:0,migrated:0});
  disk.before=undefined;
  expect(changed).toBeDefined();expect(await census(base)).toEqual(changed);
  expect((await readdir(dir)).sort()).toEqual([...listed.filter(n=>changed!.length||n!==activeName('old-a0')),'waiting-blocked-ignored.json'].sort());
  expect(leased()).toBe(false);expect(await inode(join(source,'.env'))).toBe(before);

  // Once it is a retired one again, it is migrated and its slot is free.
  await rm(base,{recursive:true,force:true});await rename(spare,base);const own=await inode(base);
  expect(await preserve('old-a')).toEqual({answer:'admitted',pending:0,migrated:1});
  expect(await names('old-a','')).toEqual([retiredName('old-a0')]);expect(await inode(join(dir,retiredName('old-a0')))).toBe(own);
  expect(await readFile(join(dir,retiredName('old-a0'),'files','build','output'),'utf8')).toBe('old-a0');
  expect(await inode(join(dir,activeName('waiting'),'files','.env'))).toBe(before);
 });

 it('does not migrate a retired snapshot whose manifest is written again as soon as it was read, and counts it',async()=>{
  await snapshots('live-',127);await retired(1,'old-a');const base=join(dir,activeName('old-a0'));
  const handle=await open(dir),proto=Object.getPrototypeOf(handle) as {read(...args:unknown[]):Promise<{buffer:Buffer}>};await handle.close();
  const {read}=proto;let changed:unknown[]|undefined;
  vi.spyOn(proto,'read').mockImplementation(async function(this:unknown,...args){
   const got=await read.apply(this,args);
   if(!changed&&got.buffer.includes('"old-a0"')){changed=[];await rewrite({state:'preserving'})(base);changed=await census(base);}
   return got;
  });
  expect(await preserve('old-a')).toEqual({answer:'workspace_ignored_quota',pending:0,migrated:0});
  expect(changed).toHaveLength(5);expect(await census(base)).toEqual(changed);
 });

 it.each([
  {when:'before it is looked at again',call:'lstat',name:retiredName('old-a0'),ends:activeName('old-a0')},
  // Between the last look and the rename nothing can refuse it. It has the new name then, but is not taken for a retired one.
  {when:'at its rename',call:'rename',name:activeName('old-a0'),ends:retiredName('old-a0')},
 ] as const)('does not take what has the name of a retired snapshot $when for progress',async({call,name,ends})=>{
  await retired(1,'old-a');await shells(513);const base=join(dir,activeName('old-a0'));let theirs:unknown[]=[];
  once(call,name,async()=>{await changes[0]!.change(base,join(root,'away'));theirs=await census(base);});
  expect(await preserve('old-a')).toMatchObject({answer:'workspace_ignored_quota_inventory_limit',pending:0});
  expect(await names('old-a','')).toEqual([ends]);expect(await census(join(dir,ends))).toEqual(theirs);
 });

 it.each(looks)('does not take a retired snapshot whose files are replaced $when for progress behind too many shells, until it is one again',async({nth})=>{
  await retired(1,'old-a');await shells(513);
  const base=join(dir,activeName('old-a0')),away=join(root,'away'),own=await census(base),before=await inode(join(source,'.env'));let changed:unknown[]=[];
  once('lstat',retiredName('old-a0'),async()=>{await otherFiles(base,away);changed=await census(base);},nth);
  expect(await preserve('old-a')).toEqual({answer:'workspace_ignored_quota_inventory_limit',pending:0,migrated:0});
  disk.before=undefined;
  expect(changed).toHaveLength(4);expect(await names('old-a','')).toEqual([activeName('old-a0')]);expect(await census(base)).toEqual(changed);
  expect(leased()).toBe(false);expect(await inode(join(source,'.env'))).toBe(before);

  // With its own files back its migration is progress, so the shells are what is left to refuse for.
  await rm(join(base,'files'),{recursive:true});await rename(away,join(base,'files'));
  expect(await preserve('old-a')).toEqual({answer:'workspace_ignored_quota_inventory_limit',pending:1,migrated:1});
  expect(await names('old-a','')).toEqual([retiredName('old-a0')]);expect(await census(join(dir,retiredName('old-a0')))).toEqual(own);
  expect(leased()).toBe(false);expect(await inode(join(source,'.env'))).toBe(before);
 });

 it('counts, and makes durable, what is renamed instead of the last one with a slot left',async()=>{
  await snapshots('live-',127);await retired(1,'old-a');const base=join(dir,activeName('old-a0'));
  // Moving it away is a rename as well.
  let done=false;
  expect(await migration(['old-a'],{answer:'workspace_ignored_quota',pending:0},async name=>{
   if(!done&&name===activeName('old-a0')){done=true;await changes[0]!.change(base,join(root,'away'));}
  })).toEqual([activeName('old-a0'),activeName('old-a0'),'sync']);
  expect(await readFile(join(dir,retiredName('old-a0'),'theirs'),'utf8')).toBe('theirs');
 });

 it('reports a snapshot that cannot be opened again, with what it renamed before made durable, and goes on from there',async()=>{
  await snapshots('live-',126);await retired(1,'old-a');await retired(1,'old-b');const before=await inode(join(source,'.env'));
  let opened=0;
  expect(await migration(['old-a','old-b'],{answer:'EIO',pending:0,migrated:1},async()=>{},async(call,name)=>{
   if(call==='open'&&name===activeName('old-b0')&&++opened===2)throw Object.assign(new Error('EIO'),{code:'EIO'});
  })).toEqual([activeName('old-a0'),'sync']);
  expect(opened).toBe(2);expect(leased()).toBe(false);expect(await inode(join(source,'.env'))).toBe(before);
  expect(await names('old-','')).toEqual(expect.arrayContaining([retiredName('old-a0'),activeName('old-b0')]));
  expect(await preserve()).toEqual({answer:'admitted',pending:0,migrated:2});
 });

 it('keeps no file of what it read open for the migration',async()=>{
  await retired(40);const open:number[]=[];
  disk.before=async()=>{open.push(readdirSync('/proc/self/fd').length);};
  expect(await preserve()).toMatchObject({answer:'admitted',migrated:40});
  // Two for each would be 80.
  expect(Math.max(...open)-Math.min(...open)).toBeLessThan(20);
 });

 // Between the last look and the rename itself, only the kernel can refuse.
 const content=[
  {kind:'a directory with content',put:async(path:string)=>{await mkdir(path);await writeFile(join(path,'theirs'),'theirs');},read:(path:string)=>readFile(join(path,'theirs'),'utf8')},
  {kind:'a file',put:(path:string)=>writeFile(path,'theirs'),read:(path:string)=>readFile(path,'utf8')},
 ];
 it.each(content)('takes $kind that the kernel does not replace for a taken name, and not for progress',async({put,read})=>{
  await retired(1,'old-a');await shells(513);const path=join(dir,retiredName('old-a0'));
  once('rename',activeName('old-a0'),()=>put(path));
  expect(await preserve('old-a')).toMatchObject({answer:'workspace_ignored_quota_inventory_limit',pending:0});
  expect(await read(path)).toBe('theirs');
  expect(await names('old-a','-preserved-ignored')).toEqual([activeName('old-a0')]);
 });
 /** The source holds what its owner declared rebuildable, or what nobody knows. */
 async function ignoredSource(declared:boolean){
  if(!declared)return {file:join(source,'.env'),bytes:ENV,name:activeName('waiting')};
  await writeFile(join(source,'.gitignore'),'build/\n');await rm(join(source,'.env'));
  const file=join(source,'build','output');await mkdir(join(source,'build'));await writeFile(file,'rebuildable');
  await declareIgnoredRoot(config,LOCATION,source,'build',true);
  return {file,bytes:'rebuildable',name:retiredName('waiting')};
 }
 const begin=async()=>unfinished=await preserveIgnoredWorkspaceFiles(source,config,LOCATION,'waiting');
 const inode=async(path:string)=>(await stat(path)).ino;
 const empty={kind:'an empty directory',put:async(path:string)=>{await mkdir(path);},read:async(path:string)=>String(await readdir(path))};
 const unknown=[...content.map(c=>({...c,holds:'theirs'})),{...empty,holds:''}];

 /** Something else takes the other name of the key at some moment of the commit. */
 const moments={
  'before the commit':(put:()=>Promise<void>)=>put(),
  // The record of the commit, right before it gets its name.
  'while it is recorded':async(put:()=>Promise<void>)=>{durableIo=setDurableIoForTest({async rename(from,to){
   if(to.endsWith('/manifest.json')&&JSON.parse(await readFile(from,'utf8')).state==='preserved')await put();
   await rename(from,to);
  }});},
  'at its rename':async(put:()=>Promise<void>)=>once('rename',activeName('waiting'),put),
  'after its rename':async(put:()=>Promise<void>)=>once('rm','waiting-blocked-ignored.json',put),
 };
 it.each([
  ...unknown.flatMap(c=>[true,false].flatMap(declared=>(['before the commit','while it is recorded'] as const).map(when=>({...c,declared,when})))),
  // Between the last look and the rename only the kernel can refuse, and it does not for an empty directory.
  ...unknown.filter(c=>c.holds).flatMap(c=>(['at its rename','after its rename'] as const).map(when=>({...c,declared:true,when}))),
 ])('fails a commit whose key $kind has too, $when, declared: $declared, and recovers by key once it is gone',async({put,read,holds,declared,when})=>{
  const kept=await ignoredSource(declared),before=await inode(kept.file);
  const name=when==='after its rename'?activeName('waiting'):retiredName('waiting'),neighbour=join(dir,name);
  const tx=await begin();
  await moments[when](()=>put(neighbour));
  await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity_ambiguous');
  durableIo?.();durableIo=undefined;
  // As its callers do. Until then nobody else gets in.
  expect(leased()).toBe(true);await tx.rollback();expect(leased()).toBe(false);
  const theirs=await inode(neighbour);
  const untouched=async()=>{
   expect(await inode(kept.file)).toBe(before);expect(await readFile(kept.file,'utf8')).toBe(kept.bytes);
   expect(await inode(neighbour)).toBe(theirs);expect(await read(neighbour)).toBe(holds);
   expect(await names('waiting','')).toEqual([name]);
  };
  await untouched();
  // The retry neither takes it over nor removes it.
  await expect(begin()).rejects.toThrow('workspace_ignored_identity');expect(leased()).toBe(false);
  await untouched();

  await rm(neighbour,{recursive:true});
  await (await begin()).commit();expect(leased()).toBe(false);
  expect(await names('waiting','')).toEqual([kept.name]);
  // A cleanup interrupted after its commit is repeated with an empty source.
  await (await begin()).commit();
  const restored=join(root,'restored');await mkdir(restored);
  await governIgnored(config,LOCATION,'restore','waiting',false,restored);
  expect(await readFile(join(restored,kept.file.slice(source.length)),'utf8')).toBe(kept.bytes);
  expect(await names('waiting','')).toEqual([]);
 });

 it.each([
  ...unknown.map(c=>({...c,name:retiredName('waiting')})),
  ...unknown.filter(c=>c.holds).map(c=>({...c,name:activeName('waiting')})),
 ])('does not take over $kind that has the name $name before it starts, or remove it when rolled back',async({put,read,holds,name})=>{
  const neighbour=join(dir,name);await put(neighbour);const theirs=await inode(neighbour);
  const refused=await begin().then(async tx=>{await tx.rollback();return 'taken over';},(e:Error)=>e.message);
  expect(await names('waiting','')).toEqual([name]);
  expect(await inode(neighbour)).toBe(theirs);expect(await read(neighbour)).toBe(holds);
  expect(refused).toBe('workspace_ignored_identity');expect(leased()).toBe(false);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
 });

 /** Another entry is there, and stays as it is. */
 async function expectRefused(error:string|RegExp,files:string[],then?:()=>Promise<unknown>){
  const state=()=>Promise.all(files.map(async f=>[await inode(f),await readFile(f,'utf8')]));
  let expected=then?undefined:await state();
  if(then){const act=disk.before!;disk.before=async(...args)=>{await act(...args);if(!expected&&await stat(files[0]!).catch(()=>null))expected=await state();};}
  const refused=await begin().then(async tx=>{await tx.rollback();return 'taken over';},(e:Error)=>e.message);
  disk.before=undefined;
  expect(await state().catch(()=>'lost')).toEqual(expected);
  expect(refused).toMatch(error);expect(leased()).toBe(false);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
 }
 const recovers=async(entry:string)=>{
  await rename(entry,join(root,'moved-away'));await (await begin()).commit();
  await rm(join(source,'.env'),{force:true});await resumeIgnoredWorkspace(config,LOCATION,'waiting',source);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);expect(await names('waiting','')).toEqual([]);
 };

 it.each(['null','false','0','""','[]'].flatMap(json=>[activeName('waiting'),retiredName('waiting')].map(name=>({json,name}))))
 ('does not take a manifest that is $json for none: $name',async({json,name})=>{
  const base=join(dir,name),manifest=join(base,'manifest.json');await mkdir(join(base,'files'),{recursive:true});await writeFile(manifest,json);
  await expectRefused(/^workspace_ignored_manifest_invalid$/,[manifest]);
  expect(await governIgnored(config,LOCATION,'list','waiting')).toMatchObject({items:[],errors:[{name,error:'workspace_ignored_manifest_invalid'}]});
  await recovers(base);
 });

 const temporary='manifest.json.00000000-0000-4000-8000-000000000000.tmp';
 it.each([
  {what:'a file named like an unfinished manifest',file:temporary,bytes:'theirs'},
  {what:'the unfinished manifest of another key',file:temporary,bytes:`{"version":2,"location_id":"${LOCATION}","workspace_key":"other"`},
  {what:'a file whose name only resembles one',file:'manifest.json.------------------------------------.tmp',bytes:''},
  {what:'a rolled-back manifest of another key',file:'manifest.json',bytes:JSON.stringify({version:2,location_id:LOCATION,workspace_key:'other',state:'rolled_back',paths:[]})},
 ])('does not take $what for its own',async({file,bytes})=>{
  const base=join(dir,activeName('waiting'));await mkdir(base);await writeFile(join(base,file),bytes);
  await expectRefused(/^workspace_ignored_identity$/,[join(base,file)]);
  await recovers(base);
 });

 it.each([{leftover:false},{leftover:true}])('does not use a directory that takes the active name while the quota is counted, leftover of its own before: $leftover',async({leftover})=>{
  const base=join(dir,activeName('waiting')),theirs=join(base,'files','theirs');
  if(leftover)await mkdir(join(base,'files'),{recursive:true});
  once('opendir',LOCATION,async()=>{await mkdir(join(base,'files'),{recursive:true});await writeFile(theirs,'theirs');});
  await expectRefused(/^workspace_ignored_identity$/,[theirs],async()=>{});
  await recovers(base);
 });

 it('keeps what appears in a leftover while that is removed',async()=>{
  const base=join(dir,activeName('waiting')),theirs=join(base,'files','nested','theirs');await mkdir(join(theirs,'..'),{recursive:true});
  // Listed once to see whether it is a leftover, and again to remove it.
  let listed=0;disk.before=async(call,name)=>{if(call==='opendir'&&name==='nested'&&++listed===2)await writeFile(theirs,'theirs');};
  await expectRefused(/^workspace_ignored_identity$/,[theirs],async()=>{});
  expect(listed).toBe(2);await recovers(base);
 });

 it('leaves alone what replaces its directory, and gives the source its files back',async()=>{
  const base=join(dir,activeName('waiting')),theirs=join(base,'theirs'),before=await inode(join(source,'.env')),tx=await begin();
  await rename(base,join(root,'detached'));await mkdir(base);await writeFile(theirs,'theirs');
  await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity');await tx.rollback();expect(leased()).toBe(false);
  expect(await inode(join(source,'.env'))).toBe(before);
  expect(await readdir(base)).toEqual(['theirs']);
  await expectRefused(/^workspace_ignored_identity$/,[theirs]);await recovers(base);
 });

 it('keeps unknown content in its directory when rolled back, for the owner to see and discard',async()=>{
  const theirs=join(dir,activeName('waiting'),'theirs'),tx=await begin();await writeFile(theirs,'theirs');
  await tx.rollback();expect(leased()).toBe(false);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
  await expectRefused(/^workspace_ignored_identity$/,[theirs]);
  // A launch may go on: the source has everything.
  await resumeIgnoredWorkspace(config,LOCATION,'waiting',source);expect(await readFile(theirs,'utf8')).toBe('theirs');
  expect((await governIgnored(config,LOCATION,'list','waiting')).items).toMatchObject([{state:'rolled_back'}]);
  await governIgnored(config,LOCATION,'discard','waiting',true);
  await (await begin()).commit();expect(await preservedEnv()).toBe(ENV);
 });

 it('ends a transaction once, whatever its caller does then',async()=>{
  const committed=await begin();await committed.commit();
  const next=await begin();
  // The lease is the next one's now.
  await committed.rollback();expect(leased()).toBe(true);expect(await preservedEnv()).toBe(ENV);
  await next.rollback();expect(leased()).toBe(false);
  await expect(next.commit()).rejects.toThrow('workspace_ignored_transaction_ended');
 });

 it('refuses to replay a commit whose key something else has too by then',async()=>{
  await (await begin()).commit();const replay=await begin(),neighbour=join(dir,retiredName('waiting'));await mkdir(neighbour);
  await expect(replay.commit()).rejects.toThrow('workspace_ignored_identity_ambiguous');await replay.rollback();expect(leased()).toBe(false);
  await rm(neighbour,{recursive:true});await (await begin()).commit();expect(await preservedEnv()).toBe(ENV);
 });

 /** Every entry under these directories, with its inode and its bytes. */
 const tree=async(...paths:string[])=>{
  const all=await Promise.all(paths.map(async path=>(await readdir(path,{recursive:true,withFileTypes:true}).catch(()=>[])).map(e=>({path:join(e.parentPath,e.name),file:e.isFile()}))));
  return Promise.all(all.flat().sort((a,b)=>a.path<b.path?-1:1).map(async({path,file})=>[path,await inode(path),file?await readFile(path,'utf8'):null]));
 };
 /** The transaction has ended: nobody has the lease, and nothing of the fixture is open. */
 const expectReleased=async()=>{
  expect(leased()).toBe(false);
  const open=await Promise.all((await readdir('/proc/self/fd')).map(fd=>readlink(join('/proc/self/fd',fd)).catch(()=>'')));
  expect(open.filter(path=>path.startsWith(root))).toEqual([]);
 };
 const other=JSON.stringify({version:2,location_id:LOCATION,workspace_key:'other',original_root:'/elsewhere',paths:['theirs'],state:'preserved',retention:'owner_review',bytes:6});
 /** What something outside the lease does to a snapshot. Each takes one entry away, which can be put back. */
 const tampering:Record<string,{entry:string;put:(path:string,away:string)=>Promise<unknown>}>={
  'its directory is moved away':{entry:'',put:async()=>{}},
  'an empty directory replaces it':{entry:'',put:path=>mkdir(path)},
  'a copy replaces it':{entry:'',put:(path,away)=>cp(away,path,{recursive:true})},
  'its manifest is removed':{entry:'manifest.json',put:async()=>{}},
  'its manifest is replaced':{entry:'manifest.json',put:path=>writeFile(path,other)},
  'a copy replaces its manifest':{entry:'manifest.json',put:(path,away)=>cp(away,path)},
 };
 const tamper=async(base:string,how:string)=>{
  const {entry,put}=tampering[how]!,path=join(base,entry),away=join(root,'moved-away');
  await rename(path,away);await put(path,away);
  return async()=>{await rm(path,{recursive:true,force:true});await rename(away,path);};
 };

 it.each(Object.keys(tampering).flatMap(how=>[true,false].map(declared=>({how,declared}))))
 ('does not confirm a replayed commit once $how, declared: $declared, and changes nothing',async({how,declared})=>{
  const kept=await ignoredSource(declared),before=await inode(kept.file);
  await (await begin()).commit();const replay=await begin();
  const undo=await tamper(join(dir,kept.name),how),state=await tree(root);
  // Twice: a refusal is not used up.
  for(let i=0;i<2;i++)await expect(replay.commit()).rejects.toThrow('workspace_ignored_identity');
  expect(leased()).toBe(true);await replay.rollback();expect(leased()).toBe(false);
  expect(await tree(root)).toEqual(state);

  await undo();await (await begin()).commit();await resumeIgnoredWorkspace(config,LOCATION,'waiting',source);
  expect(await inode(kept.file)).toBe(before);expect(await readFile(kept.file,'utf8')).toBe(kept.bytes);
  expect(await names('waiting','')).toEqual([]);
 });

 it('replays a commit any number of times without changing the snapshot, but not before it is durable',async()=>{
  await (await begin()).commit();const state=await tree(dir);
  for(let i=0;i<2;i++)await (await begin()).commit();
  const replay=await begin();
  durableIo=setDurableIoForTest({async syncFile(){throw new Error('EIO');}});
  await expect(replay.commit()).rejects.toThrow('EIO');await replay.rollback();expect(leased()).toBe(false);
  durableIo();durableIo=undefined;
  await (await begin()).rollback();await (await begin()).commit();
  expect(await tree(dir)).toEqual(state);
 });

 /** Runs `act` once, at a moment of the next record: before the slow part of it ends, or when it is there but not yet durable. */
 const recording={
  'while its record is synced':async(act:()=>Promise<unknown>)=>{let done=false;durableIo=setDurableIoForTest({async syncFile(handle,path){
   if(!done&&path.includes('manifest.json.')){done=true;await act();}
   await handle.sync();
  }});},
  'after its record':async(act:()=>Promise<unknown>)=>{let done=false;const own=await inode(join(dir,activeName('waiting')));durableIo=setDurableIoForTest({async syncDirectory(path){
   if(!done&&(await stat(path)).ino===own){done=true;await act();}
  }});},
 };

 it.each(['its manifest is removed','its manifest is replaced','a copy replaces its manifest'].flatMap(how=>['before the commit','before its record is durable','after its record'].map(when=>({how,when}))))
 ('does not confirm a commit if $how $when, and keeps what is there',async({how,when})=>{
  const base=join(dir,activeName('waiting')),manifest=join(base,'manifest.json'),before=await inode(join(source,'.env')),tx=await begin();
  const there=async()=>[await inode(manifest).catch(()=>null),await readFile(manifest,'utf8').catch(()=>null)];
  let theirs:unknown;const act=async()=>{await tamper(base,how);theirs=await there();};
  if(when==='before the commit')await act();else if(when==='after its record')once('rm','waiting-blocked-ignored.json',act);else await recording['after its record'](act);
  await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity');await tx.rollback();await expectReleased();
  expect(await inode(join(source,'.env'))).toBe(before);
  expect(theirs).toBeDefined();expect(await there()).toEqual(theirs);
  durableIo?.();durableIo=undefined;disk.before=undefined;
  // The source has its files back, whatever manifest is there now.
  await rm(base,{recursive:true,force:true});
  await (await begin()).commit();await expectReleased();expect(await preservedEnv()).toBe(ENV);
 });

 const strangers:Array<{what:string;entries:Record<string,string>}>=[
  {what:'a manifest and no files',entries:{'manifest.json':'theirs'}},
  {what:'the manifest of another key',entries:{'manifest.json':other}},
  {what:'a manifest and empty files',entries:{'manifest.json':other,'files/':''}},
  {what:'files and no manifest',entries:{'files/':'','files/theirs':'theirs'}},
 ];
 /** Something else gets the active name, with a directory of its own. The one that had it is kept elsewhere. */
 const replaceBy=async(entries:Record<string,string>)=>{
  const base=join(dir,activeName('waiting'));await rename(base,join(root,'detached'));await mkdir(base);
  for(const [name,bytes] of Object.entries(entries))await(name.endsWith('/')?mkdir(join(base,name)):writeFile(join(base,name),bytes));
  return tree(base);
 };
 /** Does it once, right before the first open of a name for which it is time. */
 const beforeOpen=(when:(name:string)=>Promise<boolean>|boolean,act:()=>Promise<unknown>)=>{
  let done=false;disk.before=async(call,name)=>{if(!done&&call==='open'&&await when(name)){done=true;await act();}};
 };
 const isTemporary=(name:string)=>/^manifest\.json\..+\.tmp$/.test(name);

 it.each(strangers)('refuses a directory with $what that replaces its own before that is opened, and writes nothing there',async({entries})=>{
  const base=join(dir,activeName('waiting'));let theirs:unknown;
  beforeOpen(async name=>name===activeName('waiting')&&await stat(base).then(()=>true,()=>false),async()=>{theirs=await replaceBy(entries);});
  const refused=await begin().then(async tx=>{await tx.rollback();return 'taken over';},(e:Error)=>e.message);
  expect(theirs).toBeDefined();expect(await tree(base)).toEqual(theirs);
  expect(refused).toBe('workspace_ignored_identity');expect(leased()).toBe(false);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
  await recovers(base);
 });

 it('does not replace a manifest that appears while its first one is written',async()=>{
  const base=join(dir,activeName('waiting')),manifest=join(base,'manifest.json');let theirs:unknown;
  durableIo=setDurableIoForTest({async syncFile(handle,path){
   if(!theirs&&path.includes('manifest.json.')){await writeFile(manifest,other);theirs=await inode(manifest);}
   await handle.sync();
  }});
  const refused=await begin().then(async tx=>{await tx.rollback();return 'taken over';},(e:Error)=>e.message);
  expect(theirs).toBeDefined();expect(await inode(manifest).catch(()=>'lost')).toBe(theirs);expect(await readFile(manifest,'utf8')).toBe(other);
  expect(refused).toBe('workspace_ignored_identity');expect(leased()).toBe(false);
  expect((await readdir(base)).filter(isTemporary)).toEqual([]);
  await recovers(base);
 });

 it.each(strangers.flatMap(c=>(['commit','rollback'] as const).map(end=>({...c,end}))))
 ('records its $end in its own directory if one with $what replaces that at the write',async({entries,end})=>{
  const base=join(dir,activeName('waiting')),before=await inode(join(source,'.env')),tx=await begin();let theirs:unknown;
  beforeOpen(isTemporary,async()=>{theirs=await replaceBy(entries);});
  if(end==='commit')await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity');
  await tx.rollback();expect(leased()).toBe(false);
  expect(theirs).toBeDefined();expect(await tree(base)).toEqual(theirs);
  expect(await inode(join(source,'.env'))).toBe(before);expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
  await recovers(base);
 });

 const sentinel={sentinel:'theirs'},whens=Object.keys(recording) as Array<keyof typeof recording>;

 it.each(whens)('does not give the retired name to a directory that replaces its own %s',async when=>{
  const kept=await ignoredSource(true),before=await inode(kept.file),base=join(dir,activeName('waiting')),tx=await begin();let theirs:unknown;
  await recording[when](async()=>{theirs=await replaceBy(sentinel);});
  await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity');await tx.rollback();expect(leased()).toBe(false);
  expect(theirs).toBeDefined();expect(await tree(base)).toEqual(theirs);expect(await names('waiting','')).toEqual([activeName('waiting')]);
  expect(await inode(kept.file)).toBe(before);expect(await readFile(kept.file,'utf8')).toBe(kept.bytes);
  durableIo?.();durableIo=undefined;await rm(base,{recursive:true});
  await (await begin()).commit();expect(await names('waiting','')).toEqual([kept.name]);
 });

 it.each(whens)('does not let a directory expire that replaces what its owner declares rebuildable %s',async when=>{
  await (await begin()).commit();const base=join(dir,activeName('waiting')),declare=()=>governIgnored(config,LOCATION,'rebuildable','waiting',true);let theirs:unknown;
  await recording[when](async()=>{theirs=await replaceBy(sentinel);});
  await expect(declare()).rejects.toThrow('workspace_ignored_identity');expect(leased()).toBe(false);
  expect(theirs).toBeDefined();expect(await tree(base)).toEqual(theirs);expect(await names('waiting','')).toEqual([activeName('waiting')]);
  expect(await readFile(join(root,'detached','files','.env'),'utf8')).toBe(ENV);
  durableIo?.();durableIo=undefined;await rm(base,{recursive:true});await rename(join(root,'detached'),base);
  expect(await declare()).toEqual({expires_after_days:30});
  const [expiring]=await names('waiting','');expect(expiring).toMatch(/^waiting-.+-00000000-retired$/);
  expect(await readFile(join(dir,expiring!,'files','.env'),'utf8')).toBe(ENV);
 });

 it('does not replace what has the name under which a rebuildable snapshot would expire, even an empty directory',async()=>{
  await (await begin()).commit();
  vi.useFakeTimers({toFake:['Date'],now:new Date('2026-01-02T03:04:05.678Z')});
  try{
   const target=join(dir,'waiting-2026-01-02T03-04-05-678Z-00000000-retired');await mkdir(target);const theirs=await inode(target);
   await expect(governIgnored(config,LOCATION,'rebuildable','waiting',true)).rejects.toThrow('workspace_ignored_identity_ambiguous');
   expect(await inode(target)).toBe(theirs);expect(await preservedEnv()).toBe(ENV);expect(leased()).toBe(false);
  }finally{vi.useRealTimers();}
  expect(await governIgnored(config,LOCATION,'rebuildable','waiting',true)).toEqual({expires_after_days:30});
 });

 it('does not replace a manifest that appears while a later one is written',async()=>{
  const base=join(dir,activeName('waiting')),manifest=join(base,'manifest.json'),tx=await begin();
  await recording['while its record is synced'](()=>tamper(base,'its manifest is replaced'));
  await expect(tx.commit()).rejects.toThrow('workspace_ignored_identity');await tx.rollback();expect(leased()).toBe(false);
  expect(await readFile(manifest,'utf8')).toBe(other);expect((await readdir(base)).filter(isTemporary)).toEqual([]);
  expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
 });

 const manifests:Record<string,(path:string,away:string)=>Promise<unknown>>={
  'a FIFO':async path=>execFileSync('mkfifo',[path]),
  'a link to it':(path,away)=>symlink(away,path),
  'a copy':(path,away)=>cp(away,path),
  'nothing':async()=>{},
 };
 it.each(Object.keys(manifests).flatMap(what=>['before its commit','before it is synced','once it is synced','while its directory is synced'].map(when=>({what,when}))))
 ('neither waits for, follows, syncs nor confirms what replaces the manifest of a replay: $what, $when',async({what,when})=>{
  await (await begin()).commit();
  const base=join(dir,activeName('waiting')),manifest=join(base,'manifest.json'),away=join(root,'moved-away'),own=await inode(manifest),held=await inode(base),replay=await begin();
  let state:unknown;const synced:number[]=[];
  const act=async()=>{if(state)return;await rename(manifest,away);await manifests[what]!(manifest,away);state=await tree(root);};
  if(when==='before its commit')await act();
  durableIo=setDurableIoForTest({async syncFile(handle){
   if(when==='before it is synced')await act();
   synced.push((await (handle as FileHandle).stat()).ino);await handle.sync();
   if(when==='once it is synced')await act();
  },async syncDirectory(path){if(when==='while its directory is synced'&&(await stat(path)).ino===held)await act();}});
  await expect(replay.commit()).rejects.toThrow('workspace_ignored_identity');
  expect(leased()).toBe(true);await replay.rollback();await expectReleased();
  expect(synced).toEqual(when==='before its commit'?[]:[own]);
  expect(state).toBeDefined();expect(await tree(root)).toEqual(state);
  durableIo?.();durableIo=undefined;
  await rm(manifest,{force:true});await rename(away,manifest);
  await (await begin()).commit();await expectReleased();expect(await inode(manifest)).toBe(own);expect(await preservedEnv()).toBe(ENV);
 });

 it.each(['preserving','preserved'])('rolls back a record of %s that is there, but not durable',async state=>{
  const base=join(dir,activeName('waiting')),before=await inode(join(source,'.env'));let failed=false;
  durableIo=setDurableIoForTest({async syncDirectory(path){
   if(!failed&&(await stat(path)).ino===await inode(base).catch(()=>0)&&JSON.parse(await readFile(join(base,'manifest.json'),'utf8')).state===state){failed=true;throw new Error('EIO');}
  }});
  if(state==='preserving')await expect(begin()).rejects.toThrow('EIO');
  else{const tx=await begin();await expect(tx.commit()).rejects.toThrow('EIO');await tx.rollback();}
  expect(failed).toBe(true);expect(leased()).toBe(false);
  expect(await inode(join(source,'.env'))).toBe(before);expect(await names('waiting','')).toEqual([]);
  await (await begin()).commit();expect(await preservedEnv()).toBe(ENV);
 });

 it('takes over what its own attempts leave, and starts under the active name',async()=>{
  // Ended before the journal was written.
  const active=join(dir,activeName('waiting'));await mkdir(join(active,'files','nested'),{recursive:true});
  await writeFile(join(active,'manifest.json.00000000-0000-4000-8000-000000000000.tmp'),'{"ver');
  await (await begin()).rollback();expect(await names('waiting','')).toEqual([]);

  // Ended between the journal and the first move, or after one.
  for(const moved of [false,true]){
   await snapshots('waiting',1,{state:'preserving',paths:['.env']});
   await rename(join(dir,activeName('waiting0')),active);
   const manifest=join(active,'manifest.json');
   await writeFile(manifest,JSON.stringify({...JSON.parse(await readFile(manifest,'utf8')),workspace_key:'waiting'}));
   await rm(join(active,'files','build'),{recursive:true});
   if(moved)await rename(join(source,'.env'),join(active,'files','.env'));
   await (await begin()).rollback();
   expect(await names('waiting','')).toEqual([]);expect(await readFile(join(source,'.env'),'utf8')).toBe(ENV);
  }

  // Ended between the restore of a retired snapshot and the removal of its shell.
  const shell=join(dir,retiredName('waiting'));await mkdir(join(shell,'files'),{recursive:true});
  await writeFile(join(shell,'manifest.json'),JSON.stringify({version:2,location_id:LOCATION,workspace_key:'waiting',original_root:source,paths:['build'],state:'rolled_back',retention:'owner_review',bytes:0,retired_paths:['build']}));
  await (await begin()).commit();
  expect(await names('waiting','')).toEqual([activeName('waiting')]);expect(await preservedEnv()).toBe(ENV);
 });

 it('rolls back a commit that fails after its snapshot got the retired name',async()=>{
  const kept=await ignoredSource(true),location=await inode(dir),tx=await begin();
  const handle=await open(dir),proto=Object.getPrototypeOf(handle) as typeof handle;await handle.close();
  let renamed=false;once('rename',activeName('waiting'),async()=>{renamed=true;});
  const sync=proto.sync;vi.spyOn(proto,'sync').mockImplementation(async function(this:typeof handle){
   if(renamed&&(await this.stat()).ino===location){renamed=false;throw new Error('EIO');}
   return sync.call(this);
  });
  await expect(tx.commit()).rejects.toThrow('EIO');await tx.rollback();
  expect(leased()).toBe(false);expect(await names('waiting','')).toEqual([]);
  expect(await readFile(kept.file,'utf8')).toBe(kept.bytes);
  await (await begin()).commit();expect(await names('waiting','')).toEqual([retiredName('waiting')]);
 });
});
