import { checkPayload, validateBody } from "./noteBodyValidation.js";
import { NOTE_BODY_SCHEMA_VERSION, noteBodyUsesNewSchema } from "@rainver/reader-document";
import {NoteObjectError} from './noteObjectErrors.js';
import { randomUUID } from "node:crypto";
import { NOTE_CROSS_PROJECT_SHARE_REQUIRED_CODE, type NoteType, type StoredNoteProperty } from "@rainver/protocol";
import { bestEffortStep, HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";
import { buildSpaceObjectInsert } from "../../db/spaceObjectWriter.js";
import { assertProjectWriter } from "../projects/access.js";
import { embedAfterEdit } from "../retrieval/embedding/afterEdit.js";
import { RetrievalProjectionService } from "../retrieval/projectionService.js";
import type { ProjectedObject } from "../retrieval/projectionRows.js";
import { knowledgeRetrievalRegistry } from "./retrievalAdapter.js";
import { containsReference, stripNoteAtomPayloads } from "./noteBlockReferences.js";
import { blockIds, withBlockIds } from "./noteBlockIds.js";
import { normalizePmText, type NoteOp } from "./noteDocument.js";
import { ensureProjectNotesFolder, projectOwningCollection } from "./noteProjectFolders.js";
import { assertNoteEntryInvariant, lockNotesForPlacementChange } from "./notePlacementInvariant.js";
import { shareSpaceObjectWithProject } from "./spaceObjectProjectShares.js";
import { assertNoteProjectRole } from "./noteProjectRoles.js";
import {
  applyNoteOpsWithConflictFallback,
  insertInitialNoteRevision,
  rollbackNote,
  sha256,
  writeNote,
  type NoteContentRow,
  type NoteRevisionSource,
  type NoteWriteResult,
} from "./noteRevisionService.js";

/**
 * The one way to create or change a note. Content goes through
 * `noteRevisionService`: every version gets a revision row, which is what
 * makes rollback trustworthy.
 *
 * Do not assemble the root row, the extension row, the first revision, and
 * collection membership in a second caller. Do not skip `summary` or file
 * every note at `sort_order` 0. Do not skip the retrieval projection on an
 * AI write. Do not write the Project role from a caller that does not know
 * the registry or displace the previous holder. A rule enforced at N call
 * sites is missed at the N+1th, and the miss is silent.
 *
 * **Reindexing runs after the transaction commits, not inside it.** The
 * projection is a derived index that can be rebuilt, so a projection failure
 * must not fail the canonical write; but swallowing a database error inside an
 * open transaction poisons it for every later statement. After commit is the
 * only place both hold.
 */
export interface NoteWriteScope {
  /** The transaction. Use it for writes that belong with the note's own. */
  readonly db: Queryable;
  create(input: NoteInsert): Promise<{ id: string; version: number; blockIds: string[] }>;
  write(input: NoteContentInput): Promise<NoteWriteResult>;
  applyOps(input: NoteOpsInput): Promise<{ note: NoteContentRow; conflict: boolean } | null>;
  rollback(input: NoteRollbackInput): Promise<NoteContentRow>;
  /** Assign or clear the note's Project notebook role. */
  setProjectRole(input: NoteProjectRoleInput): Promise<void>;
  /**
   * Marks a note as changed without writing its content — a rename, an
   * archive, a move. Retrieval indexes the title and the status too, so a
   * metadata-only edit still has to reach the projection. `userId`: whoever
   * changed it, when somebody did.
   */
  touch(spaceId: string, noteId: string, userId?: string): Promise<void>;
}

/**
 * Who is making the write, and therefore whether Project write access has to
 * be proved.
 *
 * `system` is for writes with no acting user — starter-note seeding, a
 * monitoring run's edit. It is a named case rather than a nullable user id so
 * that skipping the Project check is a decision visible at the call site.
 */
export type NoteActor = { readonly userId: string } | { readonly system: true };

function actingUserId(actor: NoteActor): string | null {
  return "userId" in actor ? actor.userId : null;
}

export interface NoteInsert {
  offlineId?: string;
  noteTypeId?: string;
  propertyValues?: Record<string, StoredNoteProperty>;
  spaceId: string;
  actor: NoteActor;
  title: string;
  summary?: string | null;
  visibility?: "private" | "space_shared";
  doc: Record<string, unknown>;
  /** Install imported file uses after the Note root exists, before its first revision. */
  installAttachments?: (db: Queryable, noteId: string) => Promise<void>;
  plainText?: string | null;
  contentFormat?: string;
  contentSchemaVersion?: number | null;
  /** Attribution for the root row. Defaults to the acting user. */
  ownerUserId?: string | null;
  createdByUserId?: string | null;
  createdByRunId?: string | null;
  primaryProjectId?: string | null;
  projectFolderId?: string | null;
  createdFromActivityId?: string | null;
  collectionId?: string | null;
  projectRole?: string | null;
  /**
   * Marks the note as one member's private marginalia for a Project (ADR 0013
   * decision 3a), which is how the capture path finds the same note again
   * without resolving by title. Set together with `marginaliaOwnerUserId`; a
   * CHECK rejects a half-set pair.
   */
  marginaliaProjectId?: string | null;
  marginaliaOwnerUserId?: string | null;
  /** Null for the Project-level note, set for a note about one object. */
  marginaliaTargetObjectId?: string | null;
  /** The first revision's source, for a writer whose History attribution is its own (`ai_work_docs`). */
  initialRevisionSource?: NoteRevisionSource;
  at?: string;
}

export interface NoteContentInput {
  spaceId: string;
  noteId: string;
  expectVersion?: number | null;
  schemaVersion?: number | null;
  editorInput?: boolean;
  content: { kind: "doc"; doc: Record<string, unknown>; plainText?: string | null } | { kind: "ops"; ops: NoteOp[] };
  source: NoteRevisionSource;
  userId?: string | null;
  runId?: string | null;
  refs?: string[];
  diff?: unknown;
}

export interface NoteOpsInput {
  routineOnly?: boolean;
  spaceId: string;
  noteId: string;
  baseVersion: number;
  rawOps: unknown[];
  source: NoteRevisionSource;
  runId: string;
  refs: string[];
}

export interface NoteRollbackInput {
  spaceId: string;
  noteId: string;
  toVersion: number;
  userId: string;
  /** Refuse unless the note is still at this version (undoing one edit). */
  expectVersion?: number | null;
}

export interface NoteProjectRoleInput {
  spaceId: string;
  noteId: string;
  actor: NoteActor;
  /** `null` clears the role. */
  role: string | null;
  /**
   * The Project the role is scoped to. Callers that are assigning a role to an
   * existing note pass nothing and let the note's own `primary_project_id`
   * answer; creation passes the Project it is filing the note under.
   */
  projectId?: string | null;
  at?: string;
}

/**
 * Runs note writes in one transaction and refreshes the retrieval projection
 * for every note they touched.
 *
 * Where the refresh happens depends on who owns the transaction, and both
 * cases are load-bearing:
 *
 * - **Given a pool**, this opens the transaction and reindexes after it
 *   commits, on the pool. A projection failure is logged and dropped. The
 *   index is derived and rebuildable, so losing a refresh must not undo a
 *   write the user already saw succeed.
 * - **Given an already checked-out client** — `withQueryableTransaction` joins
 *   rather than nests, and several callers (report materialization, area
 *   initialization) are already inside someone's transaction — there is no
 *   "after commit" to wait for. The refresh runs inside that transaction,
 *   where it is *consistent by construction*: the projection lives in the same
 *   database, so a rollback takes the index rows with it. It is wrapped in a
 *   savepoint because the swallow above is otherwise a trap — a caught
 *   database error still leaves the surrounding transaction aborted, and every
 *   later statement in it would fail with the original cause hidden.
 */
export async function withNoteWrites<T>(
  db: Queryable,
  run: (scope: NoteWriteScope) => Promise<T>,
): Promise<T> {
  const touched: Touched = new Map();
  const result = await withQueryableTransaction(db, (tx) => run(scopeFor(tx, touched)));
  await reindexTouched(db, touched);
  return result;
}

/** The notes one scope wrote, each with whoever last wrote it. */
type Touched = Map<string, { spaceId: string; userId: string | null; runId: string | null }>;

function scopeFor(tx: Queryable, touched: Touched): NoteWriteScope {
  const track = (noteId: string, spaceId: string, by: { userId?: string | null; runId?: string | null } = {}): void => {
    const before = touched.get(noteId);
    touched.set(noteId, { spaceId, userId: by.userId ?? before?.userId ?? null, runId: by.runId ?? before?.runId ?? null });
  };
  const scope: NoteWriteScope = {
    db: tx,
    async create(input) {
      const created = await insertNote(tx, input);
      track(created.id, input.spaceId, { userId: actingUserId(input.actor), runId: input.createdByRunId });
      return created;
    },
    async write(input) {
      const result = await writeNote(tx, input);
      if (result.outcome === "written") track(input.noteId, input.spaceId, input);
      return result;
    },
    async applyOps(input) {
      const applied = await applyNoteOpsWithConflictFallback(tx, input);
      if (applied) track(input.noteId, input.spaceId, input);
      return applied;
    },
    async rollback(input) {
      const note = await rollbackNote(tx, input);
      track(input.noteId, input.spaceId, input);
      return note;
    },
    async setProjectRole(input) {
      await assignNoteProjectRole(tx, input);
      track(input.noteId, input.spaceId, { userId: actingUserId(input.actor) });
    },
    async touch(spaceId, noteId, userId) {
      track(noteId, spaceId, { userId });
    },
  };
  return scope;
}

/**
 * A projection failure is logged, not raised: `retrieval_objects` is derived
 * from the canonical tables and rebuildable, so losing an index refresh must
 * not undo a write the user already saw succeed. In the caller's transaction
 * each refresh runs behind a savepoint (`bestEffortStep`), so its failure does
 * not abort what surrounds it either.
 */
async function reindexTouched(db: Queryable, touched: Touched): Promise<void> {
  const projection = new RetrievalProjectionService(db, knowledgeRetrievalRegistry);
  for (const [noteId, { spaceId, userId, runId }] of touched) {
    const failed = (error: unknown): void => {
      process.stderr.write(`[knowledge.retrieval] note reindex failed (${noteId}): ${String((error as Error)?.message ?? error)}\n`);
    };
    let indexed: ProjectedObject | null = null;
    await bestEffortStep(db, "note_reindex", async () => { indexed = await projection.reindex(spaceId, "note", noteId); }, failed);
    if (!(indexed as ProjectedObject | null)?.unembedded) continue;
    // Its own step: the text is searchable by its words even when nothing can be queued.
    await bestEffortStep(db, "note_embedding", async () => {
      await embedAfterEdit(db, spaceId, userId ?? await instructingUser(db, spaceId, runId), "note_edit", [indexed]);
    }, failed);
  }
}

/** A Run writes for whoever asked it to. */
async function instructingUser(db: Queryable, spaceId: string, runId: string | null): Promise<string | null> {
  if (!runId) return null;
  const run = await db.query<{ instructed_by_user_id: string | null }>("SELECT instructed_by_user_id FROM runs WHERE space_id = $1 AND id = $2", [spaceId, runId]);
  return run.rows[0]?.instructed_by_user_id ?? null;
}

/**
 * Creates the root row, the extension row, the first revision, and — when
 * asked — collection membership and a Project role, in that order.
 */
async function insertNote(
  db: Queryable,
  input: NoteInsert,
): Promise<{ id: string; version: number; blockIds: string[] }> {
  const at = input.at ?? new Date().toISOString();
  const actorUserId = actingUserId(input.actor);
  const projectId = input.primaryProjectId ?? null;
  // Binding a note to a Project is a write to that Project. A Space member
  // who is not a Project writer must not file a note there and claim its
  // baseline role. A `system` actor has no user to check and is trusted.
  if (projectId && actorUserId) {
    await assertProjectWriter(db, input.spaceId, projectId, actorUserId);
  }
  const objectId = input.offlineId ?? randomUUID();
  // Creation does not pass through `writeNote`, so it stamps its own ids —
  // otherwise a note's first blocks would be the only ones in the system
  // without identity, and a capture that creates its marginalia note would
  // have nothing to anchor on.
  if (actorUserId) checkPayload(input.doc);
  const clean = stripNoteAtomPayloads(input.doc);
  // An omitted body still supports the legacy plain-text creation flow.
  const doc = withBlockIds(actorUserId && Object.keys(clean).length ? validateBody(clean) : clean);
  const plainText = !noteBodyUsesNewSchema(doc) && !containsReference(doc) && input.plainText !== undefined ? input.plainText : normalizePmText(doc);
  const ownerUserId = input.ownerUserId !== undefined ? input.ownerUserId : actorUserId;
  const createdByUserId = input.createdByUserId !== undefined ? input.createdByUserId : actorUserId;
  const object = buildSpaceObjectInsert({
    id: objectId,
    spaceId: input.spaceId,
    objectType: "note",
    title: input.title,
    summary: input.summary ?? (plainText ? plainText.slice(0, 280) : null),
    visibility: input.visibility,
    ownerUserId,
    primaryProjectId: projectId,
    projectFolderId: input.projectFolderId ?? null,
    createdByUserId,
    createdByRunId: input.createdByRunId ?? null,
    createdAt: at,
  });
  const n = object.params.length;
  await db.query(
    `WITH obj AS (
       ${object.sql}
     )
     INSERT INTO notes (
       object_id, space_id, status, content_json, content_format, content_schema_version,
       plain_text, created_from_activity_id, version, content_hash,
       marginalia_project_id, marginalia_owner_user_id, marginalia_target_object_id, note_type_id, property_values
     ) VALUES (
       $${n + 1}, $${n + 2}, 'active', $${n + 3}::jsonb, $${n + 4}, COALESCE($${n + 5}::int, 1),
       $${n + 6}, $${n + 7}, 1, $${n + 8},
       $${n + 9}, $${n + 10}, $${n + 11}, $${n + 12}, $${n + 13}::jsonb
     )`,
    [
      ...object.params,
      objectId,
      input.spaceId,
      JSON.stringify(doc),
      input.contentFormat ?? "prosemirror_json",
      Math.max(input.contentSchemaVersion ?? 1, noteBodyUsesNewSchema(doc) ? NOTE_BODY_SCHEMA_VERSION : 1),
      plainText,
      input.createdFromActivityId ?? null,
      sha256(plainText ?? ""),
      input.marginaliaProjectId ?? null,
      input.marginaliaOwnerUserId ?? null,
      input.marginaliaTargetObjectId ?? null,
      input.noteTypeId ?? null,
      JSON.stringify(input.propertyValues ?? {}),
    ],
  );
  await input.installAttachments?.(db, objectId);
  await insertInitialNoteRevision(db, {
    spaceId: input.spaceId,
    noteId: objectId,
    doc,
    at,
    plainText,
    userId: createdByUserId,
    // A notebook workflow first seeds an empty document and then applies
    // its operations. Attribute only the revision that carries the content.
    runId: plainText?.trim() ? input.createdByRunId : null,
    source: input.initialRevisionSource,
  });
  // A Project note's first entry is in its Project: a caller that names no
  // folder gets the Project's notes folder, and a folder it does name has to
  // satisfy the entry invariant below — a note bound to A but filed only
  // outside A would be unreachable from the Project that owns it.
  const collectionId = input.collectionId
    ?? (projectId ? await ensureProjectNotesFolder(db, input.spaceId, projectId) : null);
  if (collectionId) {
    await moveNoteToCollection(db, input.spaceId, objectId, collectionId, input.actor);
  }
  // A note outside every Project may start unfiled (a jot with no context, a
  // link target); the entry rule only ever refuses taking its last folder
  // away. A Project note has an owning entry from its first moment.
  if (projectId) {
    await assertNoteEntryInvariant(db, input.spaceId, await lockNotesForPlacementChange(db, input.spaceId, [objectId]));
  }
  if (input.projectRole) {
    await assignNoteProjectRole(db, {
      spaceId: input.spaceId,
      noteId: objectId,
      actor: input.actor,
      role: input.projectRole,
      projectId,
      at,
    });
  }
  return { id: objectId, version: 1, blockIds: blockIds(doc).filter((id): id is string => id !== null) };
}

/**
 * Moves a note into a collection, **replacing every existing placement**.
 *
 * This is the "file it here" write behind note creation and an explicit
 * `collection_id` on a note update. Adding a note to a further folder without
 * removing it from the ones it is already in is a different action with
 * different intent — {@link addNotePlacement}. Do not use this write to add a
 * placement. A multi-placement note would then behave as if it had one.
 */
export async function moveNoteToCollection(
  db: Queryable,
  spaceId: string,
  noteId: string,
  collectionId: string,
  actor: NoteActor = { system: true },
): Promise<void> {
  await requireNoteCollectionRow(db, spaceId, collectionId);
  const locked = await lockNotesForPlacementChange(db, spaceId, [noteId]);
  const currentPlacements = await db.query<{ collection_id: string }>(
    `SELECT collection_id FROM note_collection_items
      WHERE note_id = $1 AND space_id = $2
      FOR UPDATE`,
    [noteId, spaceId],
  );
  for (const placement of currentPlacements.rows) {
    await assertNoteCollectionProjectWriter(db, spaceId, placement.collection_id, actor);
  }
  await bindNoteToPlacementProject(db, { spaceId, noteId, collectionId, actor });
  await db.query(`DELETE FROM note_collection_items WHERE note_id = $1 AND space_id = $2`, [noteId, spaceId]);
  await insertNotePlacement(db, spaceId, noteId, collectionId);
  // Replacing every placement can take a Project note out of its Project —
  // "file it in Inbox" for a note Project A owns — and that is the refusal,
  // not a silent move out of A.
  await assertNoteEntryInvariant(db, spaceId, locked);
}

/**
 * Places a note in an *additional* collection, keeping the ones it is already
 * in. `note_collection_items` is unique on `(collection_id, note_id, space_id)`,
 * so the same folder twice is a conflict rather than a second row.
 */
export async function addNotePlacement(
  db: Queryable,
  spaceId: string,
  noteId: string,
  collectionId: string,
  actor: NoteActor = { system: true },
  /**
   * Confirms the cross-Project case: the caller has been told that this also
   * makes the note readable by the other Project's members, and said yes.
   * Absent, a placement into another Project's subtree is still refused.
   */
  shareWithProject = false,
): Promise<void> {
  await requireNoteCollectionRow(db, spaceId, collectionId);
  await lockNotesForPlacementChange(db, spaceId, [noteId]);
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM note_collection_items WHERE space_id = $1 AND collection_id = $2 AND note_id = $3`,
    [spaceId, collectionId, noteId],
  );
  if (existing.rows[0]) throw new NoteObjectError(409, "This note is already in that folder");
  await bindNoteToPlacementProject(db, { spaceId, noteId, collectionId, actor, shareWithProject });
  await insertNotePlacement(db, spaceId, noteId, collectionId);
}

/**
 * Governance ownership follows the *first* placement into a Project's subtree,
 * and never moves after that.
 *
 * Display ownership is by placement and may be plural: a note in two Projects'
 * folders shows up in both views. `primary_project_id` is not — it is the
 * declaration every `space_objects` subtype inherits, and the read gate
 * (`contentAccessSql`) evaluates it as a hard AND before visibility and grants.
 * So the two rules here:
 *
 * - **No Project yet** → this placement binds the note to that Project, and
 *   binding a note to a Project is a write to it, so a user actor has to be
 *   able to write to it.
 * - **A different Project** → refused *unless the caller confirms a share*.
 *   `primary_project_id` never moves: it is governance ownership and stays with
 *   the first Project. What the confirmation adds is a
 *   `space_object_project_shares` row, which widens the scope half of the read
 *   gate so the second Project's members can actually see what was placed in
 *   their tree. Without it the placement would be a silent absence. The
 *   refusal stays the default. Do not widen silently.
 *
 * A Project change also invalidates any baseline role scoped to the old one —
 * a note cannot hold a slot in a Project it no longer belongs to. The guard
 * runs for every Project change, including a drag. Do not limit it to an
 * explicit `primary_project_id` on the note update.
 */
export async function bindNoteToPlacementProject(
  db: Queryable,
  input: {
    spaceId: string;
    noteId: string;
    collectionId: string;
    actor: NoteActor;
    shareWithProject?: boolean;
  },
): Promise<void> {
  const placementProjectId = await assertNoteCollectionProjectWriter(
    db,
    input.spaceId,
    input.collectionId,
    input.actor,
  );
  if (!placementProjectId) return;
  const current = await db.query<{ primary_project_id: string | null }>(
    `SELECT primary_project_id FROM space_objects
      WHERE id = $1 AND space_id = $2 AND object_type = 'note' FOR UPDATE`,
    [input.noteId, input.spaceId],
  );
  const currentProjectId = current.rows[0]?.primary_project_id ?? null;
  if (currentProjectId === placementProjectId) return;
  if (currentProjectId) {
    const actorUserId = actingUserId(input.actor);
    if (!input.shareWithProject || !actorUserId) {
      // A machine-readable code, because the client's answer to this is to ask
      // the user rather than to show an error: it re-issues with the share
      // confirmed. Prose alone would make that a string match.
      // `responseBody` replaces the default `{ detail }`, so the prose has to
      // be repeated inside it or the client is left with a bare status.
      const detail = "This note belongs to another project. Placing it here also makes it readable by this project's members.";
      throw new NoteObjectError(409, detail, {
        detail,
        code: NOTE_CROSS_PROJECT_SHARE_REQUIRED_CODE,
        owner_project_id: currentProjectId,
      });
    }
    await shareSpaceObjectWithProject(db, {
      spaceId: input.spaceId,
      objectId: input.noteId,
      projectId: placementProjectId,
      ownerProjectId: currentProjectId,
      userId: actorUserId,
    });
    return;
  }
  await db.query(
    `UPDATE space_objects SET primary_project_id = $3 WHERE id = $1 AND space_id = $2`,
    [input.noteId, input.spaceId, placementProjectId],
  );
  await db.query(
    `UPDATE notes SET project_role = NULL, role_project_id = NULL
      WHERE object_id = $1 AND space_id = $2
        AND project_role IS NOT NULL AND role_project_id IS DISTINCT FROM $3`,
    [input.noteId, input.spaceId, placementProjectId],
  );
}

/**
 * A placement inside a Project changes that Project's visible notes tree even
 * when the note was already bound to the same Project. Readers may read the
 * tree, but only Project writers may change that structure.
 */
export async function assertNoteCollectionProjectWriter(
  db: Queryable,
  spaceId: string,
  collectionId: string,
  actor: NoteActor,
): Promise<string | null> {
  const projectId = await projectOwningCollection(db, spaceId, collectionId);
  const actorUserId = actingUserId(actor);
  if (projectId && actorUserId) {
    await assertProjectWriter(db, spaceId, projectId, actorUserId);
  }
  return projectId;
}

/**
 * Removes one placement. Removing the note's last entry in the Project that
 * owns it — or its last folder, for a note outside every Project — is refused
 * rather than silently turning the note into something its own Project's tree
 * cannot show: losing a note is a different decision from taking it out of a
 * folder, and has its own action. The refusal names the two actions that are
 * actually available (`notePlacementInvariant`).
 */
export async function removeNotePlacement(
  db: Queryable,
  spaceId: string,
  noteId: string,
  collectionId: string,
  actor: NoteActor = { system: true },
): Promise<void> {
  await assertNoteCollectionProjectWriter(db, spaceId, collectionId, actor);
  const locked = await lockNotesForPlacementChange(db, spaceId, [noteId]);
  const removed = await db.query(
    `DELETE FROM note_collection_items WHERE space_id = $1 AND collection_id = $2 AND note_id = $3`,
    [spaceId, collectionId, noteId],
  );
  if ((removed.rowCount ?? 0) === 0) throw new HttpError(404, "This note is not in that folder");
  await assertNoteEntryInvariant(db, spaceId, locked);
}

/**
 * Also pins the folder row (`FOR KEY SHARE`) before any note row is locked:
 * folder deletion takes the folder `FOR UPDATE` and then the notes in it, so a
 * placement writer that locked the note first and then touched the folder's
 * row through the placement's foreign key would deadlock with it. Folders
 * before notes, everywhere (`notePlacementInvariant`).
 */
export async function requireNoteCollectionRow(db: Queryable, spaceId: string, collectionId: string): Promise<void> {
  const exists = await db.query<{ id: string }>(
    `SELECT id FROM note_collections WHERE id = $1 AND space_id = $2 FOR KEY SHARE`,
    [collectionId, spaceId],
  );
  if (!exists.rows[0]) throw new HttpError(404, "Note collection not found");
}

/**
 * The sort order is `MAX + 1` rather than 0, so a note filed into an ordered
 * folder lands after what is already there instead of jumping to the front —
 * and so a Project's starter notes do not all share order 0 and fall back to
 * whatever tie-break the query happens to produce.
 */
async function insertNotePlacement(
  db: Queryable,
  spaceId: string,
  noteId: string,
  collectionId: string,
): Promise<void> {
  const next = await db.query<{ next_sort_order: number }>(
    `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort_order
       FROM note_collection_items WHERE space_id=$1 AND collection_id=$2`,
    [spaceId, collectionId],
  );
  await db.query(
    `INSERT INTO note_collection_items (id, space_id, collection_id, note_id, sort_order, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), spaceId, collectionId, noteId, Number(next.rows[0]?.next_sort_order ?? 0), new Date().toISOString()],
  );
}

/**
 * Assigns or clears a note's Project notebook role.
 *
 * This is the only writer of `notes.project_role`. It validates the role
 * against the registry and displaces the previous holder. A second writer
 * hits the partial unique index, or leaves a silent second baseline.
 *
 * The role needs a Project: a note with no `primary_project_id` has no
 * Project to hold a role in. Displacing the previous holder is a write to
 * that Project's research baseline, so a user actor has to be able to write
 * to it.
 */
async function assignNoteProjectRole(db: Queryable, input: NoteProjectRoleInput): Promise<void> {
  const at = input.at ?? new Date().toISOString();
  const role = input.role === null || input.role === undefined || input.role === "" ? null : input.role;
  // Root before extension, like every Note writer (`writeNote`): this writer
  // X-locks a `notes` row only while it already holds that note's root.
  await lockNoteRoots(db, input.spaceId, [input.noteId]);
  if (role === null) {
    await db.query(
      `UPDATE notes SET project_role = NULL, role_project_id = NULL WHERE object_id = $1 AND space_id = $2`,
      [input.noteId, input.spaceId],
    );
    return;
  }
  assertNoteProjectRole(role);
  const projectId = input.projectId ?? (await noteProjectId(db, input.spaceId, input.noteId));
  if (!projectId) throw new NoteObjectError(422, "A note must belong to a project before it can hold a project role");
  const actorUserId = actingUserId(input.actor);
  if (actorUserId) {
    await assertProjectWriter(db, input.spaceId, projectId, actorUserId);
  }
  // The note displaced from this role is another Note: its root is locked
  // before its row, and only locked rows are cleared. A holder that appears
  // after the last read is refused by the one-note-per-role index instead.
  const displaced = new Set<string>();
  for (;;) {
    const found = (await db.query<{ object_id: string }>(
      `SELECT object_id FROM notes WHERE space_id = $1 AND role_project_id = $2 AND project_role = $3 AND object_id <> $4`,
      [input.spaceId, projectId, role, input.noteId],
    )).rows.map((row) => row.object_id).filter((id) => !displaced.has(id));
    if (!found.length) break;
    await lockNoteRoots(db, input.spaceId, found);
    for (const id of found) displaced.add(id);
  }
  await db.query(
    `UPDATE notes SET project_role = NULL, role_project_id = NULL
      WHERE space_id = $1 AND role_project_id = $2 AND project_role = $3 AND object_id = ANY($4::varchar[])`,
    [input.spaceId, projectId, role, [...displaced]],
  );
  await db.query(
    `UPDATE notes SET project_role = $3, role_project_id = $2 WHERE object_id = $4 AND space_id = $1`,
    [input.spaceId, projectId, role, input.noteId],
  );
  await db.query(
    `UPDATE space_objects SET updated_at = $3 WHERE id = $1 AND space_id = $2`,
    [input.noteId, input.spaceId, at],
  );
}

async function lockNoteRoots(db: Queryable, spaceId: string, noteIds: string[]): Promise<void> {
  await db.query(
    `SELECT id FROM space_objects WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR UPDATE`,
    [spaceId, [...new Set(noteIds)].sort()],
  );
}

async function noteProjectId(db: Queryable, spaceId: string, noteId: string): Promise<string | null> {
  const result = await db.query<{ primary_project_id: string | null }>(
    `SELECT primary_project_id FROM space_objects WHERE id = $1 AND space_id = $2 AND object_type = 'note'`,
    [noteId, spaceId],
  );
  return result.rows[0]?.primary_project_id ?? null;
}

/** Read-only creation defaults under a type lock. Type and template settings
 * stay under their separate human administration command. */
export async function noteCreationDefaults(
  db: Queryable, spaceId: string, typeId: string | null, templateId: string | null,
): Promise<Partial<NoteInsert>> {
  if (!typeId && !templateId) return {};
  if (!typeId) throw new NoteObjectError(422, "Select a type for the template");
  const type = (await db.query<NoteType>(`SELECT * FROM note_types
    WHERE space_id=$1 AND id=$2 AND active FOR SHARE`, [spaceId, typeId])).rows[0];
  if (!type) throw new NoteObjectError(422, "Note type is unavailable");
  if (!templateId) return { noteTypeId: typeId };
  const template = type.templates.find(item => item.id === templateId);
  if (!template) throw new NoteObjectError(422, "Note template is unavailable");
  const propertyValues = Object.fromEntries(type.properties.flatMap(definition =>
    Object.hasOwn(template.values, definition.id) ? [[definition.id, {
      definition, value: template.values[definition.id], revision: 0, local: false,
    }]] : []));
  return { noteTypeId: typeId, propertyValues, doc: template.body, contentFormat: "prosemirror_json",
    contentSchemaVersion: NOTE_BODY_SCHEMA_VERSION, plainText: undefined };
}
