import type { FileStorageUsage, StorageAccount, StoredFile } from "@rainver/protocol";
import { FILE_LIST_PAGE } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { readInstanceOperationsPolicyIn } from "../settings/instanceOperations.js";
import { lockStorageAccount, storageUsage } from "./admission.js";
import { enterLockRank, findFiles } from "./locks.js";
import { mayManage, mayManageTrashed } from "./placement.js";
import { describeUses } from "./reads.js";

/*
 * What a person's files take, across Spaces: their own storage page, and the
 * sums the instance admin sees. Which files there are is decided by who pays;
 * a title or a place is told only through the gate of the file's own Space.
 */

/** Both lists are ordered by size and then id, so a position in them is that pair. */
const CURSOR = /^(\d{1,16})\|([0-9a-zA-Z-]{1,36})$/;
const cursorAfter = (bytes: string | number, id: string) => Buffer.from(`${bytes}|${id}`).toString("base64url");
function cursorAt(cursor: string | undefined): [string | null, string | null] {
  if (cursor === undefined) return [null, null];
  const at = CURSOR.exec(Buffer.from(cursor, "base64url").toString("latin1"));
  if (!at) throw new HttpError(422, "The list position is not valid", { code: "file_list_cursor" });
  return [at[1]!, at[2]!];
}
const iso = (value: string | Date | null) => value === null ? null : new Date(value).toISOString();

interface StoredRow {
  id: string;
  space_id: string;
  /** Null when the person is not a member there now. */
  space_name: string | null;
  bytes: string;
  versions: number;
  media_type: string | null;
  newest_id: string;
  trashed_at: string | Date | null;
  purge_after: string | Date | null;
}

/** The files this person pays for, largest first, or those of them in the recycle bin. */
export async function personStorage(
  db: Queryable, config: ServerConfig, userId: string, input: { view: "files" | "recycle_bin"; cursor?: string },
): Promise<FileStorageUsage> {
  const usage = await storageUsage(db, config, userId);
  const { rows } = await db.query<StoredRow>(
    `WITH charged AS (
       SELECT v.file_id, count(*)::int AS versions, (array_agg(b.media_type ORDER BY v.ordinal DESC))[1] AS media_type
         FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
        WHERE v.charged_user_id = $1 AND v.purged_at IS NULL GROUP BY v.file_id
     ), content AS (
       SELECT file_id, sum(byte_size)::bigint AS bytes FROM (
         SELECT DISTINCT v.file_id, b.sha256, b.byte_size FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
          WHERE v.charged_user_id = $1 AND v.purged_at IS NULL AND b.verified_at IS NOT NULL) known GROUP BY file_id
     ), sized AS (
       SELECT charged.*, COALESCE(content.bytes, 0) AS bytes FROM charged LEFT JOIN content USING (file_id)
     )
     SELECT f.id, f.space_id, s.name AS space_name, sized.bytes, sized.versions, sized.media_type, newest.id AS newest_id, f.trashed_at, f.purge_after
       FROM sized JOIN files f ON f.id = sized.file_id
       JOIN LATERAL (SELECT id FROM file_versions WHERE file_id = f.id AND purged_at IS NULL ORDER BY ordinal DESC LIMIT 1) newest ON true
       LEFT JOIN space_memberships m ON m.space_id = f.space_id AND m.user_id = $1 AND m.status = 'active'
       LEFT JOIN spaces s ON s.id = m.space_id
      WHERE (f.trashed_at IS NOT NULL) = $2
        AND ($3::bigint IS NULL OR sized.bytes < $3 OR (sized.bytes = $3 AND f.id > $4))
      ORDER BY sized.bytes DESC, f.id LIMIT ${FILE_LIST_PAGE + 1}`,
    [userId, input.view === "recycle_bin", ...cursorAt(input.cursor)]);
  const page = rows.slice(0, FILE_LIST_PAGE), last = page.at(-1);
  const described = await describeStored(db, userId, page.filter((row) => row.space_name !== null));
  const bins = await db.query<{ space_id: string }>(
    `SELECT DISTINCT f.space_id FROM files f JOIN file_versions v ON v.file_id = f.id AND v.charged_user_id = $1 AND v.purged_at IS NULL
       JOIN space_memberships m ON m.space_id = f.space_id AND m.user_id = $1 AND m.status = 'active'
      WHERE f.trashed_at IS NOT NULL ORDER BY f.space_id`, [userId]);
  return {
    quota_bytes: usage.quotaBytes, used_bytes: usage.usedBytes, older_versions_bytes: usage.olderVersionsBytes,
    recycle_bin_bytes: usage.recycleBinBytes, reserved_bytes: usage.reservedBytes, unfinished_uploads: usage.openIngests,
    recycle_bin_space_ids: bins.rows.map((row) => row.space_id),
    files: page.map((row) => ({
      file_id: row.id, space_id: row.space_id, space_name: row.space_name, charged_bytes: Number(row.bytes), version_count: row.versions,
      media_type: row.media_type, trashed_at: iso(row.trashed_at), purge_after: iso(row.purge_after),
      ...(described.get(row.id) ?? { title: null, uses: [], can_restore: false, can_purge: false }),
    })),
    next_cursor: rows.length > FILE_LIST_PAGE && last ? cursorAfter(last.bytes, last.id) : null,
  };
}

type Described = Pick<StoredFile, "title" | "uses" | "can_restore" | "can_purge">;

/** What this person, alone, finds of files in Spaces they are a member of. */
async function describeStored(db: Queryable, userId: string, rows: readonly StoredRow[]): Promise<Map<string, Described>> {
  const described = new Map<string, Described>();
  for (const spaceId of new Set(rows.map((row) => row.space_id))) {
    const actor = { spaceId, userId }, here = rows.filter((row) => row.space_id === spaceId);
    const active = await findFiles(db, spaceId, { versions: here.filter((row) => !row.trashed_at).map((row) => row.newest_id) });
    const labels = await describeUses(db, { ...actor, includeOversight: false }, active);
    for (const file of active) {
      const readable = labels.get(file.id)!, uses: StoredFile["uses"] = [];
      for (const { ref } of file.uses) {
        const label = readable.find((each) => each.use.kind === ref.kind && each.use.id === ref.id);
        uses.push({
          kind: ref.kind, label: label?.title ?? null, open_path: label?.open_path ?? null,
          can_remove: label ? label.can_manage : await mayManage(db, actor, ref),
        });
      }
      described.set(file.id, { title: readable[0]?.title ?? null, uses, can_restore: false, can_purge: false });
    }
    const trashed = await findFiles(db, spaceId, { trashed: here.filter((row) => row.trashed_at).map((row) => row.id) });
    const names = new Map((await db.query<{ id: string; file_name: string }>(
      "SELECT id, file_name FROM file_versions WHERE id = ANY($1::varchar[])", [trashed.map((file) => file.newest.id)])).rows.map((row) => [row.id, row.file_name]));
    for (const file of trashed) {
      const manages = await mayManageTrashed(db, actor, file.uses.map((use) => use.ref));
      described.set(file.id, { title: manages ? names.get(file.newest.id)! : null, uses: [], can_restore: manages, can_purge: manages });
    }
  }
  return described;
}

interface AccountRow {
  id: string;
  display_name: string;
  email: string;
  quota: string | null;
  used: string;
  bin: string;
  files: number;
}

/** People and the sums of what they are charged for: those who can sign in, and anybody whose files still take space. */
async function accountRows(db: Queryable, where: { userId?: string; q?: string; after?: [string | null, string | null] }): Promise<AccountRow[]> {
  return (await db.query<AccountRow>(
    `WITH content AS (
       SELECT v.charged_user_id AS user_id, min(b.byte_size) AS byte_size, bool_and(f.trashed_at IS NOT NULL) AS in_bin
         FROM file_versions v JOIN files f ON f.id = v.file_id JOIN file_blobs b ON b.id = v.blob_id
        WHERE v.charged_user_id IS NOT NULL AND v.purged_at IS NULL AND b.verified_at IS NOT NULL
          AND ($1::varchar IS NULL OR v.charged_user_id = $1)
        GROUP BY v.charged_user_id, b.sha256
     ), used AS (
       SELECT user_id, sum(byte_size)::bigint AS used, COALESCE(sum(byte_size) FILTER (WHERE in_bin), 0)::bigint AS bin FROM content GROUP BY user_id
     ), counted AS (
       SELECT charged_user_id AS user_id, count(DISTINCT file_id)::int AS files FROM file_versions
        WHERE charged_user_id IS NOT NULL AND purged_at IS NULL GROUP BY charged_user_id
     )
     SELECT u.id, u.display_name, u.email, a.quota_bytes AS quota, COALESCE(used.used, 0) AS used, COALESCE(used.bin, 0) AS bin, COALESCE(counted.files, 0) AS files
       FROM users u LEFT JOIN file_storage_accounts a ON a.user_id = u.id LEFT JOIN used ON used.user_id = u.id LEFT JOIN counted ON counted.user_id = u.id
      WHERE ($1::varchar IS NULL OR u.id = $1) AND (u.status = 'active' OR counted.files > 0)
        AND ($2::text IS NULL OR strpos(lower(u.display_name), lower($2)) > 0 OR strpos(lower(u.email), lower($2)) > 0)
        AND ($3::bigint IS NULL OR COALESCE(used.used, 0) < $3 OR (COALESCE(used.used, 0) = $3 AND u.id > $4))
      ORDER BY COALESCE(used.used, 0) DESC, u.id LIMIT ${FILE_LIST_PAGE + 1}`,
    [where.userId ?? null, where.q ?? null, ...(where.after ?? [null, null])])).rows;
}

const accountOf = (row: AccountRow, defaultQuota: number): StorageAccount => ({
  user_id: row.id, display_name: row.display_name, email: row.email,
  quota_bytes: row.quota === null ? defaultQuota : Number(row.quota), is_default_quota: row.quota === null,
  used_bytes: Number(row.used), recycle_bin_bytes: Number(row.bin), file_count: row.files,
});

const defaultQuotaOf = async (db: Queryable, config: ServerConfig) => (await readInstanceOperationsPolicyIn(db, config)).file_storage_default_quota_bytes;

/** What each person's files take, most first. The caller has made sure that the instance admin asks. */
export async function storageAccounts(
  db: Queryable, config: ServerConfig, input: { q?: string; cursor?: string },
): Promise<{ default_quota_bytes: number; accounts: StorageAccount[]; next_cursor: string | null }> {
  const defaultQuota = await defaultQuotaOf(db, config);
  const rows = await accountRows(db, { q: input.q, after: cursorAt(input.cursor) }), page = rows.slice(0, FILE_LIST_PAGE), last = page.at(-1);
  return {
    default_quota_bytes: defaultQuota, accounts: page.map((row) => accountOf(row, defaultQuota)),
    next_cursor: rows.length > FILE_LIST_PAGE && last ? cursorAfter(last.used, last.id) : null,
  };
}

/** Sets a person's quota, or with null returns them to the default. It holds for their next upload; what they have stays. */
export async function setStorageQuota(
  tx: Queryable, config: ServerConfig, adminUserId: string, input: { user_id: string; quota_bytes: number | null },
): Promise<StorageAccount> {
  if (!(await accountRows(tx, { userId: input.user_id })).length) throw new HttpError(404, "Person not found");
  enterLockRank(tx, "account");
  await lockStorageAccount(tx, input.user_id);
  await tx.query("UPDATE file_storage_accounts SET quota_bytes = $2, updated_by_user_id = $3, updated_at = now() WHERE user_id = $1",
    [input.user_id, input.quota_bytes, adminUserId]);
  return accountOf((await accountRows(tx, { userId: input.user_id }))[0]!, await defaultQuotaOf(tx, config));
}
