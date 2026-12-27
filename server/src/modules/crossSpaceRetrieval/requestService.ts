import { CrossSpacePointerReader, groupResolved, personalAggregatedRetrievalRegistry, PERSONAL_AGGREGATED_RESOURCE_TYPES, sameSettingsSnapshot, type SpaceRow } from "./service.js";
import { contentDecisionFromDb } from '../access/contentAccessQuery.js';
import { releaseRootResource, type ReleaseRef } from '../retrieval/releaseClosure.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { lockSpaceRole } from '../spaces/roleLock.js';
import { randomUUID } from "node:crypto";
import type {
  CrossSpaceResolvedItem,
  CrossSpaceRetrievalResponse,
  RetrievalObjectType,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { insertArtifactRow } from "../artifacts/reviewArtifactWriter.js";
import { RetrievalSearchService } from "../retrieval/searchService.js";
import { HttpError, withQueryableTransaction, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { NOTICE_LINK_GROUPS, NOTICE_LINK_GROUPS_KEY, NOTICE_READER_GROUPS, NOTICE_READER_GROUPS_KEY, notifyContentEgress, singletonGroups, visibleNoticePointers, type EgressGroup, type NoticeCatalogs } from "./egressNotificationPointers.js";

const DISCLOSURE_TTL_MS = 15 * 60 * 1000;

export class CrossSpaceRetrievalService extends CrossSpacePointerReader {
  /** `catalogs`: the running server's catalogs a notice may name (`NoticeCatalogs`), for the notice listing. */
  constructor(pool: Queryable, auditReads = true, private readonly catalogs: NoticeCatalogs = {}) {
    super(pool, auditReads);
  }

  static fromConfig(config: ServerConfig): CrossSpaceRetrievalService {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new CrossSpaceRetrievalService(getDbPool(config.databaseUrl), true, { catalogRoot: config.catalogRoot, config });
  }

  async prepareSearch(input: {userId:string;query:string;resourceTypes?:RetrievalObjectType[];maxResults?:number}) {
    const spaces = await this.activeSpaces(input.userId);
    const personalSpace = requirePersonalSpace(spaces, input.userId);
    const resourceTypes = input.resourceTypes ?? [...PERSONAL_AGGREGATED_RESOURCE_TYPES];
    assertExceptionTypes(resourceTypes);
    const maxResults = Math.min(Math.max(input.maxResults ?? 20, 1), 50);

    const recall=async()=>{
    const perSpace = [];
    for(const space of spaces){
      const result = await new RetrievalSearchService(
        this.pool,
        personalAggregatedRetrievalRegistry(this.pool),
      ).search({
        spaceId: space.id,
        viewerUserId: input.userId,
        objectTypes: resourceTypes,
        query: input.query,
        maxResults,
        mode: "lexical",
        skipAudit: true,
      });
      perSpace.push(result.items.map((item) => ({ space, item })));
    }

    return perSpace.flat()
      .sort((a, b) => b.item.score - a.item.score || a.space.id.localeCompare(b.space.id)
        || a.item.object_id.localeCompare(b.item.object_id))
      .slice(0, maxResults);

    };
    let selected=await recall();
    await this.pinRefs(input.userId, selected.map(({space,item})=>({space_id:space.id,object_type:item.object_type,object_id:item.object_id})),spaces.map(s=>s.id));
    const after=await this.activeSpaces(input.userId);
    if(canonical(spaces)!==canonical(after))throw new HttpError(409,'Retrieval Space scope changed');
    for(const {space,item} of selected)if(await this.withheld(input.userId,space.id,[{object_type:item.object_type,object_id:item.object_id}]))throw new HttpError(409,'Retrieval authority changed');
    const current=await recall();
    const identities=(rows:typeof selected)=>rows.map(r=>[r.space.id,r.item.object_type,r.item.object_id]);
    if(canonical(identities(selected))!==canonical(identities(current)))throw new HttpError(409,'Retrieval results changed; search again');
    selected=current;
    const prepared={spaces,personalSpace,selected};
    return prepared;
  }

  private async withheld(userId:string,spaceId:string,refs:readonly ReleaseRef[]):Promise<number>{
    const allowed=await new RetrievalSearchService(this.pool,personalAggregatedRetrievalRegistry(this.pool)).revalidateCanonicalForRelease({spaceId,viewerUserId:userId},refs);
    return refs.filter(r=>!allowed.has(r.object_type+':'+r.object_id)).length;
  }

  async search(input: {
    userId: string;
    query: string;
    resourceTypes?: RetrievalObjectType[];
    maxResults?: number;
  }, prepared?:Awaited<ReturnType<CrossSpaceRetrievalService["prepareSearch"]>>): Promise<CrossSpaceRetrievalResponse> {
    return withQueryableTransaction(this.pool,async client=>{
    const owner=new CrossSpaceRetrievalService(client,this.auditReads);
    const {personalSpace,selected}=prepared??await owner.prepareSearch(input);
    await owner.recordPointerReads(input.userId,selected.map(({space,item})=>({spaceId:space.id,resourceType:item.object_type,resourceId:item.object_id})));
    const sessionId = randomUUID();
    const pointerIds = selected.map(() => randomUUID());
      await client.query(
        `INSERT INTO cross_space_retrieval_sessions
           (id, user_id, personal_space_id, query, created_at)
         VALUES ($1, $2, $3, $4, now())`,
        [sessionId, input.userId, personalSpace.id, input.query],
      );
      for (let i = 0; i < selected.length; i += 1) {
        const selectedItem = selected[i]!;
        await client.query(
          `INSERT INTO cross_space_retrieval_pointers
             (id, session_id, user_id, resource_space_id, resource_type, resource_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, now())`,
          [pointerIds[i], sessionId, input.userId, selectedItem.space.id,
            selectedItem.item.object_type, selectedItem.item.object_id],
        );
      }

    return {
      session_id: sessionId,
      items: selected.map((entry, index) => ({
        pointer: {
          pointer_id: pointerIds[index]!,
          space_id: entry.space.id,
          resource_type: entry.item.object_type,
          id: entry.item.object_id,
        },
        space_name: entry.space.name,
        title: entry.item.title,
        snippet: entry.item.snippet,
        score: entry.item.score,
      })),
      source_space_ids: [...new Set(selected.map((entry) => entry.space.id))],
      fused_conclusion: null,
      canonical_write_performed: false,
    };
    });
  }

  async resolve(userId: string, pointerIds: string[]): Promise<{
    items: CrossSpaceResolvedItem[];
    unresolved_pointer_ids: string[];
  }> {
    return withQueryableTransaction(this.pool, async (client) => {
      await new CrossSpaceRetrievalService(client,this.auditReads).preparePointers(userId,pointerIds);
      const rows = await this.loadPointerRows(userId, pointerIds, client);
      const byId = new Map(rows.map((row) => [row.pointer_id, row]));
      const items: CrossSpaceResolvedItem[] = [];
      const unresolved: string[] = [];
      for (const pointerId of pointerIds) {
        const row = byId.get(pointerId);
        if (!row) {
          unresolved.push(pointerId);
          continue;
        }
        const resolved = await this.revalidatePointer(userId, row, client);
        if (!resolved) {
          unresolved.push(pointerId);
          continue;
        }
        items.push(resolved);
      }
      await this.recordPointerReads(userId, refsForAccessAudit(items), client);
      return { items, unresolved_pointer_ids: unresolved };
    });
  }

  async storeSingleSourceSummary(userId: string, pointerIds: string[], summary: string): Promise<{
    artifact_id: string;
    source_space_id: string;
  }> {
    return withQueryableTransaction(this.pool, async (client) => {
      await new CrossSpaceRetrievalService(client,this.auditReads).preparePointers(userId,pointerIds);
      const resolved = await this.resolveAll(userId, pointerIds, client);
      const sourceSpaces = new Set(resolved.map((item) => item.pointer.space_id));
      if (sourceSpaces.size !== 1) {
        throw new HttpError(422, "single-source summary requires pointers from exactly one Space");
      }
      const sourceSpaceId = resolved[0]!.pointer.space_id;
      const artifactId = await insertArtifactRow(client, {
        spaceId: sourceSpaceId,
        ownerUserId: userId,
        artifactType: "cross_space_source_summary",
        title: "Personal source summary",
        content: summary,
        metadata: {
          kind: "cross_space_source_summary",
          source_pointers: resolved.map((item) => item.pointer),
          source_access_levels: await this.readLevels(userId,resolved,client),
        },
        canonicalFormat: "cross_space_source_summary.v1",
        visibility: "private",
      });
      return { artifact_id: artifactId, source_space_id: sourceSpaceId };
    });
  }

  async discloseEgress(userId: string, pointerIds: string[]): Promise<{
    disclosure_id: string;
    expires_at: string;
    source_spaces: Array<{
      space_id: string;
      space_name: string;
      egress_notifications_enabled: boolean;
      pointers: Array<{ resource_type: RetrievalObjectType; id: string }>;
    }>;
  }> {
    return withQueryableTransaction(this.pool, async (client) => {
      await new CrossSpaceRetrievalService(client,this.auditReads).preparePointers(userId,pointerIds);
      const resolved = await this.resolveAll(userId, pointerIds, client);
      const spaces = await this.activeSpaces(userId, client);
      const personalSpace = requirePersonalSpace(spaces, userId);
      const bySpace = groupResolved(resolved, spaces);
      if (bySpace.length < 2) throw new HttpError(422, "fused conclusion requires at least two source Spaces");
      const disclosureId = randomUUID();
      const expiresAt = new Date(Date.now() + DISCLOSURE_TTL_MS).toISOString();
      await client.query(
        `INSERT INTO cross_space_egress_disclosures
           (id, user_id, personal_space_id, pointer_ids_json, settings_snapshot_json,
            disclosed_at, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, now(), $6)`,
        [disclosureId, userId, personalSpace.id, JSON.stringify(normalizeIds(pointerIds)),
          JSON.stringify(bySpace), expiresAt],
      );
      return { disclosure_id: disclosureId, expires_at: expiresAt, source_spaces: bySpace };
    });
  }

  async storeFusedConclusion(input: {
    userId: string;
    disclosureId: string;
    pointerIds: string[];
    conclusion: string;
  }): Promise<{ artifact_id: string; egress_record_ids: string[] }> {
    return withQueryableTransaction(this.pool, async (client) => {
      await new CrossSpaceRetrievalService(client,this.auditReads).preparePointers(input.userId,input.pointerIds);
      const disclosure = await client.query<{
        personal_space_id: string;
        pointer_ids_json: unknown;
        settings_snapshot_json: unknown;
        expires_at: Date | string;
        consumed_at: Date | string | null;
      }>(
        `SELECT personal_space_id, pointer_ids_json, settings_snapshot_json,
                expires_at, consumed_at
           FROM cross_space_egress_disclosures
          WHERE id = $1 AND user_id = $2
          FOR UPDATE`,
        [input.disclosureId, input.userId],
      );
      const row = disclosure.rows[0];
      if (!row) throw new HttpError(404, "egress disclosure not found");
      if (row.consumed_at) throw new HttpError(409, "egress disclosure already consumed");
      if (new Date(row.expires_at).getTime() <= Date.now()) throw new HttpError(409, "egress disclosure expired");
      if (!sameIds(row.pointer_ids_json, input.pointerIds)) {
        throw new HttpError(422, "pointer_ids must match the disclosed set");
      }

      const resolved = await this.resolveAll(input.userId, input.pointerIds, client);
      const contributingSpaceIds = [...new Set(
        resolved.map((item) => item.pointer.space_id),
      )];
      const activeSpaces = await this.activeSpaces(
        input.userId,
        client,
        true,
        contributingSpaceIds,
      );
      if(requirePersonalSpace(await this.activeSpaces(input.userId,client),input.userId).id!==row.personal_space_id)throw new HttpError(409,'Personal Space changed');
      const bySpace = groupResolved(resolved, activeSpaces);
      if (bySpace.length < 2) throw new HttpError(422, "fused conclusion requires at least two source Spaces");
      if (!sameSettingsSnapshot(row.settings_snapshot_json, bySpace)) {
        throw new HttpError(409, "source Space egress settings changed; disclose again");
      }

      const artifactId = await insertArtifactRow(client, {
        spaceId: row.personal_space_id,
        ownerUserId: input.userId,
        artifactType: "cross_space_fused_conclusion",
        title: "Stored cross-Space conclusion",
        content: input.conclusion,
        metadata: {
          kind: "cross_space_fused_conclusion",
          source_pointers: resolved.map((item) => item.pointer),
          source_access_levels: await this.readLevels(input.userId,resolved,client),
          disclosure_id: input.disclosureId,
        },
        canonicalFormat: "cross_space_fused_conclusion.v1",
        visibility: "private",
      });

      const egressRecordIds: string[] = [];
      for (const source of bySpace) {
        const sourcePointers = resolved
          .filter((item) => item.pointer.space_id === source.space_id)
          .map((item) => item.pointer);
        egressRecordIds.push(await recordContentEgress(client, {
          sourceSpaceId: source.space_id, actorUserId: input.userId, personalSpaceId: row.personal_space_id,
          target: { artifactId, disclosureId: input.disclosureId }, sourcePointers,
          notify: source.egress_notifications_enabled,
        }));
      }
      await client.query(
        `UPDATE cross_space_egress_disclosures SET consumed_at = now() WHERE id = $1`,
        [input.disclosureId],
      );
      return { artifact_id: artifactId, egress_record_ids: egressRecordIds };
    });
  }

  async updateEgressNotificationSetting(userId: string, spaceId: string, enabled: boolean): Promise<{
    space_id: string;
    egress_notifications_enabled: boolean;
    updated_at: string;
  }> {
    return withQueryableTransaction(this.pool, client => updateEgressNotificationSetting(client, userId, spaceId, enabled));
  }

  /**
   * The person's recent notices, newest first, at most `NOTIFICATION_PAGE`.
   * A content egress notice shows only the rows the person may read whole now
   * (`visibleEgressGroups`; one written before groups were kept by
   * `visibleLegacyEgressPointers`), so a Room or Project read revoked after
   * the notice withdraws it; a notice with nothing left is not returned, and
   * older visible notices take its place.
   */
  async listNotifications(userId: string): Promise<{ items: Array<Record<string, unknown>> }> {
    return withReadSnapshot(this.pool, async db => {
      const items: Array<Record<string, unknown>> = [];
      // The next batch starts after the last row read, by its stored time at full precision
      // (`cursor_at`): the public `created_at` keeps milliseconds only, and a notice later in the
      // same millisecond would otherwise be skipped.
      let cursor: { cursor_at: string; id: string } | null = null;
      for (let scanned = 0; items.length < NOTIFICATION_PAGE && scanned < NOTIFICATION_SCAN_LIMIT;) {
        const result: { rows: NotificationRow[] } = await db.query<NotificationRow>(
          `SELECT n.id, n.space_id, n.event_type, n.pointer_metadata_json,
                  n.created_at, n.read_at, n.created_at::text AS cursor_at
             FROM space_member_notifications n
             JOIN space_memberships m
               ON m.space_id = n.space_id AND m.user_id = $1 AND m.status = 'active'
            WHERE n.recipient_user_id = $1
              AND ($2::timestamptz IS NULL OR (n.created_at, n.id) < ($2::timestamptz, $3::varchar))
            ORDER BY n.created_at DESC, n.id DESC
            LIMIT $4`,
          [userId, cursor?.cursor_at ?? null, cursor?.id ?? null, NOTIFICATION_PAGE],
        );
        for (const row of result.rows) {
          const shown = await this.shownNotification(db, userId, row);
          if (shown) items.push(shown);
          if (items.length === NOTIFICATION_PAGE) break;
        }
        scanned += result.rows.length;
        if (result.rows.length < NOTIFICATION_PAGE) break;
        cursor = result.rows[result.rows.length - 1]!;
      }
      return { items };
    });
  }

  private async shownNotification(db: Queryable, userId: string, row: NotificationRow): Promise<Record<string, unknown> | null> {
    let metadata = row.pointer_metadata_json;
    const pointers = metadata?.source_pointers;
    if (row.event_type === "content_egress" && (pointers !== undefined || metadata?.source_pointer_groups !== undefined)) {
      // The receipt a notice names attributes it on the server alone (`bareRoleSources`): never shown.
      const { source_pointer_groups: _groups, receipt_event_id: _receipt, ...rest } = metadata;
      // A notice whose groups cannot be read is shown as nothing, never as its flat pointers.
      const shown = await visibleNoticePointers(db, row.space_id, userId, metadata, this.catalogs, row.cursor_at);
      if (!shown.length) return null;
      metadata = { ...rest, source_pointers: shown };
    }
    return {
      id: row.id,
      space_id: row.space_id,
      event_type: row.event_type,
      pointer_metadata: metadata,
      created_at: new Date(row.created_at).toISOString(),
      read_at: row.read_at ? new Date(row.read_at).toISOString() : null,
    };
  }

  private async resolveAll(userId: string, pointerIds: string[], db: Queryable = this.pool): Promise<CrossSpaceResolvedItem[]> {
    const rows = await this.loadPointerRows(userId, pointerIds, db);
    const byId = new Map(rows.map((row) => [row.pointer_id, row]));
    const resolved: CrossSpaceResolvedItem[] = [];
    for (const pointerId of pointerIds) {
      const row = byId.get(pointerId);
      const item = row ? await this.revalidatePointer(userId, row, db) : null;
      if (!item) throw new HttpError(404, "one or more retrieval pointers are no longer resolvable");
      resolved.push(item);
    }
    await this.recordPointerReads(userId, refsForAccessAudit(resolved), db);
    return resolved;
  }

  /** An explicit user summary may be based on a legitimate summary-only read.
   * Persist its required access separately from the strict pointer wire DTO. */
  private async readLevels(userId:string,items:readonly CrossSpaceResolvedItem[],db:Queryable){
    const levels=[];
    for(const item of items){
      const root=releaseRootResource(item.pointer.resource_type);
      const level=root?await contentDecisionFromDb(db,{spaceId:item.pointer.space_id,userId},root,item.pointer.id):'full';
      if(level!=='full'&&level!=='summary')throw new HttpError(404,'Retrieval pointer not found');
      levels.push({pointer_id:item.pointer.pointer_id,access_level:level});
    }
    return levels;
  }

}

function refsForAccessAudit(items: CrossSpaceResolvedItem[]): Array<{
  spaceId: string;
  resourceType: RetrievalObjectType;
  resourceId: string;
}> {
  return items.map((item) => ({
    spaceId: item.pointer.space_id,
    resourceType: item.pointer.resource_type,
    resourceId: item.pointer.id,
  }));
}

function assertExceptionTypes(types: readonly RetrievalObjectType[]): void {
  if (types.some((type) => !PERSONAL_AGGREGATED_RESOURCE_TYPES.includes(type as never))) {
    throw new HttpError(422, "resource type is not allowed for personal aggregated retrieval");
  }
}

function requirePersonalSpace(spaces: SpaceRow[], userId: string): SpaceRow {
  const personal = spaces.filter((space) =>
    space.type === "personal"
    && space.created_by_user_id === userId
    && space.role === "owner");
  if (personal.length !== 1) throw new HttpError(409, "user must have exactly one active Personal Space");
  return personal[0]!;
}

function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return [];
  return [...new Set(value)].sort();
}

function sameIds(stored: unknown, supplied: string[]): boolean {
  return JSON.stringify(normalizeIds(stored)) === JSON.stringify(normalizeIds(supplied));
}

/** How many notices `/me/notifications` returns. */
const NOTIFICATION_PAGE = 100;
/** How many stored notices one listing reads at most to fill its page past ones the person may no longer see. */
const NOTIFICATION_SCAN_LIMIT = 2_000;

interface NotificationRow {
  id: string;
  space_id: string;
  event_type: string;
  pointer_metadata_json: Record<string, unknown>;
  created_at: Date | string;
  read_at: Date | string | null;
  /** `created_at` as stored, to the microsecond: the listing's paging key only. */
  cursor_at: string;
}

export async function recordContentEgress(db: Queryable, input: {
  sourceSpaceId: string;
  actorUserId: string;
  personalSpaceId: string;
  target: { artifactId: string; disclosureId: string } | { wechatReceiptId: string };
  sourcePointers: readonly { resource_type: string; id: string }[];
  notify: boolean;
}): Promise<string> {
  const id = randomUUID();
  const target = input.target;
  const wechatReceiptId = "wechatReceiptId" in target ? target.wechatReceiptId : null;
  await db.query(
    `INSERT INTO content_egress_records
       (id,source_space_id,actor_user_id,target_personal_space_id,target_artifact_id,
        disclosure_id,target_wechat_receipt_id,source_pointers_json,notification_enabled,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,now())`,
    [id, input.sourceSpaceId, input.actorUserId, input.personalSpaceId,
      "artifactId" in target ? target.artifactId : null, "disclosureId" in target ? target.disclosureId : null,
      wechatReceiptId, JSON.stringify(input.sourcePointers), input.notify],
  );
  // Each object was released on its own (a retrieval result, a WeChat preview): each is its own group.
  if (input.notify) await notifyContentEgress(db, input.sourceSpaceId, {
    actor_user_id: input.actorUserId,
    egress_record_id: id,
    ...(wechatReceiptId ? { destination: "wechat" } : {}),
    created_at: new Date().toISOString(),
  }, singletonGroups(input.sourcePointers));
  return id;
}

/**
 * One ledger record per Web personal Assistant Run and source Space whose rows
 * reached that Run's model. Later releases in the same Run add their pointers
 * to it, so the record holds every pointer that left, and each appends its own
 * delivery (`deliveries_json`): its receipt, the notification setting it was
 * released under (`notify`, read live for each release) and its pointers, so a
 * setting changed between two releases of one Run is recorded for each, while
 * `notification_enabled` keeps the first's. Each release announces its rows
 * (`groups`, one per released row) to the Space's members when its setting is
 * on: each member is told of the rows they may read whole, less those already
 * told to them for this record.
 */
export async function recordRunContentEgress(db: Queryable, input: {
  sourceSpaceId: string;
  actorUserId: string;
  personalSpaceId: string;
  runId: string;
  sourcePointers: readonly { resource_type: string; id: string }[];
  /** The released rows, each with its root and named pointers (`egressGroup`). */
  groups: readonly EgressGroup[];
  notify: boolean;
  /** The running server's catalogs the rows were read from (`config.catalogRoot`): its notice is judged against them. */
  catalogRoot: string;
  /** The running server's configuration: a plugin's Agent role is judged by the Project offer it names (`NoticeCatalogs`). */
  config?: ServerConfig;
  /** The account read receipt (`run_events.id`) whose release this is: its notice names it (`bareRoleSources`). */
  receiptEventId?: string;
}): Promise<string> {
  // One record per Run and source Space, its row locked so two releases of the Run announce in turn.
  await db.query(
    `SELECT id FROM content_egress_records WHERE target_run_id=$1 AND source_space_id=$2 FOR UPDATE`,
    [input.runId, input.sourceSpaceId],
  );
  const delivery = {
    ...(input.receiptEventId && { receipt_event_id: input.receiptEventId }),
    notification_enabled: input.notify,
    source_pointers: [...new Map(input.sourcePointers.map(pointer => [`${pointer.resource_type}\u0000${pointer.id}`,
      { resource_type: pointer.resource_type, id: pointer.id }])).values()],
    recorded_at: new Date().toISOString(),
  };
  const { rows: [row] } = await db.query<{ id: string }>(
    `INSERT INTO content_egress_records
       (id,source_space_id,actor_user_id,target_personal_space_id,target_run_id,source_pointers_json,notification_enabled,deliveries_json,created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,jsonb_build_array($8::jsonb),now())
     ON CONFLICT (target_run_id,source_space_id) DO UPDATE SET source_pointers_json=(
       SELECT jsonb_agg(DISTINCT pointer ORDER BY pointer) FROM (
         SELECT jsonb_array_elements(content_egress_records.source_pointers_json) AS pointer
         UNION SELECT jsonb_array_elements(EXCLUDED.source_pointers_json)) merged),
       deliveries_json=content_egress_records.deliveries_json || EXCLUDED.deliveries_json
     RETURNING id`,
    [randomUUID(), input.sourceSpaceId, input.actorUserId, input.personalSpaceId, input.runId,
      JSON.stringify(input.sourcePointers), input.notify, JSON.stringify(delivery)],
  );
  // The ledger keeps every pointer; each member's notice holds only the rows
  // they may read whole, and a member who may read none is told nothing.
  if (input.notify) await notifyContentEgress(db, input.sourceSpaceId, {
    actor_user_id: input.actorUserId,
    egress_record_id: row!.id,
    destination: "assistant_model",
    ...(input.receiptEventId && { receipt_event_id: input.receiptEventId }),
    // Its groups name every link they tell, with its records (`storedNoticeGroups` recovers no other).
    [NOTICE_LINK_GROUPS_KEY]: NOTICE_LINK_GROUPS,
    // Its Reader body groups are marked (`EgressGroup.reader`; `storedNoticeGroups` recovers no other).
    [NOTICE_READER_GROUPS_KEY]: NOTICE_READER_GROUPS,
    created_at: new Date().toISOString(),
  }, input.groups, { dedupeRecordId: row!.id, catalogRoot: input.catalogRoot, config: input.config });
  return row!.id;
}

async function broadcast(
  db: Queryable,
  spaceId: string,
  eventType: "egress_notification_setting_changed",
  pointerMetadata: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `INSERT INTO space_member_notifications
       (id, space_id, recipient_user_id, event_type, pointer_metadata_json, created_at)
     SELECT gen_random_uuid()::text, $1::varchar, m.user_id, $2::varchar, $3::jsonb, now()
       FROM space_memberships m
      WHERE m.space_id = $1::varchar AND m.status = 'active'`,
    [spaceId, eventType, JSON.stringify(pointerMetadata)],
  );
}

/** The canonical setting writer; both REST operations and direct callers use its transaction. */
export async function lockEgressNotificationManager(db: Queryable, userId: string, spaceId: string): Promise<void> {
  const role = await lockSpaceRole(db, spaceId, userId);
  if (role !== 'owner' && role !== 'admin') throw new HttpError(403, 'Requires Space owner or admin role');
}

export async function updateEgressNotificationSetting(db: Queryable, userId: string, spaceId: string, enabled: boolean): Promise<{
  space_id: string; egress_notifications_enabled: boolean; updated_at: string;
}> {
  return withQueryableTransaction(db, async db => {
    await lockEgressNotificationManager(db, userId, spaceId);
    const current = await db.query<{
      egress_notifications_enabled: boolean;
      updated_at: Date | string;
    }>(
      `SELECT egress_notifications_enabled, updated_at
         FROM spaces
        WHERE id = $1
        FOR UPDATE`,
      [spaceId],
    );
    const currentRow = current.rows[0];
    if (!currentRow) throw new HttpError(404, "Space not found");
    if (currentRow.egress_notifications_enabled === enabled) {
      return {
        space_id: spaceId,
        egress_notifications_enabled: enabled,
        updated_at: new Date(currentRow.updated_at).toISOString(),
      };
    }
    const result = await db.query<{ updated_at: Date | string }>(
      `UPDATE spaces
          SET egress_notifications_enabled = $1, updated_at = now()
        WHERE id = $2
        RETURNING updated_at`,
      [enabled, spaceId],
    );
    const updatedAt = new Date(result.rows[0]!.updated_at).toISOString();
    await broadcast(db, spaceId, "egress_notification_setting_changed", {
      changed_by_user_id: userId,
      egress_notifications_enabled: enabled,
      effective_from: updatedAt,
    });
    return { space_id: spaceId, egress_notifications_enabled: enabled, updated_at: updatedAt };
  });
}
