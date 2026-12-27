import type { SystemActionId } from '@rainver/protocol';
import type { ServerConfig } from '../../config.js';
import { getDbPool } from '../../db/pool.js';
import { HttpError, type Queryable } from '../routeUtils/common.js';
import type { RunRecord } from '../runs/repository.js';
import type { SystemActionExecutor } from '../systemActions/gateway.js';
import { assertProjectReadable } from '../projects/access.js';
import { runReadSql } from '../access/contentAccessSql.js';
import { contentDecisionFromDb } from '../access/contentAccessQuery.js';
import { sourceItemContentReadableInFull } from "../access/contentRowAccess.js";
import { ReadingService } from '../informationDigest/readingService.js';
import { ReadingRepository } from '../informationDigest/readingRepository.js';
import { ReadingPreferences } from '../informationDigest/readingPreferences.js';
import { PgReaderRepository } from '../reader/repository.js';
import { projectReadingRecords } from '../reader/readingRecords.js';
import { normalizeSourceConnectionReadGovernance } from './sourceConsent.js';
import type { SourceConnectionRow } from './sourceRepositoryRows.js';
import { assertReadingRunEgress } from './readingMethods/context.js';
import { readPublicOriginal } from './publicOriginalRead.js';
import { currentWebOriginal, evidenceAttempt, originalReadReceipt } from './webOriginal.js';
import { sourceConnectionIdsFromMetadata } from '../retrieval/sourcePolicy.js';
import { lineageConnectionIds } from "../retrieval/objectLineageRead.js";
import { liveProjectSupplyGrantIds } from '../informationCenter/repository.js';
import type { ReadingItem } from '@rainver/protocol';
import { projectCopyReasons, type ProjectNoteReason } from './projectNoteMaterials.js';

/** Pages a list may skip when every row on them is refused for this conversation; bounded, then the cursor is returned. */
const LIST_SCAN_PAGES = 5;
const ORIGIN_REASON: Record<'following' | 'material' | 'supply', ProjectNoteReason> = { following: 'project_topic', material: 'project_material', supply: 'supplied' };
const released = (error: unknown) => error instanceof HttpError && [403, 404].includes(error.statusCode);

/** Project conversations read the same retained materials as Reading, without
 * opening documents, changing progress, starting research or asking for a grant. */
export class ProjectReadingTools {
  constructor(private readonly db: Queryable, private readonly config: ServerConfig, private readonly run: RunRecord) {}
  private get identity() { return { spaceId: this.run.space_id, userId: this.run.instructed_by_user_id! }; }

  private async scope(itemId?: string) {
    const { run, db, identity } = this;
    if (!run.project_id || !identity.userId) throw new HttpError(403, 'Project Reading requires a Project conversation');
    await assertProjectReadable(db, identity.spaceId, run.project_id, identity.userId);
    if (itemId) {
      const page = await new ReadingRepository(db).rows(identity, await new ReadingPreferences(db).enabled(identity), {
        view: 'all', limit: 1, asOf: new Date().toISOString(), anchorId: itemId, projectId: run.project_id,
        supplyGrantIds: await liveProjectSupplyGrantIds(db, identity.spaceId, run.project_id),
      });
      if (!page.rows.some(row => row.source_item_ids.includes(itemId))) throw new HttpError(404, 'Material not found in this Project Reading');
    }
    // A private analysis must not become context for a wider Room/Run audience.
    const audience = (await db.query<{ user_id: string }>(
      `SELECT u.id AS user_id FROM users u JOIN space_memberships m ON m.user_id=u.id
       JOIN runs r ON r.space_id=m.space_id AND r.id=$2
       WHERE m.space_id=$1 AND m.status='active' AND u.status='active'
       AND ${runReadSql('u.id', 'r', { includeOversight: false })}`,
      [run.space_id, run.id],
    )).rows;
    if (!audience.some(member => member.user_id === identity.userId)) throw new HttpError(403, 'Reading conversation audience unavailable');
    return audience;
  }

  async document(itemId: string, snapshotId?: string) {
    const audience = await this.scope(itemId);
    const type = snapshotId ? 'source_snapshot' : 'source_item';
    const id = snapshotId ?? itemId;
    if (snapshotId && !(await projectReadingRecords(this.db, this.identity, itemId, 0, this.run.project_id!, snapshotId)).items.length) {
      throw new HttpError(404, 'Reading record not found');
    }
    const reader = new PgReaderRepository(this.db, this.config);
    let result: Awaited<ReturnType<typeof reader.getDocument>> = null;
    for (const member of audience) {
      const identity = { spaceId: this.run.space_id, userId: member.user_id };
      if (!await sourceItemContentReadableInFull(this.db, identity, itemId, false)) throw new HttpError(404, 'Reading material unavailable to this conversation');
      if (await contentDecisionFromDb(this.db, identity, type, id, { includeOversight: false }) !== 'full') throw new HttpError(404, 'Reading content unavailable to this conversation');
      const doc = await reader.getDocument(identity, type, id, { recordOpen: false });
      if (!doc?.artifact_id) throw new HttpError(404, 'Retained Reading body unavailable');
      if (await contentDecisionFromDb(this.db, identity, 'artifact', doc.artifact_id, { includeOversight: false }) !== 'full') throw new HttpError(404, 'Reading body unavailable to this conversation');
      if (member.user_id === this.identity.userId) result = doc;
    }
    if (!result?.artifact_id) throw new HttpError(404, 'Reading body unavailable');
    await this.egress(itemId, result.artifact_id);
    return result;
  }

  private async egress(itemId: string, artifactId: string) {
    const connections = new Set<string>();
    const item = (await this.db.query<{ connection_id: string | null }>('SELECT connection_id FROM source_items WHERE space_id=$1 AND id=$2', [this.run.space_id, itemId])).rows[0];
    if (item?.connection_id) connections.add(item.connection_id);
    const pending = [artifactId], seen = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (seen.size > 128) throw new HttpError(403, 'Reading provenance exceeds bounded inspection');
      const row = (await this.db.query<{ metadata_json: Record<string, unknown> }>('SELECT metadata_json FROM artifacts WHERE space_id=$1 AND id=$2', [this.run.space_id, id])).rows[0];
      if (!row) throw new HttpError(404, 'Reading provenance unavailable');
      for (const connection of sourceConnectionIdsFromMetadata(row.metadata_json)) connections.add(connection);
      const origins = await this.db.query<{ connection_id: string | null; original_artifact_id: string | null }>(
        `SELECT COALESCE(s.connection_id,i.connection_id) AS connection_id,o.artifact_id AS original_artifact_id
         FROM source_snapshots s LEFT JOIN source_items i ON i.space_id=s.space_id AND i.id=s.source_item_id
         LEFT JOIN source_snapshots o ON o.space_id=s.space_id AND o.id=s.original_snapshot_id
         WHERE s.space_id=$1 AND s.artifact_id=$2`, [this.run.space_id, id]);
      for (const origin of origins.rows) { if (origin.connection_id) connections.add(origin.connection_id); if (origin.original_artifact_id) pending.push(origin.original_artifact_id); }
      // The Artifact's whole lineage (provenance, metadata, copied items); an unverifiable one is refused.
      for (const connection of await lineageConnectionIds(this.db, this.run.space_id, [{ resource_type: 'artifact', id }])) connections.add(connection);
      const refs = row.metadata_json?.reading_history_refs;
      if (Array.isArray(refs)) for (const ref of refs) {
        if (!ref || typeof ref.artifact_id !== 'string') throw new HttpError(403, 'Invalid Reading provenance');
        pending.push(ref.artifact_id);
      }
    }
    for (const connection of connections) {
      const source = (await this.db.query<SourceConnectionRow>('SELECT * FROM source_connections WHERE space_id=$1 AND id=$2', [this.run.space_id, connection])).rows[0];
      if (!source) throw new HttpError(403, 'Reading Source unavailable');
      const allowed = normalizeSourceConnectionReadGovernance(source).consent.allowed_agent_ids;
      if (allowed.length && (!this.run.agent_id || !allowed.includes(this.run.agent_id))) throw new HttpError(403, 'Source does not allow this Agent');
      await assertReadingRunEgress(this.db, this.run, connection);
    }
  }

  async list(input: { q?: string; cursor?: string; limit?: number; origin?: 'following' | 'material' | 'supply' }) {
    await this.scope();
    // No private links: this list may reach the conversation's whole audience and the model.
    const service = new ReadingService(this.db), limit = input.limit ?? 10;
    const items: Array<{ item_id: string; title: string | null; source_uri: string | null; visible_because: ProjectNoteReason[] }> = [];
    let cursor = input.cursor, next: string | null = null, pages = 0;
    do {
      const page = await service.list(this.identity, { q: input.q, origin: input.origin, cursor, view: 'all', limit }, this.run.project_id!);
      pages += 1;
      for (const item of page.items) {
        const listed = await this.releasedCopy(item, input);
        if (listed) items.push(listed);
      }
      next = page.next_cursor ?? null;
      cursor = next ?? undefined;
      // A page whose rows are all refused is skipped, a bounded number of times, so refusals never read as "no more".
    } while (!items.length && next && pages < LIST_SCAN_PAGES);
    return { items, next_cursor: next };
  }

  /**
   * One copy of a list row that this conversation may see, with only that copy's fields. Each copy is judged on its
   * own: its own Project reason (never a private link or another copy's topic or supply), every audience member's full
   * read and the Source's model release (`document`), and — with a search — a match on its own released title or
   * address, so a hit from a copy that may not leave never names another. Two members each reading a different copy
   * never add up to one shared release.
   */
  private async releasedCopy(item: ReadingItem, input: { q?: string; origin?: 'following' | 'material' | 'supply' }) {
    const reasons = await projectCopyReasons(this.db, { spaceId: this.run.space_id, projectId: this.run.project_id!, readerId: this.identity.userId, ids: item.source_item_ids });
    const ids = [item.source_item_id, ...item.source_item_ids.filter(id => id !== item.source_item_id).sort()];
    const needle = input.q?.trim().toLocaleLowerCase();
    for (const id of ids) {
      const own = reasons.get(id) ?? [];
      if (!own.length || (input.origin && !own.includes(ORIGIN_REASON[input.origin]))) continue;
      let doc: Awaited<ReturnType<ProjectReadingTools['document']>>;
      try { doc = await this.document(id); } catch (error) { if (released(error)) continue; throw error; }
      if (needle && ![doc.title, doc.source_uri].some(field => field?.toLocaleLowerCase().includes(needle))) continue;
      return { item_id: id, title: doc.title ?? null, source_uri: doc.source_uri ?? null, visible_because: own };
    }
    return null;
  }

  async records(input: { item_id: string; offset?: number }) {
    await this.document(input.item_id);
    const page = await projectReadingRecords(this.db, this.identity, input.item_id, input.offset ?? 0, this.run.project_id!);
    const items = [];
    for (const record of page.items) {
      try { await this.document(input.item_id, record.snapshot_id); items.push(record); }
      catch (error) { if (!released(error)) throw error; }
    }
    return { item_id: input.item_id, items, next_offset: page.next_offset, truncated: page.truncated };
  }

  async read(input: Parameters<ProjectReadingTools['readWithEvidence']>[0]) {
    return (await this.readWithEvidence(input)).result;
  }

  async readWithEvidence(input: { item_id: string; snapshot_id: string; offset?: number; limit?: number }) {
    // Freeze the attempt before reading so a delayed body cannot issue a
    // usable reference after this Run is relaunched.
    const attempt = this.run.status === 'running' && await evidenceAttempt(this.db, this.run.space_id, this.run.id);
    const doc = await this.document(input.item_id, input.snapshot_id);
    const offset = input.offset ?? 0, limit = input.limit ?? 12000, end = offset + limit;
    const text = doc.plain_text.slice(offset, end);
    const origin = attempt && text && await currentWebOriginal(this.db, this.run.space_id, (await this.scope()).map(member => member.user_id),
      input.item_id, input.snapshot_id, doc.artifact_id);
    const receipt = origin && attempt && originalReadReceipt({...attempt, item_id: input.item_id, snapshot_id: input.snapshot_id,
      artifact_id: doc.artifact_id!, content_hash: origin.content_hash}, text, offset, limit);
    return { result: { item_id: input.item_id, snapshot_id: input.snapshot_id, title: doc.title, source_uri: doc.source_uri,
      text, content_hash: doc.content_hash, provenance: doc.reading_info,
      ...(receipt && origin ? {original_evidence: {ref: receipt.id, url: origin.url, captured_at: origin.captured_at}} : {}),
      next_offset: end < doc.plain_text.length ? end : null, truncated: end < doc.plain_text.length }, receipt };
  }
}

export function registerProjectReadingTools(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord) {
  const db = getDbPool(config.databaseUrl!);
  const service = new ProjectReadingTools(db, config, run);
  executors.set('project.reading.read_public', (input, context) => readPublicOriginal(db, config, run, input as never, context));
  executors.set('project.reading.read', async input => {
    const {result, receipt} = await service.readWithEvidence(input as never);
    return {modelResult: {ok: true, tool: 'project.reading.read', ...result},
      summary: {tool_name: 'project.reading.read', ok: true, ...(receipt ? {original_read: receipt} : {})}};
  });
  for (const operation of ['list', 'records'] as const) {
    const action = `project.reading.${operation}` as const;
    executors.set(action, async input => ({ modelResult: { ok: true, tool: action, ...await service[operation](input as never) }, summary: { tool_name: action, ok: true } }));
  }
}
