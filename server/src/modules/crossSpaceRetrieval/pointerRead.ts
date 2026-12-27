import { PERSONAL_AGGREGATED_RESOURCE_TYPES } from "./pointerRegistry.js";
import type { ContentReadOptions } from "../access/contentAccessQuery.js";
import { excerptAroundQuery } from '../retrieval/normalize.js';
import { lockRetrievalReleaseBatch, withheldPinnedReleaseRefs, type ReleaseRef } from '../retrieval/releaseClosure.js';
import { personalReceiptSpace } from '../access/personalSpace.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";
import type { CrossSpaceResolvedItem, RetrievalObjectType } from '@rainver/protocol';
import type { RetrievalRegistry } from '../retrieval/registry.js';
import { RetrievalSearchService } from '../retrieval/searchService.js';
import { HttpError, type Queryable } from '../routeUtils/common.js';
import { ContentAccessAuditService, contentResourceTypeForRetrievalObject } from '../contentAccess/audit.js';

export interface SpaceRow {
  id: string;
  name: string;
  type: string;
  created_by_user_id: string | null;
  role: string;
  egress_notifications_enabled: boolean;
}

interface PointerRow {
  pointer_id: string;
  space_id: string;
  resource_type: RetrievalObjectType;
  resource_id: string;
  space_name: string;
  egress_notifications_enabled: boolean;
}

/** Current authority for the saved pointers a search, disclosure or Artifact references. */
export class CrossSpacePointerReaderWithRegistry {
  constructor(
    protected readonly pool: Queryable,
    private readonly registry: RetrievalRegistry,
    protected readonly auditReads: boolean,
  ) {}

  protected async pinRefs(userId:string,refs:readonly {space_id:string;object_type:ReleaseRef['object_type'];object_id:string}[],extraSpaces:readonly string[]=[],artifacts:readonly {space_id:string;id:string}[]=[]):Promise<void>{
    const personal=await personalReceiptSpace(this.pool,userId);
    const spaceIds=[...new Set([personal,...extraSpaces,...artifacts.map(r=>r.space_id),...refs.map(r=>r.space_id)])].sort();
    await lockRetrievalReleaseBatch(this.pool,spaceIds.map(space=>({space,user:userId,...(space!==personal?{allowInactiveViewer:true as const}:{}),groups:[{registry:this.registry,refs:refs.filter(r=>r.space_id===space)}],additional:artifacts.filter(a=>a.space_id===space).map(a=>({object_type:'artifact' as const,object_id:a.id}))})));
    if(await personalReceiptSpace(this.pool,userId)!==personal)throw new HttpError(409,'Personal Space changed');
  }

  /** Receipt admission is independent of source authority. Discovery is repeated
   * after the complete global lock set; missing pointers remain unresolved. */
  async preparePointers(userId:string,pointerIds:string[],artifacts:readonly {space_id:string;id:string}[]=[]):Promise<void>{
    const before=await this.loadPointerRows(userId,pointerIds);
    await this.pinRefs(userId,before.map(r=>({space_id:r.space_id,object_type:r.resource_type,object_id:r.resource_id})),[],artifacts);
    if(canonical(before)!==canonical(await this.loadPointerRows(userId,pointerIds)))throw new HttpError(409,'Retrieval pointers changed');
  }

  async authorizeStoredResult(userId:string,output:unknown,options:ContentReadOptions={}):Promise<void>{
    const out=output as {items?:CrossSpaceResolvedItem[];artifact_id?:string;disclosure_id?:string;source_space_ids?:string[];session_id?:string};
    let query:string|undefined;
    if(out.session_id){
      const session=(await this.pool.query<{query:string}>('SELECT query FROM cross_space_retrieval_sessions WHERE id=$1 AND user_id=$2',[out.session_id,userId])).rows[0];
      if(!session)throw new HttpError(404,'Retrieval session not found');query=session.query;
    }
    let pointerIds=out.items?.map(i=>i.pointer.pointer_id)??[];
    let artifact: {space_id:string;metadata_json:{source_pointers?:Array<{pointer_id:string}>;source_access_levels?:Array<{pointer_id:string;access_level:string}>}}|undefined;
    if(out.artifact_id){
      const row=(await this.pool.query<{space_id:string;metadata_json:{source_pointers?:Array<{pointer_id:string}>;source_access_levels?:Array<{pointer_id:string;access_level:string}>}}>("SELECT space_id,metadata_json FROM artifacts WHERE id=$1 AND owner_user_id=$2 AND visibility='private'",[out.artifact_id,userId])).rows[0];
      if(!row)throw new HttpError(404,'Artifact not found');
      artifact=row;
      if(!Array.isArray(row.metadata_json?.source_pointers)||!row.metadata_json.source_pointers.length||row.metadata_json.source_pointers.some(p=>typeof p?.pointer_id!=='string'))throw new HttpError(404,'Artifact lineage not found');
      pointerIds=row.metadata_json.source_pointers.map(p=>p.pointer_id);
    }
    if(out.disclosure_id){
      const row=(await this.pool.query<{pointer_ids_json:string[]}>('SELECT pointer_ids_json FROM cross_space_egress_disclosures WHERE id=$1 AND user_id=$2',[out.disclosure_id,userId])).rows[0];
      if(!row)throw new HttpError(404,'Disclosure not found');
      pointerIds=row.pointer_ids_json;
    }
    await this.preparePointers(userId,pointerIds,artifact?[{space_id:artifact.space_id,id:out.artifact_id!}]:[]);
    if(artifact){
      const current=(await this.pool.query("SELECT space_id,metadata_json FROM artifacts WHERE id=$1 AND owner_user_id=$2 AND visibility='private'",[out.artifact_id,userId])).rows[0];
      if(canonical(artifact)!==canonical(current))throw new HttpError(409,'Stored retrieval lineage changed');
    }
    const rows=await this.loadPointerRows(userId,pointerIds);
    if(rows.length!==pointerIds.length)throw new HttpError(404,'Retrieval pointer not found');
    const resolved=[];
    for(const row of rows){
      const requirements=artifact?.metadata_json.source_access_levels;
      if(requirements&&(!Array.isArray(requirements)||requirements.length!==pointerIds.length||requirements.some(r=>!pointerIds.includes(r.pointer_id)||!['summary','full'].includes(r.access_level))||new Set(requirements.map(r=>r.pointer_id)).size!==pointerIds.length))throw new HttpError(404,'Artifact lineage not found');
      // Older artifacts have no access snapshot, so their derived body needs full.
      const requireFull=Boolean(artifact&&(!requirements||requirements.find(r=>r.pointer_id===row.pointer_id)?.access_level==='full'));
      const item=await this.revalidatePointer(userId,row,this.pool,requireFull,options);
      if(!item)throw new HttpError(404,'Retrieval pointer not found');
      const released=out.items?.find(i=>i.pointer.pointer_id===row.pointer_id);
      const snippet=query===undefined?item.snippet:item.snippet?excerptAroundQuery(item.snippet,query):null;
      if(released&&(released.title!==item.title||released.space_name!==item.space_name||released.snippet!==snippet))throw new HttpError(404,'Retrieval content changed');
      resolved.push(item);
    }
    if(out.disclosure_id&&!sameSettingsSnapshot((output as {source_spaces:unknown}).source_spaces,groupResolved(resolved,await this.activeSpaces(userId))))throw new HttpError(409,'Source Space egress settings changed; disclose again');
    await this.recordPointerReads(userId,rows.map(r=>({spaceId:r.space_id,resourceType:r.resource_type,resourceId:r.resource_id})));
  }

  protected async activeSpaces(
    userId: string,
    db: Queryable = this.pool,
    lockForEgress = false,
    spaceIds?: readonly string[],
  ): Promise<SpaceRow[]> {
    if (spaceIds?.length === 0) return [];
    const params: unknown[] = [userId];
    const spaceFilter = spaceIds
      ? "AND s.id = ANY($2::varchar[])"
      : "";
    if (spaceIds) params.push(spaceIds);
    const result = await db.query<SpaceRow>(
      `SELECT s.id, s.name, s.type, s.created_by_user_id, m.role,
              s.egress_notifications_enabled
         FROM space_memberships m
         JOIN spaces s ON s.id = m.space_id
        WHERE m.user_id = $1 AND m.status = 'active'
        ${spaceFilter}
        ORDER BY s.id
        ${lockForEgress ? "FOR SHARE OF s" : ""}`,
      params,
    );
    return result.rows;
  }

  protected async loadPointerRows(userId: string, pointerIds: string[], db: Queryable = this.pool): Promise<PointerRow[]> {
    if (pointerIds.length === 0) return [];
    const result = await db.query<PointerRow>(
      `SELECT p.id AS pointer_id, p.resource_space_id AS space_id,
              p.resource_type, p.resource_id, s.name AS space_name,
              s.egress_notifications_enabled
         FROM cross_space_retrieval_pointers p
         JOIN spaces s ON s.id = p.resource_space_id
        WHERE p.user_id = $1 AND p.id = ANY($2::varchar[])`,
      [userId, pointerIds],
    );
    return result.rows;
  }

  protected async revalidatePointer(userId: string, row: PointerRow, db: Queryable = this.pool, requireFull=false, options:ContentReadOptions={}): Promise<CrossSpaceResolvedItem | null> {
    const adapter = this.registry.adapterFor(row.resource_type);
    if (!adapter || !PERSONAL_AGGREGATED_RESOURCE_TYPES.includes(row.resource_type as never)) return null;
    if(requireFull&&await withheldPinnedReleaseRefs(db,{spaceId:row.space_id,userId},[{registry:this.registry,refs:[{object_type:row.resource_type,object_id:row.resource_id}]}],null,{canonical:true,...options}))return null;
    const allowed=await new RetrievalSearchService(db,this.registry).revalidateCanonicalForRelease({spaceId:row.space_id,viewerUserId:userId},[{object_type:row.resource_type,object_id:row.resource_id}],options);
    if(!allowed.has(row.resource_type+':'+row.resource_id))return null;
    const object = await adapter.revalidate(db, row.space_id, row.resource_type, row.resource_id, userId, options);
    if (!object) return null;
    return {
      pointer: { pointer_id: row.pointer_id, space_id: row.space_id, resource_type: row.resource_type, id: row.resource_id },
      space_name: row.space_name,
      title: object.title,
      snippet: object.text,
      score: 0,
    };
  }

  protected async recordPointerReads(userId: string, refs: Array<{
    spaceId: string;
    resourceType: RetrievalObjectType;
    resourceId: string;
  }>, db: Queryable = this.pool): Promise<void> {
    if(!this.auditReads)return;
    const grouped = new Map<string, { spaceId: string; resourceType: string; ids: string[] }>();
    for (const ref of refs) {
      const resourceType = contentResourceTypeForRetrievalObject(ref.resourceType);
      if (!resourceType) continue;
      const key = `${ref.spaceId}:${resourceType}`;
      const current = grouped.get(key) ?? { spaceId: ref.spaceId, resourceType, ids: [] };
      current.ids.push(ref.resourceId);
      grouped.set(key, current);
    }
    const audit = new ContentAccessAuditService(db);
    for (const group of grouped.values()) {
      await audit.recordReads({
        spaceId: group.spaceId,
        resourceType: group.resourceType,
        resourceIds: group.ids,
        viewerUserId: userId,
        accessType: "explicit_read",
        reason: "cross-space retrieval pointer resolution",
      });
    }
  }
}

export function sameSettingsSnapshot(
  stored: unknown,
  current: Array<{
    space_id: string;
    egress_notifications_enabled: boolean;
    pointers: Array<{ resource_type: RetrievalObjectType; id: string }>;
  }>,
): boolean {
  if (!Array.isArray(stored)) return false;
  const normalize = (rows: unknown[]) => rows.map((entry) => {
    const row = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return {
      space_id: typeof row.space_id === "string" ? row.space_id : "",
      egress_notifications_enabled: row.egress_notifications_enabled === true,
      pointers: normalizeResourcePointers(row.pointers),
    };
  }).sort((a, b) => a.space_id.localeCompare(b.space_id));
  return JSON.stringify(normalize(stored)) === JSON.stringify(normalize(current));
}

export function groupResolved(resolved: CrossSpaceResolvedItem[], spaces: SpaceRow[]) {
  const spaceById = new Map(spaces.map((space) => [space.id, space]));
  const grouped = new Map<string, {
    space_id: string;
    space_name: string;
    egress_notifications_enabled: boolean;
    pointers: Array<{ resource_type: RetrievalObjectType; id: string }>;
  }>();
  for (const item of resolved) {
    const space = spaceById.get(item.pointer.space_id);
    if (!space) throw new HttpError(404, "source Space membership is no longer active");
    const group = grouped.get(space.id) ?? {
      space_id: space.id,
      space_name: space.name,
      egress_notifications_enabled: space.egress_notifications_enabled,
      pointers: [],
    };
    if (!group.pointers.some((pointer) =>
      pointer.resource_type === item.pointer.resource_type && pointer.id === item.pointer.id)) {
      group.pointers.push({ resource_type: item.pointer.resource_type, id: item.pointer.id });
    }
    grouped.set(space.id, group);
  }
  return [...grouped.values()]
    .map((group) => ({ ...group, pointers: normalizeResourcePointers(group.pointers) }))
    .sort((a, b) => a.space_id.localeCompare(b.space_id));
}

function normalizeResourcePointers(value: unknown): Array<{
  resource_type: RetrievalObjectType;
  id: string;
}> {
  if (!Array.isArray(value)) return [];
  const keyed = new Map<string, { resource_type: RetrievalObjectType; id: string }>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.resource_type !== "string" || typeof row.id !== "string") continue;
    if (!PERSONAL_AGGREGATED_RESOURCE_TYPES.includes(row.resource_type as never)) continue;
    keyed.set(`${row.resource_type}\u0000${row.id}`, {
      resource_type: row.resource_type as RetrievalObjectType,
      id: row.id,
    });
  }
  return [...keyed.values()].sort((a, b) =>
    a.resource_type.localeCompare(b.resource_type) || a.id.localeCompare(b.id));
}
