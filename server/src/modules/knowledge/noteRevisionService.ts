import { holdAgentNotePrivacy } from "../access/noteAgentPrivacy.js";
import { keepNoteAttachmentUses } from "../files/noteUses.js";
import { checkPayload, NoteBodyError, validateBody } from "./noteBodyValidation.js";
import { isDeepStrictEqual } from "node:util";
import { NOTE_BODY_SCHEMA_VERSION, noteBodyUsesNewSchema, noteChildren, withLegacyNoteItemIds } from "@rainver/reader-document";
import {NoteMutationConflict} from './noteControlErrors.js';
import { createHash, randomUUID } from "node:crypto";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { applyNoteOps, markdownToPm, normalizePmText, parseNoteOps, pmBlocksText, type NoteOp } from "./noteDocument.js";
import { containsReference, stripNoteAtomPayloads } from "./noteBlockReferences.js";
import { addedBlockIds, withBlockIds } from "./noteBlockIds.js";
import { emitDomainChangeEvent } from "../knowledgePromotion/outbox.js";
import { stringArray } from '../routeUtils/values.js';
import { indexNoteBody } from "./noteBodyIndex.js";

export type NoteRevisionSource = "user_edit" | "ai_monitoring" | "ai_adhoc" | "ai_work_docs" | "seed" | "rollback";

export interface NoteContentRow {
  object_id: string;
  content_json: Record<string, unknown>;
  content_format: string;
  content_schema_version?: number;
  plain_text: string | null;
  content_hash: string | null;
  version: number;
  updated_by_user_id: string | null;
  updated_by_run_id: string | null;
}

export type NoteWriteResult =
  | {
      outcome: "written";
      note: NoteContentRow;
      /**
       * Top-level blocks this write introduced, in document order. Capture
       * anchors on the first of them; every other caller ignores it.
       */
      addedBlockIds: string[];
    }
  | { outcome: "version_conflict"; currentVersion: number };

/**
 * Single writer for note content. Every path — user save, AI ops, seeding,
 * rollback — goes through here so each new version always gets a revision
 * row, which is what makes rollback trustworthy.
 */
export async function writeNote(db: Queryable, input: {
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
}): Promise<NoteWriteResult> {
  // All callers, including internal Agent ops, share root -> extension order.
  // Core placement/edit admission already holds this root; taking the extension
  // first here would invert that order for an otherwise legitimate internal write.
  await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE",[input.spaceId,input.noteId]);
  const locked = await db.query<NoteContentRow>(
    `SELECT object_id, content_json, content_format, content_schema_version, plain_text, content_hash, version, updated_by_user_id, updated_by_run_id
       FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE`,
    [input.noteId, input.spaceId],
  );
  const current = locked.rows[0];
  if (!current || (input.runId && !await holdAgentNotePrivacy(db, input.spaceId, input.noteId, input.runId, true))) {
    throw new HttpError(404, "Note not found");
  }
  // Once a device has a baseline, an unconditional full replacement can
  // erase a synchronized edit. Ops still use their existing fallback rules.
  const blindReplacement = input.expectVersion == null && input.content.kind === "doc" &&
    (input.source === "user_edit" || input.source === "rollback") &&
    (await db.query("SELECT 1 FROM note_offline_bases WHERE note_id=$1 LIMIT 1", [input.noteId])).rows.length > 0;
  if (blindReplacement || (input.expectVersion != null && input.expectVersion !== current.version)) {
    return { outcome: "version_conflict", currentVersion: current.version };
  }
  const currentSchema = current.content_schema_version ?? 1;
  if (input.editorInput && input.content.kind === "doc") checkPayload(input.content.doc);
  if (input.editorInput && input.content.kind === "doc" &&
      ((currentSchema > NOTE_BODY_SCHEMA_VERSION) ||
       ((input.schemaVersion ?? 1) < NOTE_BODY_SCHEMA_VERSION &&
        noteBodyUsesNewSchema(current.content_json ?? {}) &&
        !isDeepStrictEqual(input.content.doc, current.content_json)))) {
    throw new NoteBodyError("note_body_schema_unsupported", "Reload Rainver to edit this Note's content");
  }
  // Every note write funnels through here. Block ids are stamped at this
  // line and nowhere else: a doc save, an AI ops write, a capture append
  // and a rollback all leave with ids. Do not stamp them in a caller.
  //
  // The stamping happens on the *current* document first, and that is
  // load-bearing rather than tidy. Diffing against the raw stored document
  // would report every id-less block as "added" — a note without ids
  // has none — so a capture appended to one would anchor on the
  // document's first paragraph instead of its own. Stamping `current` first
  // means the diff sees only blocks that are genuinely new.
  const stamped = withBlockIds(withLegacyNoteItemIds(current.content_json ?? {}));
  const written = input.content.kind === "doc" ? input.content.doc : applyNoteOps(stamped, input.content.ops);
  const clean = input.editorInput && input.content.kind === "doc"
    ? validateBody(stripNoteAtomPayloads(written), Array.isArray(current.content_json?.content) ? current.content_json.content : [])
    : stripNoteAtomPayloads(written);
  const doc = withBlockIds(clean);
  const introduced = addedBlockIds(stamped, doc);
  // Ordinary editor saves pass their own plain-text extraction (matches the
  // rich-text editor's rendering exactly); AI ops writes have no client-side
  // extraction, so they derive it from the resulting Tiptap blocks.
  const normalized = !noteBodyUsesNewSchema(doc) && !containsReference(doc) && input.content.kind === "doc" && input.content.plainText !== undefined
    ? (input.content.plainText ?? "")
    : normalizePmText(doc);
  // Refs accumulate across a note's whole life, so a write starts from the
  // latest revision. That row is the one owner, and it is the row rollback
  // restores from. Do not keep a second copy on `notes`.
  const previous = await db.query<{ refs_json: unknown }>(
    `SELECT refs_json FROM note_revisions WHERE note_id=$1 AND space_id=$2 ORDER BY version DESC LIMIT 1`,
    [input.noteId, input.spaceId],
  );
  const mergedRefs = [...new Set([
    ...stringArray(previous.rows[0]?.refs_json),
    ...(input.refs ?? []),
  ])];
  const now = new Date().toISOString();
  const hash = sha256(normalized);
  const updated = await db.query<NoteContentRow>(
    `WITH obj AS (
       UPDATE space_objects SET updated_at=$7 WHERE id=$1 AND space_id=$8
     )
     UPDATE notes
        SET content_json=$2::jsonb, plain_text=$3, content_hash=$4, version=version+1,
            content_schema_version=$9,
            updated_by_user_id=$5, updated_by_run_id=$6
      WHERE object_id=$1 AND space_id=$8
      RETURNING object_id, content_json, content_format, plain_text, content_hash, version, updated_by_user_id, updated_by_run_id`,
    [input.noteId, JSON.stringify(doc), normalized, hash, input.userId ?? null, input.runId ?? null, now, input.spaceId,
      Math.max(currentSchema, input.schemaVersion ?? 1, noteBodyUsesNewSchema(doc) ? NOTE_BODY_SCHEMA_VERSION : 1)],
  );
  const note = updated.rows[0]!;
  await insertRevision(db, {
    spaceId: input.spaceId, noteId: note.object_id, version: note.version, doc, normalized, hash, refs: mergedRefs,
    source: input.source, userId: input.userId ?? null, runId: input.runId ?? null, diff: input.diff ?? null, at: now,
  });
  return { outcome: "written", note, addedBlockIds: introduced };
}

/**
 * Applies AI-proposed block ops to a note, single writer for both async
 * agent-run paths and synchronous chat paths. When the note moved past
 * `baseVersion` since the ops were computed, the change degrades to a
 * clearly labeled append instead of silently dropping the request or
 * overwriting newer content.
 */
export async function applyNoteOpsWithConflictFallback(db: Queryable, input: {
  routineOnly?: boolean;
  spaceId: string;
  noteId: string;
  baseVersion: number;
  rawOps: unknown[];
  source: NoteRevisionSource;
  runId: string;
  refs: string[];
}): Promise<{ note: NoteContentRow; conflict: boolean } | null> {
  await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE",[input.spaceId,input.noteId]);
  const note = await db.query<{ version: number; content_json: Record<string, unknown> }>(
    `SELECT version, content_json FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE`,
    [input.noteId, input.spaceId],
  );
  if (!note.rows[0]) return null;
  if (note.rows[0].version === input.baseVersion) {
    const blocks = pmBlocksText(note.rows[0].content_json);
    const ops = parseNoteOps(input.rawOps, blocks.length);
    if (input.routineOnly) {
      const [op] = ops;
      if (ops.length !== 1 || !op || op.op === 'delete' || op.markdown.length > 1200 ||
          (op.op === 'replace' && (op.count !== 1 || blocks[op.index]!.length > 1200)) ||
          blocks.some(block => block.trim() === op.markdown.trim())) return null;
    }
    const result = await writeNote(db, {
      spaceId: input.spaceId, noteId: input.noteId,
      expectVersion: input.baseVersion,
      content: { kind: "ops", ops },
      source: input.source, runId: input.runId, refs: input.refs,
      diff: { ops, base_version: input.baseVersion },
    });
    return result.outcome === "written" ? { note: result.note, conflict: false } : null;
  }
  if (input.routineOnly) return null;
  const markdown = input.rawOps
    .map((value) => (typeof (value as { markdown?: unknown })?.markdown === "string" ? (value as { markdown: string }).markdown : ""))
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  if (!markdown) return null;
  const fallback: NoteOp[] = [{ op: "append", markdown: `## AI update (note changed since v${input.baseVersion})\n\n${markdown}` }];
  const result = await writeNote(db, {
    spaceId: input.spaceId, noteId: input.noteId,
    content: { kind: "ops", ops: fallback },
    source: input.source, runId: input.runId, refs: input.refs,
    diff: { ops: fallback, base_version: input.baseVersion, conflict: true },
  });
  return result.outcome === "written" ? { note: result.note, conflict: true } : null;
}

export async function rollbackNote(db: Queryable, input: {
  spaceId: string;
  noteId: string;
  toVersion: number;
  userId: string;
  expectVersion?: number | null;
}): Promise<NoteContentRow> {
  const revision = await db.query<{ content_json: Record<string, unknown>; refs_json: unknown }>(
    `SELECT content_json, refs_json FROM note_revisions WHERE note_id=$1 AND space_id=$2 AND version=$3`,
    [input.noteId, input.spaceId, input.toVersion],
  );
  if (!revision.rows[0]) throw new HttpError(404, "Note revision not found");
  const result = await writeNote(db, {
    spaceId: input.spaceId,
    noteId: input.noteId,
    expectVersion: input.expectVersion,
    content: { kind: "doc", doc: revision.rows[0].content_json },
    source: "rollback",
    userId: input.userId,
    refs: stringArray(revision.rows[0].refs_json),
    diff: { rolled_back_to_version: input.toVersion },
  });
  // Undoing one edit restores the whole revision before it, so it is refused
  // once anything else has been written on top: that later work would vanish.
  if (result.outcome === "version_conflict") {
    throw new NoteMutationConflict("The note changed after this edit; restore an earlier version from its history instead");
  }
  if (result.outcome !== "written") throw new NoteMutationConflict("Note changed while rolling back; retry");
  return result.note;
}

export async function listNoteRevisions(db: Queryable, input: {
  spaceId: string;
  noteId: string;
  limit?: number;
  version?: number;
}): Promise<Array<Record<string, unknown>>> {
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const rows = await db.query(
    `SELECT id, version, content_json, normalized_text, refs_json, source, diff_json, created_by_user_id, created_by_run_id, created_at
       FROM note_revisions
      WHERE note_id=$1 AND space_id=$2 AND ($4::int IS NULL OR version=$4)
      ORDER BY version DESC
      LIMIT $3`,
    [input.noteId, input.spaceId, limit, input.version ?? null],
  );
  return rows.rows;
}

export interface NoteRevisionRead {
  title: string | null;
  current_version: number;
  version: number;
  normalized_text: string;
  content_hash: string;
  created_at: string;
}

/**
 * One revision of an active Note — the current one unless `version` is given —
 * with the Note's title and current version. Authority-free: the caller has
 * already decided the reader may see this Note's body (revisions are whole
 * bodies, like the detail read). A trashed or archived Note, a missing
 * version, or another object type is null.
 */
export async function readNoteRevision(db: Queryable, input: { spaceId: string; noteId: string; version?: number }): Promise<NoteRevisionRead | null> {
  const row = (await db.query<{ title: string | null; current_version: number; version: number; normalized_text: string; content_hash: string; created_at: string | Date }>(
    `SELECT o.title, n.version AS current_version, r.version, r.normalized_text, r.content_hash, r.created_at
       FROM space_objects o
       JOIN notes n ON n.object_id=o.id AND n.space_id=o.space_id
       JOIN note_revisions r ON r.note_id=n.object_id AND r.space_id=n.space_id AND r.version=COALESCE($3::int, n.version)
      WHERE o.space_id=$1 AND o.id=$2 AND o.object_type='note' AND n.status='active' AND o.deleted_at IS NULL`,
    [input.spaceId, input.noteId, input.version ?? null],
  )).rows[0];
  if (!row) return null;
  return { ...row, created_at: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString() };
}

export async function insertInitialNoteRevision(db: Queryable, input: {
  spaceId: string;
  noteId: string;
  doc: Record<string, unknown>;
  at: string;
  plainText?: string | null;
  userId?: string | null;
  runId?: string | null;
  /** The first revision's source when the creator is not the default (`seed`, or `ai_adhoc` for a Run). */
  source?: NoteRevisionSource;
}): Promise<void> {
  const normalized = input.doc.type === "doc" ? normalizePmText(input.doc) : input.plainText ?? "";
  await insertRevision(db, {
    spaceId: input.spaceId, noteId: input.noteId, version: 1, doc: input.doc, normalized,
    hash: sha256(normalized), refs: [], source: input.source ?? (input.runId ? "ai_adhoc" : "seed"), userId: input.userId ?? null, runId: input.runId ?? null, diff: null, at: input.at,
  });
}

async function insertRevision(db: Queryable, input: {
  spaceId: string; noteId: string; version: number; doc: Record<string, unknown>; normalized: string; hash: string;
  refs: string[]; source: NoteRevisionSource; userId: string | null; runId: string | null; diff: unknown; at: string;
}): Promise<void> {
  const revisionId = randomUUID();
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO note_revisions
       (id, space_id, note_id, version, content_json, normalized_text, content_hash, refs_json, source, diff_json, created_by_user_id, created_by_run_id, created_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$13)
     ON CONFLICT (note_id, version) DO NOTHING
     RETURNING id`,
    [revisionId, input.spaceId, input.noteId, input.version, JSON.stringify(input.doc), input.normalized, input.hash,
      JSON.stringify(input.refs), input.source, input.diff === null || input.diff === undefined ? null : JSON.stringify(input.diff), input.userId, input.runId, input.at],
  );
  // ON CONFLICT DO NOTHING means a raced/duplicate call for the same
  // (note_id, version) never double-reports a change event either — the
  // FOR UPDATE lock in writeNote() makes this a defensive no-op, not a path
  // this codebase normally takes.
  if (!inserted.rows[0]) return;
  await indexNoteBody(db, input.spaceId, input.noteId, input.version,
    input.doc.type === "doc" ? input.doc : markdownToPm(input.normalized));
  const uses = new Set<string>();
  function visit(node: Record<string, unknown>) {
    if (node.type === "image" || node.type === "noteAttachment") {
      const attrs = node.attrs as Record<string, unknown> | undefined;
      if (attrs?.noteId === input.noteId && attrs.spaceId === input.spaceId && typeof attrs.fileId === "string") uses.add(attrs.fileId);
    }
    noteChildren(node).forEach(visit);
  }
  visit(input.doc);
  await keepNoteAttachmentUses(db, input.spaceId, input.noteId, input.userId, [...uses]);
  await emitDomainChangeEvent(db, {
    spaceId: input.spaceId,
    sourceKind: "note",
    sourceId: input.noteId,
    sourceRef: { kind: "note_revision", note_id: input.noteId, revision_id: revisionId, version: input.version, content_hash: input.hash },
    changeKind: "note_revision_created",
    changeSignificance: null,
    occurredAt: input.at,
  });
}

export function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
