import type { FileUseRef, RetrievalObjectType } from "@rainver/protocol";
import { isOperationTransaction, operationTransactionHost } from "../../db/operationTransaction.js";
import { transactionBoundaryKey } from "../../db/tx.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { lockStorageAccount } from "./admission.js";
import { endpointLockRef, fileUseSites, type LockRef } from "./useSites.js";

/**
 * The one order in which a writer of files takes its locks, several rows of
 * one kind in id order (DATABASE_AND_TRANSACTIONS.md, "Shared files").
 */
export const LOCK_RANK = {
  job: 1,
  access: 2,
  account: 3,
  gate: 4,
  file: 5,
  extraction: 6,
  ingest: 7,
  blob: 8,
} as const;

const taken = new WeakMap<object, number>();

/** What stands for this transaction, however it is wrapped. */
export function lockingTransaction(tx: Queryable): object {
  const key = transactionBoundaryKey(isOperationTransaction(tx) ? operationTransactionHost(tx) : tx);
  if (!key) throw new Error("File locks need a transaction");
  return key;
}

/** Records that this transaction is about to lock rows of `rank`. Going back up the order is a defect, not a conflict. */
export function enterLockRank(tx: Queryable, rank: keyof typeof LOCK_RANK): void {
  const key = lockingTransaction(tx);
  const held = taken.get(key) ?? 0;
  if (LOCK_RANK[rank] < held) throw new Error(`File lock order: ${rank} after rank ${held}`);
  taken.set(key, LOCK_RANK[rank]);
}

/** A row that decides about access to something outside the files, by its registered content type. */
export interface GateRef {
  object_type: RetrievalObjectType | LockRef["object_type"] | "space_object" | "memory" | "activity" | "proposal" | "run" | "agent" | "task";
  object_id: string;
}

/** Projects of another Space than the one the write is in. Its person is held there too, whether they still belong to it or not. */
export interface ProjectsElsewhere {
  spaceId: string;
  projects: readonly string[];
}

/**
 * What decides who reads a thing outside the files that a write takes content
 * from. Its module finds it without locks; `lockForWrite` locks it at its
 * place in the order.
 */
export interface GateClosure {
  refs: readonly GateRef[];
  projects: readonly string[];
  folders: readonly string[];
  /** Projects of other Spaces that the same write needs. They are locked in the same phase as `projects`, Space by Space. */
  elsewhere?: readonly ProjectsElsewhere[];
  /** Locks what comes after the Folders and before the first content row. */
  beforeContent(): Promise<void>;
  /** Locks what comes after the content rows, and refuses when something changed meanwhile. */
  afterContent(): Promise<void>;
}

/**
 * Pins the Projects, the person and every row the gates of `refs` consult
 * (`lockSourceRetrievalRelease`). `sources` owns it and uses files, so the
 * composition root hands it in.
 */
export type AccessLock = (
  tx: Queryable,
  spaceId: string,
  userId: string,
  refs: readonly GateRef[],
  additionalProjects: readonly string[],
  beforeContent: () => Promise<void>,
  additionalFolders: readonly string[],
  additionalPeople: readonly string[],
  exclusiveRefs: readonly LockRef[],
  writtenProjects: readonly string[],
  elsewhere: readonly ProjectsElsewhere[],
) => Promise<void>;

export interface FileWritePlan {
  spaceId: string;
  /** The person who acts and whom the gates are asked about. Null for a job: it locks only what it changes. */
  userId: string | null;
  /** Projects written besides those that hold the files of `uses`. */
  projects: readonly string[];
  /** The person whose storage account the write charges. */
  chargedUserId: string | null;
  /** Uses whose file is written: a new version of it or another use. */
  uses: readonly FileUseRef[];
  /** Versions only read. Their files, uses and content stay as they are until the write ends. */
  reads?: readonly string[];
  /** A version whose Project origins (`projectOrigins`) the write asks about too: what their gates consult is locked as well. */
  originsOf?: string;
  /** Where the content comes from, when that is something outside the files whose access the write asks about. */
  source?: GateClosure;
  /** Files in the recycle bin that are written: they come back or are purged. */
  trashed?: readonly string[];
  /** The write also changes the objects that show the written files. */
  changesEndpoints: boolean;
}

export interface ActiveUse {
  ref: FileUseRef;
  fileId: string;
  firstOrdinal: number;
}

/** A file with its newest version and every use that shows it; for one in the recycle bin, those that ended with it. */
export interface FileInUse {
  id: string;
  holderUserId: string | null;
  projectId: string | null;
  newest: { id: string; ordinal: number; blobId: string };
  uses: ActiveUse[];
}

interface FileInUseRow {
  id: string;
  holder_user_id: string | null;
  project_id: string | null;
  version_id: string;
  ordinal: number;
  blob_id: string;
  use_kind: FileUseRef["kind"];
  endpoint_id: string;
  first_ordinal: number;
}

export interface NamedFiles {
  uses?: readonly FileUseRef[];
  versions?: readonly string[];
  /** Only these are looked for in the recycle bin. */
  trashed?: readonly string[];
}

/** The named files, by id. A use that ended, a purged version and a file that is not where it was looked for are left out. */
export async function findFiles(db: Queryable, spaceId: string, { uses = [], versions = [], trashed = [] }: NamedFiles): Promise<FileInUse[]> {
  if (!uses.length && !versions.length && !trashed.length) return [];
  const { rows } = await db.query<FileInUseRow>(
    `WITH named AS (
       SELECT shown.file_id FROM file_uses shown
         JOIN unnest($2::text[], $3::text[]) AS ref(kind, id)
           ON ref.kind = shown.use_kind AND ref.id = COALESCE(shown.source_item_id, shown.artifact_id, CASE WHEN shown.use_kind = 'note_attachment' THEN shown.id END)
        WHERE shown.space_id = $1 AND shown.removed_at IS NULL
       UNION SELECT file_id FROM file_versions WHERE id = ANY($4::varchar[]) AND purged_at IS NULL
       UNION SELECT id FROM files WHERE id = ANY($5::varchar[]))
     SELECT f.id, f.holder_user_id, f.project_id, v.id AS version_id, v.ordinal, v.blob_id,
            u.use_kind, COALESCE(u.source_item_id, u.artifact_id, CASE WHEN u.use_kind = 'note_attachment' THEN u.id END) AS endpoint_id, u.first_ordinal
       FROM named JOIN files f ON f.id = named.file_id
       JOIN LATERAL (SELECT id, ordinal, blob_id FROM file_versions
                      WHERE file_id = f.id AND purged_at IS NULL ORDER BY ordinal DESC LIMIT 1) v ON true
       JOIN file_uses u ON u.file_id = f.id AND u.removed_at IS NOT DISTINCT FROM f.trashed_at
      WHERE f.space_id = $1 AND (f.trashed_at IS NOT NULL) = (f.id = ANY($5::varchar[]))
      ORDER BY f.id, u.use_kind, endpoint_id`,
    [spaceId, uses.map((ref) => ref.kind), uses.map((ref) => ref.id), versions, trashed],
  );
  const files = new Map<string, FileInUse>();
  for (const row of rows) {
    const file = files.get(row.id) ?? {
      id: row.id, holderUserId: row.holder_user_id, projectId: row.project_id,
      newest: { id: row.version_id, ordinal: row.ordinal, blobId: row.blob_id }, uses: [],
    };
    file.uses.push({ ref: { kind: row.use_kind, id: row.endpoint_id }, fileId: row.id, firstOrdinal: row.first_ordinal });
    files.set(row.id, file);
  }
  return [...files.values()];
}

/** The files that `refs` show now, by id. A ref without an active use is left out. */
export const findFilesInUse = (db: Queryable, spaceId: string, refs: readonly FileUseRef[]) => findFiles(db, spaceId, { uses: refs });

/**
 * The Project files a version was copied from, the nearest first, each with
 * every place that shows it or did. A file without any place is one nobody can
 * manage, not one that is missing here.
 */
export async function projectOrigins(db: Queryable, versionId: string): Promise<{ versionId: string; uses: FileUseRef[] }[]> {
  const origins: { versionId: string; uses: FileUseRef[] }[] = [];
  for (let from = versionId; ;) {
    const { rows }: { rows: { id: string; kind: FileUseRef["kind"] | null; endpoint_id: string | null }[] } = await db.query(
      `SELECT origin.id, u.use_kind AS kind, COALESCE(u.source_item_id, u.artifact_id, CASE WHEN u.use_kind = 'note_attachment' THEN u.id END) AS endpoint_id
         FROM file_versions v JOIN file_versions origin ON origin.id = v.origin_version_id
         JOIN files f ON f.id = origin.file_id AND f.project_id IS NOT NULL LEFT JOIN file_uses u ON u.file_id = f.id
        WHERE v.id = $1 ORDER BY u.id`, [from]);
    if (!rows.length) return origins;
    from = rows[0]!.id;
    origins.push({ versionId: from, uses: rows.flatMap(({ kind, endpoint_id: id }) => kind && id ? [{ kind, id }] : []) });
  }
}

/** A job's ranks 2 to 4: the Projects it writes in, the account it charges and the objects that show, or will show, what it writes. */
async function lockForJob(tx: Queryable, plan: FileWritePlan, projects: readonly string[], shown: readonly FileUseRef[]): Promise<void> {
  enterLockRank(tx, "access");
  if (projects.length) {
    await tx.query("SELECT id FROM projects WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR KEY SHARE", [plan.spaceId, projects]);
  }
  if (plan.chargedUserId) {
    enterLockRank(tx, "account");
    await lockStorageAccount(tx, plan.chargedUserId);
  }
  enterLockRank(tx, "gate");
  // Artifacts first, as `lockSourceRetrievalRelease` orders them.
  for (const [kind, table] of [["project_document", "artifacts"], ["source_item", "source_items"]] as const) {
    const ids = [...plan.uses, ...shown].filter((use) => use.kind === kind).map((use) => use.id);
    if (ids.length) await tx.query(`SELECT id FROM ${table} WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR UPDATE`, [plan.spaceId, ids]);
  }
}

/** What two looks at the same files are compared by. Verification may move a version to equal content; that changes nothing here. */
const identity = (files: readonly FileInUse[]) => files.map(({ newest, ...file }) => ({ ...file, newest: [newest.id, newest.ordinal] }));

/**
 * Takes ranks 2 to 5 for a write and returns the locked files. What
 * the plan names is found without locks, locked, and found again: a change in
 * between is a conflict, never a reason to lock more.
 */
export async function lockForWrite(tx: Queryable, plan: FileWritePlan, lockAccess: AccessLock | null): Promise<FileInUse[]> {
  const reads = plan.reads ?? [];
  const find = async () => {
    const files = await findFiles(tx, plan.spaceId, { uses: plan.uses, versions: reads, trashed: plan.trashed });
    const refs = new Map<string, LockRef>();
    if (plan.userId === null) return { files, refs: [] };
    const readVersions = reads.length ? (await tx.query<{ id: string; file_id: string }>(
      "SELECT id, file_id FROM file_versions WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id", [plan.spaceId, reads])).rows : [];
    for (const file of files) for (const use of file.uses) {
      const versions = new Set([file.newest.id, ...readVersions.filter((version) => version.file_id === file.id).map((version) => version.id)]);
      const own = endpointLockRef(use.ref);
      if (own) refs.set(`${own.object_type}:${use.ref.id}`, own);
      for (const versionId of versions) for (const ref of await fileUseSites.get(use.ref.kind).readLockRefs(tx, use.ref.id, versionId)) {
        refs.set(`${ref.object_type}:${ref.object_id}`, ref);
      }
    }
    for (const origin of plan.originsOf ? await projectOrigins(tx, plan.originsOf) : []) for (const use of origin.uses) {
      for (const ref of [endpointLockRef(use), ...await fileUseSites.get(use.kind).readLockRefs(tx, use.id, origin.versionId)]) {
        if (ref) refs.set(`${ref.object_type}:${ref.object_id}`, ref);
      }
    }
    return { files, refs: [...refs.keys()].sort().map((key) => refs.get(key)!) };
  };
  const before = await find(), { source } = plan;
  const named = new Set(plan.uses.map((use) => `${use.kind}:${use.id}`)), trashed = new Set(plan.trashed);
  const written = before.files.filter((file) => trashed.has(file.id) || file.uses.some((use) => named.has(`${use.ref.kind}:${use.ref.id}`)));
  const projects = [...new Set([...plan.projects, ...written.flatMap((file) => file.projectId ?? [])])].sort();
  const endpoints = written.flatMap((file) => file.uses.map((use) => use.ref));
  if (plan.userId === null) await lockForJob(tx, plan, projects, endpoints);
  else if (!lockAccess) throw new Error("A person's write needs the access lock");
  else {
    enterLockRank(tx, "access");
    await lockAccess(tx, plan.spaceId, plan.userId, [...before.refs, ...source?.refs ?? []], [...projects, ...source?.projects ?? []], async () => {
      await source?.beforeContent();
      if (plan.chargedUserId) {
        enterLockRank(tx, "account");
        await lockStorageAccount(tx, plan.chargedUserId);
      }
      enterLockRank(tx, "gate");
    }, source?.folders ?? [], [], plan.changesEndpoints ? endpoints.flatMap(use => endpointLockRef(use) ?? []) : [], projects, source?.elsewhere ?? []);
    await source?.afterContent();
  }
  enterLockRank(tx, "file");
  for (const file of before.files) {
    await tx.query(`SELECT id FROM files WHERE space_id = $1 AND id = $2 FOR ${written.includes(file) ? "UPDATE" : "SHARE"}`, [plan.spaceId, file.id]);
  }
  const after = await find();
  if (JSON.stringify([identity(after.files), after.refs]) !== JSON.stringify([identity(before.files), before.refs])) {
    throw new HttpError(409, "The file changed meanwhile; try again", { code: "operation_conflict" });
  }
  return after.files;
}
