import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {findWorktree,identifiedAs,ownedWorktree,usedEntry,type PlaceUse,type WorktreePlace} from './worktreePlace.js';
import {workspaceWorktreeKey} from './worktreeIdentity.js';
import type {ExecutionWorkspaceRef,HostLaunchWorkspaceAccess,HostWorkspaceLaunchReport} from '@rainver/protocol';
import {prepareExecutionWorkspace} from './executionWorkspace.js';
import {checkLocationRepository,type TaskWorktree} from './taskWorktree.js';
import {resolveLocationCwd} from './execution.js';
import {inside} from './readOnlyWorkspace.js';
import {REVIEW_UNAVAILABLE,reviewedDirectories,underReview,type VerifiedReview,type WorkspaceReview} from './workspaceReview.js';
import {identifyLocation,lookAgain,registeredWorkspaces,type IdentifiedPlace,type PlaceMount} from './locationPlace.js';

/**
 * One attachment with its own place, as found before the caller took its
 * leases on it. A repository held for another attachment, or for the workspace
 * itself, does not do instead. An ordinary one is used in place, so its
 * Location can lead elsewhere until the Run starts. An isolated one is held to
 * its repository where its worktree is prepared or found. What is used is
 * looked at once more, as the last wait before a Run or a command starts
 * (`refusedUse`).
 */
export interface IdentifiedAttachment extends IdentifiedPlace {attachment:HostLaunchWorkspaceAccess;}

export const ATTACHMENT_CHANGED='workspace_attachment_repository_changed';
/** The worktree of an isolated one is not its repository's own by a Git entry there. */
const ENTRY_UNVERIFIED='execution_workspace_attachment_git_entry_unverified';

function requireSource(attachment:HostLaunchWorkspaceAccess,source:string|null):string{
 if(!source)throw new Error(attachment.workspace_relative_path?'An attached workspace escapes the shared workspace root':'This Host has no registered attached workspace');
 return source;
}
/** Where an isolated attachment's Location leads now, for its worktree to be prepared or found from. */
function isolatedSource(attachment:HostLaunchWorkspaceAccess,workspaces:Record<string,string>,sharedRoot:string|null):string{
 return requireSource(attachment,resolveLocationCwd(workspaces,attachment.workspace_location_id,attachment.workspace_relative_path,sharedRoot));
}

/**
 * Identifies every attachment, whatever Location id or alias it names, for the
 * caller to hold each `repository` at the repository gate. An isolated
 * execution workspace must be in one: `refused` says that one is not. One under
 * review is the place the review was found by, not looked up a second time.
 */
export async function identifyWorkspaceAttachments(attachments:readonly HostLaunchWorkspaceAccess[],workspaces:Record<string,string>,review:WorkspaceReview|null=null):Promise<{attachments:IdentifiedAttachment[];refused:string|null}>{
 const identified=await Promise.all(attachments.map(async attachment=>({attachment,...(review&&underReview(review,attachment)?review.source:await identifyLocation(attachment,workspaces))})));
 return {attachments:identified,refused:identified.some(a=>a.attachment.execution_workspace&&!a.repository)?'execution_workspace_attachment_repository_unavailable':null};
}

export interface PreparedAttachment {
 ref:ExecutionWorkspaceRef;locationId:string;
 worktree:TaskWorktree & {targetRef:string|null;baselineKind:string;snapshotHead:string|null;baselineTree:string|null;launchSequence:number;firstLaunch:import('@rainver/protocol').HostWorkspaceLaunchReport['first_launch']};
}
/**
 * An attachment as a Run gets it, and what of it must still be so when the Run
 * starts. For an ordinary one `path` is its Location as registered. The one of
 * an isolated one no longer matters: its worktree is there, wherever that leads.
 */
export interface AttachmentMount extends PlaceMount,PlaceUse {workspace_location_id:string;access_mode:'read'|'write';}
interface AttachmentLaunch {
 sharedRoot:string|null;runId:string;launchId:string;onQueued:()=>void;
 /** Aborted when the launch is stopped. */
 stopped:AbortSignal;
 primary?:{ref:ExecutionWorkspaceRef;locationId:string;worktree:TaskWorktree}|null;
 /** Verified, with the lease of its worktree held. */
 review?:VerifiedReview|null;
 /** The launch's own list: each worktree is in it from when it is prepared, also if what comes after it fails or the launch is stopped. */
 prepared:PreparedAttachment[];
}
/**
 * Answers with the worktree of an isolated attachment: launched when it is first
 * asked for, and `prepared` then has it to report. A repository is for one fork
 * alone, whatever else names it, and stays that fork's when it could not be
 * launched: its other names fail as it did, without another try, and no other
 * fork is launched there instead. The worktree under review is never prepared.
 *
 * `admit` is asked of the place a fork is about to be launched from, as Git was
 * just asked of it, and throws if it is not to be. It is the last wait: nothing
 * else is awaited between its answer and `prepareExecutionWorkspace`, which
 * reserves the launch and makes the worktree.
 */
function attachmentForks({sharedRoot,runId,launchId,onQueued,stopped,primary,review=null,prepared}:AttachmentLaunch){
 const repos=new Map<string,{ref:ExecutionWorkspaceRef;locationId:string;root:Promise<string>}>();
 if(primary)repos.set(primary.worktree.gitCommonDir,{ref:primary.ref,locationId:primary.locationId,root:Promise.resolve(primary.worktree.root)});
 return async(identified:IdentifiedAttachment,ref:ExecutionWorkspaceRef,workspaces:Record<string,string>,admit?:(place:IdentifiedPlace)=>Promise<void>):Promise<string>=>{
  const {attachment,repository}=identified;
  const reviewed=review&&underReview(review,attachment)?review:null,locationId=attachment.workspace_location_id;
  if(reviewed&&workspaceWorktreeKey(ref)===workspaceWorktreeKey(reviewed.ref))return reviewed.root;
  const source=reviewed?.source??{...identified,path:isolatedSource(attachment,workspaces,sharedRoot)};
  const check=await checkLocationRepository(reviewed?source.directory!:source.path!);
  if(check.kind!=='repository')throw new Error(reviewed?REVIEW_UNAVAILABLE:'execution_workspace_attachment_repository_unavailable');
  if(check.repo.gitCommonDir!==repository)throw new Error(reviewed?REVIEW_UNAVAILABLE:ATTACHMENT_CHANGED);
  const existing=repos.get(repository);
  if(existing){
   if(existing.ref.id!==ref.id||existing.ref.generation!==ref.generation||existing.locationId!==locationId)throw new Error('execution_workspace_overlapping_aliases_require_canonical_location');
   return existing.root;
  }
  await admit?.({...source,directory:check.repo.root});
  const launched=prepareExecutionWorkspace(check.repo,locationId,ref,runId,{launchId,onQueued,stopped}).then(worktree=>{
   prepared.push({ref,locationId,worktree});
   return worktree.root;
  });
  repos.set(repository,{ref,locationId,root:launched});
  return launched;
 };
}

/** A fork of a refused review that was not launched, and why. */
export interface UnlaunchedFork {id:string;error:unknown;}
/**
 * Launches the forks bound to a review that is refused already, for their
 * receipts alone: the server settles a delegated fork by its launch, takes no
 * missing receipt as proof that nothing ran, and keeps its slot from later ones
 * until then. Nothing is mounted, so no directory in them is looked up. Each is
 * bound on its own, so one that fails, or whose Location is not where Git was
 * asked any more, is told of and the others are launched all the same. None is
 * once the launch is stopped or the review is not where it was admitted: each
 * step here can take as long as Git does, so a stop is looked for before every
 * one, and what was launched by then is answered without the rest.
 */
async function launchBoundForks(attachments:readonly IdentifiedAttachment[],root:ReturnType<typeof attachmentForks>,places:readonly IdentifiedPlace[],stopped:AbortSignal):Promise<UnlaunchedFork[]>{
 const failures:UnlaunchedFork[]=[];
 let over=false;
 const admit=async(place:IdentifiedPlace)=>{
  const looks=stopped.aborted?null:await lookAgain([place,...places]).catch(()=>null);
  over=stopped.aborted||!looks||looks.slice(1).some(({changed})=>changed);
  if(over||looks![0]!.changed)throw new Error(ATTACHMENT_CHANGED);
 };
 for(const identified of attachments){
  const ref=identified.attachment.execution_workspace;
  if(!ref)continue;
  if(stopped.aborted)break;
  try{
   const workspaces=await registeredWorkspaces();
   if(stopped.aborted)break;
   await root(identified,ref,workspaces,admit);
  }catch(error){
   if(over)break;
   if(!failures.some(failure=>failure.error===error))failures.push({id:ref.id,error});
  }
 }
 return failures;
}

/**
 * Prepares the isolated attachments. An ordinary one is given exactly as it was
 * identified, not looked up again, so that what is compared when the Run starts
 * (`refusedUse`) is also what the Run gets.
 *
 * One under review is given in the reviewed worktree. A server that bound a fork
 * to it (every one did, once) still waits for that fork's launch report and saves
 * it when the Run ends, so the fork is prepared and reported as ever, but the
 * Run is neither told of it nor given it.
 *
 * `refused`: the reviewed version lacks a directory that is attached. That is
 * known before anything is prepared, and nothing is given then; the forks are
 * only launched (`launchBoundForks`), to be reported with the refusal.
 */
export async function prepareWorkspaceAttachments(input:AttachmentLaunch&{
 /** The caller holds the repository of each at the repository gate, admitted. */
 attachments:readonly IdentifiedAttachment[];workspaces:Record<string,string>;
 /** Where a review works and what it is of, as admitted: if it is refused, the forks bound to it are launched only while that is so. */
 reviewPlaces:readonly IdentifiedPlace[];
}):Promise<{mounts:AttachmentMount[];refused:string|null;failures:UnlaunchedFork[]}>{
 const {attachments,review}=input,root=attachmentForks(input),mounts:AttachmentMount[]=[];
 const reviewed=review?reviewedDirectories(review,attachments.map(({attachment})=>attachment)):null;
 if(reviewed&&!reviewed.complete)return {mounts,refused:REVIEW_UNAVAILABLE,failures:await launchBoundForks(attachments,root,input.reviewPlaces,input.stopped)};
 for(const identified of attachments){
  const {attachment,repository}=identified,ref=attachment.execution_workspace;
  let mount:PlaceMount&PlaceUse;
  if(ref){
   const prepared=await root(identified,ref,input.workspaces),under=reviewed?.worktrees.get(attachment);
   const worktree=under??ownedWorktree({root:prepared,gitCommonDir:repository!},ref.cwd_subpath,ENTRY_UNVERIFIED),{directory}=worktree;
   mount={path:directory,directory,worktree,...(under?{places:[identifiedAs(directory,repository)],refusal:REVIEW_UNAVAILABLE}:{places:[],refusal:ATTACHMENT_CHANGED,entryRefusal:ENTRY_UNVERIFIED})};
  }else{
   const path=requireSource(attachment,identified.path);
   mount={path,directory:identified.directory??path,places:[identified],worktree:null,refusal:ATTACHMENT_CHANGED};
  }
  mounts.push({workspace_location_id:attachment.mount_location_id??attachment.workspace_location_id,access_mode:attachment.access_mode,...mount});
 }
 return {mounts,refused:null,failures:[]};
}
export function attachmentReports(prepared:PreparedAttachment[]):HostWorkspaceLaunchReport[]{
 return prepared.map(({ref,locationId,worktree:w})=>({id:ref.id,generation:ref.generation,workspace_location_id:locationId,branch:w.branch,start_commit:w.startCommit,target_ref:w.targetRef,baseline_kind:w.baselineKind as 'committed'|'snapshot',snapshot_head:w.snapshotHead,baseline_tree:w.baselineTree,launch_sequence:w.launchSequence,first_launch:w.firstLaunch}));
}
/**
 * What a namespace needs of the repositories of the worktrees attached, each
 * once, with the access it was first attached with. Not of `own`, the worktree
 * the Run itself works in or reviews, which is mounted for that. A fork that is
 * only prepared to be settled is not among the mounts.
 */
export function attachmentGitBinds(mounts:readonly AttachmentMount[],own:WorktreePlace|null,readOnly:boolean){
 const seen=new Set([own?.root]);
 return mounts.flatMap(({worktree,access_mode})=>{
  if(!worktree||seen.has(worktree.root))return [];
  seen.add(worktree.root);
  return [{path:worktree.gitCommonDir,access_mode:'read' as const},{path:worktree.entry,access_mode:readOnly?'read' as const:access_mode}];
 });
}

export interface NamespaceBind {path:string;source?:string;access_mode:'read'|'write';}
/** What a paired Host's namespace has to keep a Run from writing in. */
export interface ReadGrants {
 /** The directories attached to be read. */
 sources:readonly string[];
 /** The Git directories of those that are the main worktree of a repository, wherever that is: their HEAD and index are in it. */
 repositories:readonly string[];
}
const isTop=(directory:string|null):directory is string=>directory!==null&&existsSync(join(directory,'.git'));
/** The entry of an attached worktree in its repository; null for the main one. */
const entryOf=({directory,repository}:IdentifiedPlace)=>directory&&repository?usedEntry({root:directory,gitCommonDir:repository}):null;
export function readGrants(attachments:readonly IdentifiedAttachment[],mounts:readonly {source:string;access_mode:'read'|'write'}[]):ReadGrants{
 return {
  sources:mounts.filter(({access_mode})=>access_mode==='read').map(({source})=>source),
  repositories:attachments.flatMap(place=>place.attachment.access_mode==='read'&&!place.attachment.execution_workspace&&place.repository&&isTop(place.directory)&&!entryOf(place)?[place.repository]:[]),
 };
}
/** `access` to a repository, but reading alone where it is that of a checkout attached to be read, or shares a directory with one. */
export const unlessRead=(access:'read'|'write',repository:string,{sources,repositories}:ReadGrants)=>
 repositories.some(read=>inside(repository,read))||sources.some(source=>inside(source,repository)||inside(repository,source))?'read' as const:access;
/**
 * What a paired Host's namespace needs of the repositories of what is used in
 * place, whose Git directory is elsewhere when it is a linked worktree. A Run
 * without a namespace writes there natively, so one that may write in a checkout
 * may here too. Not from a directory below the top of one: the rest of it is
 * not mounted, so Git does not find its way there, and told to would take the
 * rest for deleted and commit it as that.
 *
 * `own` is where the Run itself works, whatever an isolated workspace of the
 * same repository is given. One attached gets what is not `mounted` yet; what is
 * attached to be read stays so in a repository that is not (`ReadGrants`, and
 * the entry of a linked worktree).
 */
export function repositoryBinds({own,attachments,mounted,grants,readOnly}:{own:IdentifiedPlace|null;attachments:readonly IdentifiedAttachment[];mounted:readonly NamespaceBind[];grants:ReadGrants;readOnly:boolean}):NamespaceBind[]{
 const bind=({directory,repository}:IdentifiedPlace,access:'read'|'write'):NamespaceBind[]=>repository
  ?[{path:repository,access_mode:!readOnly&&isTop(directory)?unlessRead(access,repository,grants):'read'}]:[];
 return [
  ...(own?bind(own,'write'):[]),
  ...grants.repositories.map(path=>({path,access_mode:'read' as const})),
  ...attachments.flatMap(place=>{
   const {attachment,repository}=place;
   if(attachment.execution_workspace||!repository)return [];
   const entry=attachment.access_mode==='read'?entryOf(place):null;
   return [...(mounted.some(({path})=>inside(repository,path))?[]:bind(place,attachment.access_mode)),...(entry?[{path:entry,access_mode:'read' as const}]:[])];
  }),
 ];
}

/** An attachment as a command gets it: as it was identified, and its worktree there. */
export interface FoundAttachment {identified:IdentifiedAttachment;worktree:WorktreePlace;}
/**
 * Verifiers consume existing pinned workspaces; never create a source fallback.
 * Each is looked for in the directory it was identified as, and refused if its
 * Location does not lead there any more.
 */
export async function existingWorkspaceAttachments(attachments:readonly IdentifiedAttachment[]):Promise<FoundAttachment[]>{
 const workspaces=await registeredWorkspaces(),found:FoundAttachment[]=[];
 for(const identified of attachments){
  const {attachment,directory,repository}=identified,{execution_workspace:ref,workspace_location_id}=attachment;
  if(!ref)throw new Error('execution_workspace_attachment_reference_required');
  const now=await identifyLocation(attachment,workspaces);
  requireSource(attachment,now.path);
  if(!directory||now.directory!==directory||now.repository!==repository)throw new Error(ATTACHMENT_CHANGED);
  const worktree=await findWorktree(directory,{workspace_location_id,key:workspaceWorktreeKey(ref),subpath:ref.cwd_subpath},repository,ATTACHMENT_CHANGED);
  if(!worktree)throw new Error('execution_workspace_attachment_missing');
  found.push({identified,worktree});
 }
 return found;
}
/** What the command is told of its attachments (`entries`), and what else is mounted for them (`binds`). */
export function commandAttachmentMounts(found:readonly FoundAttachment[]){
 return {
  entries:found.map(({identified:{attachment:a},worktree})=>({workspace_location_id:a.mount_location_id??a.workspace_location_id,access_mode:a.access_mode,path:worktree.directory})),
  binds:found.flatMap(({identified:{attachment},worktree:w})=>[{path:w.gitCommonDir,access_mode:'read' as const},{path:w.entry,access_mode:attachment.access_mode}]),
 };
}
