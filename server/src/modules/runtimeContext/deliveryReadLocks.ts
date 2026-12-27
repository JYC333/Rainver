import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { projectFolderReadAccessSql } from "../access/projectFolderReadSql.js";
import { assertProjectHeld } from "../access/heldProjects.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";

/** Same canonical Source/Project ACL locks at Delivery and Source commit boundaries. */
/** One Source connection's read authority for a viewer, FOR SHARE and in Delivery order: the row, the viewer's subscriptions, its content ACL. */
export async function lockSourceConnectionAuthority(db:Queryable,spaceId:string,connectionId:string,viewerUserId:string):Promise<void>{
  await lockSourceConnectionDependencies(db,spaceId,connectionId,viewerUserId);
  await lockContentAclDependencies(db,spaceId,'source_connection',connectionId,viewerUserId);
}
export async function authorizeReferencedProject(
  db: Queryable,
  spaceId: string,
  projectId: string,
  viewerUserId: string,
): Promise<void> {
  if (!await lockReadableProject(db, spaceId, projectId, viewerUserId)) {
    throw new HttpError(404, "Invocation Delivery referenced Project is no longer readable");
  }
}

/** Locks the Project and the viewer's membership in it; true when the viewer may read it. */
async function lockReadableProject(
  db: Queryable,
  spaceId: string,
  projectId: string,
  viewerUserId: string,
): Promise<boolean> {
  assertProjectHeld(db, projectId);
  const project = await db.query<{ owner_user_id: string | null; space_type: string }>(
    `SELECT project.owner_user_id,space.type AS space_type
       FROM projects project JOIN spaces space ON space.id=project.space_id
      WHERE project.id=$1 AND project.space_id=$2 AND project.deleted_at IS NULL
      FOR SHARE OF project,space`,
    [projectId, spaceId],
  );
  const row = project.rows[0];
  if (!row) return false;
  if (row.space_type === "personal" || row.owner_user_id === viewerUserId) return true;
  const member = await db.query(
    `SELECT 1 FROM project_members
      WHERE space_id=$1 AND project_id=$2 AND user_id=$3 AND status='active' FOR SHARE`,
    [spaceId, projectId, viewerUserId],
  );
  return Boolean(member.rows[0]);
}

export async function lockContentAclDependencies(
  db: Queryable,
  spaceId: string,
  resourceType: string,
  resourceId: string,
  viewerUserId: string,
): Promise<void> {
  await db.query(`SELECT id FROM spaces WHERE id=$1 FOR SHARE`, [spaceId]);
  const definition = contentResourceDefinition(resourceType);
  if (!definition) throw new HttpError(409, `Invocation Delivery content type '${resourceType}' is not lockable`);
  const projectSelection = definition.projectColumn
    ? `${definition.projectColumn} AS project_id`
    : "NULL::varchar AS project_id";
  const accessProjectSelection = definition.accessProjectColumn
    ? `${definition.accessProjectColumn} AS access_project_id`
    : "NULL::varchar AS access_project_id";
  const folderSelection = definition.projectFolderColumn
    ? `${definition.projectFolderColumn} AS project_folder_id`
    : "NULL::varchar AS project_folder_id";
  const scope = await db.query<{ project_id: string | null; access_project_id: string | null; project_folder_id: string | null }>(
    `SELECT ${projectSelection},${accessProjectSelection},${folderSelection}
       FROM ${definition.tableName}
      WHERE space_id=$1 AND id=$2 FOR SHARE`,
    [spaceId, resourceId],
  );
  const row = scope.rows[0];
  if (!row) throw new HttpError(409, "Invocation Delivery content authority no longer exists");
  // The viewer's grant after the resource root, the order every audience writer
  // (`content.access.update`, the egress-review applier) takes them: root
  // `FOR UPDATE`, then the grant rows. Grant first would let a reader holding the
  // grant and a writer holding the root wait on each other.
  await db.query(
    `SELECT id FROM content_access_grants
      WHERE space_id=$1 AND resource_type=$2 AND resource_id=$3
        AND grantee_user_id=$4 AND revoked_at IS NULL FOR SHARE`,
    [spaceId, resourceType, resourceId, viewerUserId],
  );
  // The read rule's Project scope is an OR: no Project, the object's own
  // Project, or any Project it is shared to. The share rows are locked
  // either way; one readable Project is enough.
  const sharedProjectIds = definition.projectShare
    ? (await db.query<{ project_id: string }>(
        `SELECT ${definition.projectShare.projectColumn} AS project_id FROM ${definition.projectShare.tableName}
          WHERE space_id=$1 AND ${definition.projectShare.resourceColumn}=$2 AND ${definition.projectShare.revokedColumn} IS NULL
          ORDER BY ${definition.projectShare.projectColumn}
          FOR SHARE`,
        [spaceId, resourceId],
      )).rows.map((share) => share.project_id)
    : [];
  // The retained access Project is mandatory, independent of Project shares.
  if (row.access_project_id) {
    await authorizeReferencedProject(db, spaceId, row.access_project_id, viewerUserId);
  }
  if (row.project_id) {
    let readable = false;
    for (const projectId of [row.project_id, ...sharedProjectIds]) {
      if (await lockReadableProject(db, spaceId, projectId, viewerUserId)) {
        readable = true;
        break;
      }
    }
    if (!readable) throw new HttpError(404, "Invocation Delivery referenced Project is no longer readable");
  }
  if (row.project_folder_id) {
    const folder = await db.query<{ project_id: string | null }>(
      `SELECT folder.project_id FROM project_folders folder
        WHERE folder.id=$1 AND folder.space_id=$2 AND folder.status='active'
          AND ${projectFolderReadAccessSql({ spaceExpr: "folder.space_id", projectFolderExpr: "folder.id", userExpr: "$3" })}
        FOR SHARE OF folder`,
      [row.project_folder_id, spaceId, viewerUserId],
    );
    if (!folder.rows[0]) throw new HttpError(409, "Invocation Delivery content Folder is no longer readable");
    if (folder.rows[0].project_id) {
      await authorizeReferencedProject(db, spaceId, folder.rows[0].project_id, viewerUserId);
    }
  }
}

/** Canonical Source/Artifact locks for an explicitly bounded reading investigation. */
export async function lockSourceReadingReferences(db:Queryable,spaceId:string,refs:readonly {item_id:string;artifact_id:string}[],userId:string,targetItemId?:string){
  // Lock publication and history items in one order before any shared locks
  // are upgraded by the Source writer (two articles may cite each other).
  if(targetItemId)await db.query(`SELECT id FROM source_items WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`,[spaceId,[...new Set([targetItemId,...refs.map(ref=>ref.item_id)])].sort()]);
  if(targetItemId)await db.query(`SELECT id FROM source_snapshots WHERE space_id=$1 AND artifact_id=ANY($2::varchar[]) ORDER BY id FOR SHARE`,[spaceId,refs.map(ref=>ref.artifact_id)]);
  for(const ref of [...refs].sort((a,b)=>a.item_id.localeCompare(b.item_id))){
    await lockSourceItemDependencies(db,spaceId,ref.item_id,userId);
    await lockContentAclDependencies(db,spaceId,'source_item',ref.item_id,userId);
    await lockContentAclDependencies(db,spaceId,'artifact',ref.artifact_id,userId);
  }
}

export async function lockSourceItemDependencies(
  db: Queryable,
  spaceId: string,
  sourceItemId: string,
  viewerUserId: string,
): Promise<void> {
  const item = await db.query<{ connection_id: string | null }>(
    `SELECT connection_id FROM source_items
      WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE`,
    [spaceId, sourceItemId],
  );
  if (!item.rows[0]) throw new HttpError(409, "Invocation Delivery Source Item is no longer readable");
  if (item.rows[0].connection_id) {
    await lockSourceConnectionDependencies(db, spaceId, item.rows[0].connection_id, viewerUserId);
  }
}

export async function lockSourceConnectionDependencies(
  db: Queryable,
  spaceId: string,
  connectionId: string,
  viewerUserId: string,
): Promise<void> {
  await lockRequiredRow(db,
    `SELECT id FROM source_connections
      WHERE space_id=$1 AND id=$2 AND status<>'archived' AND deleted_at IS NULL FOR SHARE`,
    [spaceId, connectionId],
    "Invocation Delivery Source connection is no longer readable",
  );
  await db.query(
    `SELECT subscription.id FROM source_channel_user_subscriptions subscription
      JOIN source_channels channel ON channel.id=subscription.source_channel_id
        AND channel.space_id=subscription.space_id
     WHERE subscription.space_id=$1 AND channel.source_connection_id=$2
       AND subscription.user_id=$3 AND subscription.status='subscribed'
     FOR SHARE OF subscription,channel`,
    [spaceId, connectionId, viewerUserId],
  );
}

export async function lockRequiredRow(
  db: Queryable,
  sql: string,
  params: unknown[],
  message: string,
): Promise<void> {
  const result = await db.query(sql, params);
  if (!result.rows[0]) throw new HttpError(409, message);
}
