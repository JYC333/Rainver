import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/runRepositoryTypes.js";
import { readingRunAuthority } from "./envelopeAuthority.js";
import { lockContentAclDependencies, lockSourceConnectionDependencies, lockSourceItemDependencies } from "./deliveryReadLocks.js";

interface ReadingLockAuthority {
  lockAnnotationRunAuthority: typeof import("../sourceAnnotation/dispatch.js").lockAnnotationRunAuthority;
  lockProjectAudience: typeof import("../projects/access.js").lockProjectAudience;
  projectReaderIds: typeof import("../projects/access.js").projectReaderIds;
}

export async function lockReadingRunAuthorityWith(authority: ReadingLockAuthority, db: Queryable, full: RunRecord):Promise<void>{
  await authority.lockAnnotationRunAuthority(db,full);
  const scope=await readingRunAuthority(db,full);
  if(scope.assetId)await (await import('../evolution/assetLocks.js')).lockEvolutionAssets(db,[scope.assetId]);
  const spaceId=full.space_id;
  if(scope.deep?.original)await db.query('SELECT id FROM source_snapshots WHERE id=$1 AND space_id=$2 FOR SHARE',[scope.deep.original.snapshot_id,spaceId]);
  const { lockProjectAudience, projectReaderIds } = authority;
  // Canonical closure order: every Project audience (the Following goals' own
  // Projects included) before the goals, as Goal writers lock them (`lockGoal`).
  for(const id of scope.audienceProjects)await lockProjectAudience(db,spaceId,id);
  for(const ref of scope.following)await db.query(`SELECT g.id FROM source_goals g JOIN source_goal_versions v ON v.goal_id=g.id AND v.space_id=g.space_id WHERE g.id=$1 AND v.id=$2 AND g.space_id=$3 FOR SHARE OF g,v`,[ref.goal_id,ref.version_id,full.space_id]);
  for(const deps of scope.dependencies){
    const readers=deps.projectId?await projectReaderIds(db,spaceId,deps.projectId):[deps.readerUserId??full.instructed_by_user_id!];
    if(deps.caseId)await db.query(`SELECT id FROM evaluation_cases WHERE id=$1 AND space_id=$2 FOR SHARE`,[deps.caseId,spaceId]);
    for(const reader of readers.sort()){
      if(deps.itemId){await lockSourceItemDependencies(db,spaceId,deps.itemId,reader);await lockContentAclDependencies(db,spaceId,'source_item',deps.itemId,reader);}
      if(deps.connectionId){await lockSourceConnectionDependencies(db,spaceId,deps.connectionId,reader);await lockContentAclDependencies(db,spaceId,'source_connection',deps.connectionId,reader);}
      if(deps.artifactId)await lockContentAclDependencies(db,spaceId,'artifact',deps.artifactId,reader);
    }
  }
}

export type LockReadingRunAuthority = (db: Queryable, run: RunRecord) => Promise<void>;

const locksByConfig = new WeakMap<ServerConfig, LockReadingRunAuthority>();

export function bindReadingRunAuthority(config: ServerConfig, lock: LockReadingRunAuthority): void {
  locksByConfig.set(config, lock);
}

export function requireReadingRunAuthority(config: ServerConfig | undefined): LockReadingRunAuthority {
  const lock = config && locksByConfig.get(config);
  if (!lock) throw new Error("Reading Run authority is not composed for this server");
  return lock;
}
