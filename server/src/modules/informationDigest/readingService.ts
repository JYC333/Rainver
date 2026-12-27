import { createHash } from 'node:crypto';
import { lockReadingMutation } from '../sources/readingMutationAccess.js';
import { withQueryableTransaction } from '../routeUtils/common.js';
import {assertReadingChange,changeReadingState} from '../sources/goals/changeDelivery.js';
import type { ReadingPage, ReadingQuery, ReadingStateRequest } from '@rainver/protocol';
import { HttpError, type Queryable, type SpaceUserIdentity } from '../routeUtils/common.js';
import { assertProjectReadable } from '../projects/access.js';
import { SourceReadingStateService } from '../sources/readingState.js';
import { ReadingPreferences } from './readingPreferences.js';
import { ReadingRepository, type ReadingRow } from './readingRepository.js';
import { coverSnapshots } from '../sources/pdfOriginals.js';
import { deletableItems } from '../sources/itemManagement.js';
import { ReaderPositionStore } from '../reader/positions.js';
import { liveProjectSupplyGrantIds } from '../informationCenter/repository.js';

interface Cursor { fingerprint: string; space: string; user: string; view: string; q: string; project: string; topic: string; selection: string; sort: string; favorite?: string; origin?: string; asOf: string; at: string; key: string }
export class ReadingService {
  constructor(private readonly db: Queryable) {}
  /** `privateLinks`: include the reader's own private Project links — only for a page shown to that person alone. */
  async list(identity: SpaceUserIdentity, input: ReadingQuery, projectId?: string, options: { privateLinks?: boolean } = {}): Promise<ReadingPage> {
    const scope = { space: identity.spaceId, user: identity.userId, view: input.view ?? 'pending', q: input.q ?? '', project: projectId ?? '', topic: input.topic ?? '', selection: input.topic_selection ?? 'all', sort: input.sort ?? 'newest', favorite: input.favorite ?? '', origin: projectId ? input.origin ?? '' : '' };
    const cursor = input.cursor ? decodeCursor(input.cursor) : null;
    if (cursor && Object.entries(scope).some(([key, value]) => cursor[key as keyof Cursor] !== value)) {
      throw new HttpError(422, 'Cursor belongs to another reading query');
    }
    const asOf = cursor?.asOf ?? new Date().toISOString();
    const { items, total, more, fingerprint } = await this.page(identity, input, projectId, options, asOf, cursor ?? undefined, value => value === cursor?.fingerprint);
    const last = items.at(-1);
    return { items, total, next_cursor: more && last ? encodeCursor({ ...scope, fingerprint, asOf, at: last.opened_at ?? last.available_at, key: last.key }) : null };
  }
  /**
   * The same page, continued from a place its caller keeps, in the list as of one
   * time. `after` may be any point of the list's order, not only one of its rows:
   * a page merged from several Spaces ends at one place for all of them. `check`
   * is the page's fingerprint in short; given back as `after.check`, a changed
   * one is 409 as for a cursor. As rows may lie between the last one shown and
   * `after`, it also covers what could bring a row in there (`bindEntries`).
   */
  async listFrom(identity: SpaceUserIdentity, input: Omit<ReadingQuery, 'cursor'>, from: { asOf: string; after?: { at: string; key: string; check: string } }, options: { privateLinks?: boolean } = {}): Promise<Pick<ReadingPage, 'items' | 'total'> & { more: boolean; check: string }> {
    const { items, total, more, fingerprint } = await this.page(identity, input, undefined, { ...options, bindEntries: true }, from.asOf, from.after, value => shortCheck(value) === from.after?.check);
    return { items, total, more, check: shortCheck(fingerprint) };
  }
  private async page(identity: SpaceUserIdentity, input: Omit<ReadingQuery, 'cursor'>, projectId: string | undefined, options: { privateLinks?: boolean; bindEntries?: boolean },
    asOf: string, after: { at: string; key: string } | undefined, unchanged: (fingerprint: string) => boolean) {
    if (projectId) await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const enabled = await new ReadingPreferences(this.db).enabled(identity);
    if (input.topic) await assertReadingTopicVisible(this.db, identity, input.topic, projectId, enabled);
    const result = await new ReadingRepository(this.db).rows(identity, enabled, {
      view: input.view ?? 'pending', q: input.q, projectId, asOf, before: after && { at: after.at, key: after.key }, limit: (input.limit ?? 30) + 1,
      favorite: input.favorite, topic: input.topic, topicSelection: input.topic_selection ?? 'all', sort: input.sort ?? 'newest',
      privateLinks: options.privateLinks, bindEntries: options.bindEntries,
      supplyGrantIds: projectId ? await liveProjectSupplyGrantIds(this.db, identity.spaceId, projectId) : undefined,
      origin: projectId ? input.origin : undefined,
    });
    if (after && !unchanged(result.fingerprint)) throw new HttpError(409, 'Reading access or membership changed; reload from the first page');
    const limit = input.limit ?? 30;
    const page = result.rows.slice(0, limit);
    // The viewer's own Reader progress; private, read-only here.
    const progress = await new ReaderPositionStore(this.db).progressForSourceItems(identity, page.map(row => row.source_item_id));
    const covers = await coverSnapshots(this.db, identity, page.filter(row => row.access_level === 'full').map(row => row.source_item_id));
    // Only what belongs to the list: a personal item in the person's own reading, the Project's in a Project's. A row
    // merged from several copies would still be there without one of them, and a topic change is not the item.
    const own = (row: ReadingRow) => row.source_item_ids.length === 1 && !row.topic_change && (row.material_project_id ?? null) === (projectId ?? null);
    const deletions = await deletableItems(this.db, identity, page.filter(own).map(row => row.source_item_id));
    const items = page.map(row => ({
      ...row,
      cover_snapshot_id: covers.get(row.source_item_id) ?? null,
      deletion: (own(row) && deletions.get(row.source_item_id)) || null,
      reading_progress: progress.get(row.source_item_id) ?? null,
      reader_origin: projectId ? 'project' as const : readingOrigin(row),
    }));
    return { items, total: result.total, more: result.rows.length > limit && items.length > 0, fingerprint: result.fingerprint };
  }
  async requireState(identity: SpaceUserIdentity, itemId: string, change: ReadingStateRequest, projectId?: string, options: { privateLinks?: boolean } = {}) {
    if (projectId) await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    if(change.topic_change_id){ await assertReadingChange(this.db,identity,itemId,change.topic_change_id,projectId); return null; }
    const context = await new ReadingRepository(this.db).rows(identity, await new ReadingPreferences(this.db).enabled(identity), {
      view:'all',limit:1,asOf:new Date().toISOString(),anchorId:itemId,projectId,privateLinks:options.privateLinks,
      supplyGrantIds: projectId ? await liveProjectSupplyGrantIds(this.db, identity.spaceId, projectId) : undefined,
    });
    const row=context.rows.find(item => item.source_item_ids.includes(itemId));
    if (!row) throw new HttpError(404,'Source item not found in this reading context');
    const origin=projectId ? 'project' : readingOrigin(row);
    // The Sources service owns identity membership, current reauthorization and
    // the only state writer. This adapter cannot pass arbitrary member IDs.
    return origin;
  }
  async state(identity: SpaceUserIdentity, itemId: string, change: ReadingStateRequest, projectId?: string, options: { privateLinks?: boolean } = {}) {
    return withQueryableTransaction(this.db,async tx=>{
      await new ReadingService(tx).requireState(identity,itemId,change,projectId,options);
      const pinnedItems=await lockReadingMutation(tx,identity,itemId,projectId);
      const origin=await new ReadingService(tx).requireState(identity,itemId,change,projectId,options);
      if(change.topic_change_id)return changeReadingState(tx,identity,itemId,change,projectId);
      return new SourceReadingStateService(tx).update(identity,itemId,change,origin ?? "project",pinnedItems);
    });
  }
}
/** 128 bits, as each of the three digests a fingerprint is made of. */
const shortCheck = (fingerprint: string) => createHash('sha256').update(fingerprint).digest().subarray(0, 16).toString('base64url');
const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');
function decodeCursor(value: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Cursor;
    if(c&&c.favorite===undefined)c.favorite='';
    if(c&&c.origin===undefined)c.origin='';
    if (c && c.sort === undefined) c.sort = 'newest'; // cursors issued before sorting existed
    if (!c || ['fingerprint','space','user','view','q','project','topic','selection','sort','asOf','at','key'].some(k => typeof c[k as keyof Cursor] !== 'string')
      || !Number.isFinite(Date.parse(c.asOf)) || !Number.isFinite(Date.parse(c.at)) || Date.parse(c.asOf) > Date.now()) throw new Error();
    return c;
  } catch { throw new HttpError(422, 'Invalid reading cursor'); }
}

function readingOrigin(row: {contributions: Array<{kind:string;section:string|null}>}): 'library'|'serendipity'|'project' {
  return row.contributions.some(c=>c.kind==='personal_digest' && c.section!=='serendipity') ? 'library'
    : row.contributions.some(c=>c.kind==='personal_digest') ? 'serendipity' : row.contributions.length ? 'project' : 'library';
}

/** A topic filter names a followed goal the viewer may read in this Reading
 * scope; an unknown or foreign goal is indistinguishable from a missing one. */
async function assertReadingTopicVisible(db: Queryable, identity: SpaceUserIdentity, goalId: string, projectId: string | undefined, enabled: string[]) {
  const visible = await db.query<{ project_id: string | null }>(`SELECT g.project_id FROM source_goals g WHERE g.id=$1 AND g.space_id=$2 AND g.status<>'deleted'
    AND (($3::varchar IS NOT NULL AND g.project_id=$3) OR ($3::varchar IS NULL AND ((g.project_id IS NULL AND g.owner_user_id=$4) OR g.project_id=ANY($5::varchar[]))))`,
  [goalId, identity.spaceId, projectId ?? null, identity.userId, enabled]);
  if (!visible.rows[0]) throw new HttpError(404, 'Reading topic not found');
  // The enabled list is a stored preference; Project read access is live.
  if (visible.rows[0].project_id) await assertProjectReadable(db, identity.spaceId, visible.rows[0].project_id, identity.userId).catch(() => { throw new HttpError(404, 'Reading topic not found'); });
}
