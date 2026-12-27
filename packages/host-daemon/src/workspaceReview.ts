import type {ExecutionWorkspaceRef,HostLaunchWorkspaceAccess} from '@rainver/protocol';
import {runLocationGit} from '@rainver/folder-read';
import {checkLocationRepository,ownEntry,taskBranchRef,taskLeaseKey} from './taskWorktree.js';
import {executionWorkspacePath} from './executionWorkspace.js';
import type {IdentifiedPlace} from './locationPlace.js';
import {scopedDirectory} from './workspaceScope.js';
import type {WorktreePlace} from './worktreePlace.js';
import {workspaceWorktreeKey} from './worktreeIdentity.js';

/**
 * A read-only delegated review of an existing execution workspace (ADR 0029,
 * `review_commit`). The reviewer does not prepare, settle or checkpoint the
 * worktree: it mounts it read-only, under the worktree's lease held shared, so
 * readers run together and no writer, cleanup or release runs beside them.
 */
export function isWorkspaceReview(ref:ExecutionWorkspaceRef|undefined):ref is ExecutionWorkspaceRef&{review_commit:string}{
 return typeof ref?.review_commit==='string';
}

/** The lease every writer of that worktree takes exclusively. */
export function workspaceReviewLeaseKey(locationId:string,ref:ExecutionWorkspaceRef){
 return taskLeaseKey(locationId,workspaceWorktreeKey(ref));
}

/**
 * What a review is refused with when what it is to read is not there, or not
 * what it was: the server records a refusal by this name and nothing after it
 * (`recordReviewRefusal`), so it goes out as it is.
 */
export const REVIEW_UNAVAILABLE='execution_workspace_review_unavailable';

/** The existing worktree (never created here), and the reviewed subdirectory in it, where the review works. */
export async function workspaceReviewPaths(locationRoot:string,locationId:string,ref:ExecutionWorkspaceRef):Promise<{root:string;cwd:string}>{
 try{
  const root=await executionWorkspacePath(locationRoot,locationId,ref);
  return {root,cwd:scopedDirectory(root,ref.cwd_subpath)};
 }catch{throw new Error(REVIEW_UNAVAILABLE);}
}

/** A review as it is launched: the worktree it reads, and the Location that is of, as that was found. */
export interface WorkspaceReview {ref:ExecutionWorkspaceRef&{review_commit:string};locationId:string;source:IdentifiedPlace;root:string;cwd:string;}
/** The same with its basis verified and its lease held: the worktree, by its entry and where the review works in it. */
export interface VerifiedReview extends WorkspaceReview {worktree:WorktreePlace;}

/**
 * Whether an attachment is the repository under review by another of its names,
 * or a directory of it. The grant of that Location is the one the review itself
 * works under, so what it names is in the reviewed worktree. An attachment that
 * names another Location is a workspace of its own, whatever that leads to.
 */
export function underReview(review:WorkspaceReview|null,attachment:HostLaunchWorkspaceAccess):boolean{
 return review!==null&&attachment.execution_workspace!==undefined&&attachment.workspace_location_id===review.locationId;
}

/**
 * The reviewed worktree at the directories that such attachments name, by the
 * attachment. All are looked for at once, before anything is prepared: the
 * review is refused (`REVIEW_UNAVAILABLE`) if that version lacks any, which is
 * then not in the answer.
 */
export function reviewedDirectories(review:VerifiedReview,attachments:readonly HostLaunchWorkspaceAccess[]):{worktrees:Map<HostLaunchWorkspaceAccess,WorktreePlace>;complete:boolean}{
 const named=attachments.filter(attachment=>underReview(review,attachment)),worktrees=new Map<HostLaunchWorkspaceAccess,WorktreePlace>();
 for(const attachment of named){
  const subpath=attachment.execution_workspace?.cwd_subpath;
  try{worktrees.set(attachment,{...review.worktree,directory:scopedDirectory(review.root,subpath),subpath});}catch{/* It lacks that one. */}
 }
 return {worktrees,complete:worktrees.size===named.length};
}

/**
 * With the shared lease held: the workspace branch and the worktree HEAD are
 * exactly the frozen commit and nothing is uncommitted. Anything else means
 * the version under review is not the one the server froze; the review is
 * refused rather than reading a different version. `repository` is the one the
 * caller holds: the Location must still lead to it, and the worktree be its.
 */
export async function verifyWorkspaceReviewBasis(locationRoot:string,locationId:string,ref:ExecutionWorkspaceRef&{review_commit:string},repository:string|null):Promise<string|null>{
 const check=await checkLocationRepository(locationRoot);
 if(check.kind!=='repository'||check.repo.gitCommonDir!==repository)return REVIEW_UNAVAILABLE;
 const root=await executionWorkspacePath(check.repo.root,locationId,ref).catch(()=>null);
 if(!root||!ownEntry(check.repo,root))return REVIEW_UNAVAILABLE;
 const branch=await runLocationGit(['rev-parse','--verify',`${taskBranchRef(workspaceWorktreeKey(ref))}^{commit}`],check.repo.root);
 const head=await runLocationGit(['rev-parse','--verify','HEAD^{commit}'],root);
 if(branch.code!==0||head.code!==0)return REVIEW_UNAVAILABLE;
 if(branch.stdout.trim()!==ref.review_commit||head.stdout.trim()!==ref.review_commit)return 'execution_workspace_review_basis_moved';
 const status=await runLocationGit(['--no-optional-locks','status','--porcelain','--untracked-files=all'],root);
 if(status.code!==0)return REVIEW_UNAVAILABLE;
 return status.stdout.trim()?'execution_workspace_review_basis_moved':null;
}
