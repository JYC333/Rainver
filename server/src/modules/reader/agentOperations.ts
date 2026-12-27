import {
  READER_AGENT_LIMITS, READER_AGENT_OPERATION_SCHEMAS, READING_EXCERPT_NODE, ReadingExcerptRefSchema,
  type OperationActor, type PdfAnchor, type ReaderAgentOperationId, type ReaderFileAnnotationCreate, type RegisteredSystemActionDefinition,
} from "@rainver/protocol";
import type { z } from "zod";
import type { ServerConfig } from "../../config.js";
import { recordDetailRead } from "../contentAccess/audit.js";
import { assertFileInTurn, readPdfPages, type AgentTurns, type FileTurn } from "../files/index.js";
import { blockIds } from "../knowledge/noteBlockIds.js";
import { inheritConversationNotes } from "../knowledge/noteParagraph.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { dbPool, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { hidden, markedRefusal, OperationPreparationNeeded, OperationUnkeptRefusal } from "../systemActions/operations/errors.js";
import { countSucceededRequests } from "../systemActions/operations/repository.js";
import type { OperationInvocation, OperationRegistration } from "../systemActions/operations/types.js";
import { lockTurnFanOutForTransaction } from "../tasks/turnFanOut.js";
import { annotationsForModel, newestReadable, proveForModel, quotesForModel, releaseAnnotations } from "./agentReading.js";
import { readableDocuments } from "./documentAccess.js";
import { ReaderDocumentNotes } from "./documentNotes.js";
import { PgFileAnnotationRepository } from "./fileAnnotations.js";
import { held409, provableExcerptAnnotations, ReaderNoteExcerpts } from "./noteExcerpts.js";
import { placeQuote, type PlacedQuote } from "./quotePlace.js";
import { proveAnnotations } from "./quoteProof.js";
import { PgCommentRepository } from "./repository.js";
import { lockReaderWriteTarget, noteProjectHeld } from "./writeAuthority.js";

/*
 * What an Agent may do with annotations and with the note of a document. The
 * turn is judged as for files (`AgentTurns`): the person's own direct
 * instruction, in the place of the file. What it writes is private to the
 * person and marked with its Run. It shares nothing, not even by a comment on
 * what is shared already, and takes nothing away.
 */

type Input<Id extends ReaderAgentOperationId> = z.infer<(typeof READER_AGENT_OPERATION_SCHEMAS)[Id]["input"]>;
type Output<Id extends ReaderAgentOperationId> = z.infer<(typeof READER_AGENT_OPERATION_SCHEMAS)[Id]["output"]>;

/** Annotations, comments, references and arrangements that one turn may write. */
export const READER_WRITES_PER_TURN = 20;
const WRITES = ["reader.annotation.add", "reader.annotation.comment", "reader.annotation.note", "reader.note.organise"] as const;
const NOT_SHOWN = "[A quote from a document is not shown here]";

const refuse = (status: 409 | 422, code: string, message: string, more: object = {}) => new HttpError(status, message, { code, ...more });
const authority = (actor: OperationActor) => `agent-reader:${actor.run_id}`;
const identityOf = (actor: OperationActor): SpaceUserIdentity => {
  if (actor.principal.kind !== "agent" || !actor.on_behalf_of_user_id || !actor.run_id) throw hidden();
  return { spaceId: actor.space_id, userId: actor.on_behalf_of_user_id };
};
const reads = (turn: FileTurn) => ({ shared: !turn.alone });

function assertAlone(turn: FileTurn): void {
  if (!turn.alone) throw refuse(409, "reader_shared_conversation", "Other people read this conversation, so the person's own notes and comments are not reached here. They can ask in a conversation only they read.");
}

/** A place in the version that was the newest when the PDF was read for it. */
interface FoundPlace { versionId: string; place: PlacedQuote | "no_pdf" | "no_page" }

async function findPlace(config: ServerConfig, spaceId: string, versionId: string, input: Input<"reader.annotation.add">): Promise<FoundPlace> {
  const read = await readPdfPages(dbPool(config), config, { space_id: spaceId, id: versionId }, [input.page - 1]), page = read?.pages[0];
  return { versionId, place: !read ? "no_pdf" : !page ? "no_page" : placeQuote(page, read.engine, input.quote) };
}

function anchorOf(place: FoundPlace["place"]): PdfAnchor {
  if (place === "no_pdf") throw refuse(422, "document_not_readable", "The PDF could not be read.");
  if (place === "no_page") throw refuse(422, "page_not_found", "The PDF has no such page.");
  if ("anchor" in place) return place.anchor;
  if (place.refused === "quote_ambiguous") throw refuse(422, place.refused, `These words stand ${place.count} times on that page. Give a longer quote.`, { count: place.count });
  throw place.refused === "quote_not_found"
    ? refuse(422, place.refused, "These words are not on that page. A word that is parted at a line's end has its hyphen in the quote.") : refuse(422, place.refused, "These words are on the page, but written in a way that cannot be marked.");
}

/** An annotation that the person made themself, on a file of this turn. Of anybody else's, shared or not, the answer is that there is none. */
async function ownAnnotation(db: Queryable, turn: FileTurn, annotationId: string): Promise<{ versionId: string; newest: string; shared: boolean }> {
  const row = (await db.query<{ file_id: string; version_id: string; shared: boolean }>(
    `SELECT v.file_id, v.id AS version_id, ra.visibility <> 'private' AS shared FROM reader_annotations ra JOIN file_versions v ON v.id = ra.file_version_id
      WHERE ra.space_id = $1 AND ra.id = $2 AND ra.status = 'active' AND ra.created_by_user_id = $3`, [turn.actor.spaceId, annotationId, turn.actor.userId])).rows[0];
  if (!row) throw hidden();
  await assertFileInTurn(db, turn, row.file_id);
  // A file in the recycle bin is still named to who may restore it; its annotations are not.
  return { versionId: row.version_id, newest: await newestReadable(db, turn.actor, row.file_id), shared: row.shared };
}

/** One that a call may write to: private, and on the version that the document has now. */
async function writableAnnotation(db: Queryable, turn: FileTurn, annotationId: string): Promise<string> {
  const { versionId, newest, shared } = await ownAnnotation(db, turn, annotationId);
  if (versionId !== newest) throw refuse(409, "annotation_of_earlier_version", "This annotation is on an earlier version of the document. The person can use it in the app.");
  if (shared) throw refuse(409, "annotation_shared", "This annotation is shared with the Project, so a comment would be read by everybody in it. The person can comment on it, or add it to their note, in the app.");
  return versionId;
}

/** The person's note of the document, where this conversation reaches it. */
async function noteOf(db: Queryable, identity: SpaceUserIdentity, versionId: string): Promise<{ id: string; version: number; doc: Record<string, unknown> }> {
  const { note } = await new ReaderDocumentNotes(db).get(identity, "file_version", versionId, { logRead: false });
  if (!note) throw refuse(409, "note_missing", "The person has no note of this document yet. reader.annotation.note starts one.");
  if (note.space_id !== identity.spaceId) {
    throw refuse(409, "note_elsewhere", "The person's note of this document lies in their Personal Space, which this conversation does not reach. They can put it in order in Notes.");
  }
  const body = await new PgKnowledgeRepository(db).getNote(identity, note.id, { logRead: false }) as { version: number; content_json: Record<string, unknown> | null } | null;
  if (!body?.content_json) throw hidden();
  return { id: note.id, version: body.version, doc: body.content_json };
}

const blocksOf = (doc: Record<string, unknown>) => Array.isArray(doc.content) ? doc.content as Record<string, unknown>[] : [];

/** The blocks in the asked order. Every one is there once, or nothing is done. */
function arranged(blocks: readonly Record<string, unknown>[], order: Input<"reader.note.organise">["order"]): Record<string, unknown>[] {
  const named = order.flatMap((entry) => "block" in entry ? [entry.block] : []);
  if (named.length !== blocks.length || new Set(named).size !== named.length || named.some((position) => position >= blocks.length)) {
    throw refuse(422, "note_order_incomplete", `order names each of the ${blocks.length} blocks exactly once.`, { blocks: blocks.length });
  }
  return order.map((entry) => "block" in entry ? blocks[entry.block]! : { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: entry.heading.replace(/\s+/g, " ") }] });
}

export function readerAgentRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig, turns: AgentTurns): OperationRegistration[] {
  const classifyError: OperationRegistration["classifyError"] = (error) => error instanceof HttpError ? markedRefusal(error, "reader") : undefined;
  const resolve: OperationRegistration["resolve"] = async (_db, raw, actor) => {
    const input = raw as { file_id?: string; annotation_id?: string }, id = input.file_id ?? input.annotation_id!;
    return { authority: authority(actor), targets: { file_id: input.file_id ?? null, annotation_id: input.annotation_id ?? null }, resourceType: input.file_id ? "file" : "reader_annotation", resourceId: id };
  };
  /** The turn, and the version its file stands for. */
  const document = async (db: Queryable, actor: OperationActor, fileId: string) => {
    const turn = await turns.admit(db, actor);
    await assertFileInTurn(db, turn, fileId);
    return { turn, versionId: await newestReadable(db, turn.actor, fileId) };
  };
  const query = <Id extends "reader.annotation.list" | "reader.note.read">(id: Id, of: {
    execute(db: Queryable, input: Input<Id>, actor: OperationActor, mayPrepare: boolean): Promise<Output<Id>>;
    prepare(input: Input<Id>, actor: OperationActor): Promise<void>;
    annotations(output: Output<Id>): string[];
    /** Whether the answer is for the person alone, wherever they ask. */
    alone: boolean;
  }): OperationRegistration => ({
    definition: definitions.get(id)!, readKind: "content", classifyError, resolve,
    async authorize(db, raw, actor) {
      const { turn } = await document(db, actor, (raw as Input<Id>).file_id);
      if (of.alone) assertAlone(turn);
    },
    execute: (db, raw, actor, invocation) => of.execute(db, raw as Input<Id>, actor, Boolean(invocation?.mayPrepare)),
    prepare: (raw, actor) => of.prepare(raw as Input<Id>, actor),
    async releaseGate(audit, { input, data, actor }) {
      const { file_id: fileId } = input as Input<Id>;
      await turns.release(audit, actor, id, [fileId], "no annotation was read");
      const turn = await turns.admit(audit, actor);
      // The look itself runs where nothing can be written.
      if ("note_id" in (data as object)) await recordDetailRead(audit, { spaceId: actor.space_id, viewerUserId: turn.actor.userId, resourceType: "space_object", resourceId: (data as Output<"reader.note.read">).note_id });
      await releaseAnnotations(audit, {
        identity: turn.actor, runId: actor.run_id!, agentId: actor.principal.id, operation: id, personal: turn.projectId === null,
      }, of.annotations(data as Output<Id>), reads(turn));
    },
  });
  const command = <Id extends (typeof WRITES)[number]>(id: Id, of: {
    /** The target, locked for the write, and everything that is wrong with it. */
    authorize(db: Queryable, input: Input<Id>, turn: FileTurn): Promise<void>;
    execute(db: Queryable, input: Input<Id>, turn: FileTurn, runId: string, invocation: OperationInvocation | undefined): Promise<Output<Id>>;
    /** Whether the person still reaches what an earlier answer names. */
    named(db: Queryable, output: Output<Id>, turn: FileTurn): Promise<void>;
    prepare?(input: Input<Id>, actor: OperationActor): Promise<unknown>;
  }): OperationRegistration => ({
    definition: definitions.get(id)!, classifyError, resolve,
    // The version's Projects are locked before the person, and the count of the turn before both.
    domainAuthorizationFirst: true,
    lockBeforeActor: (db, _raw, actor) => lockTurnFanOutForTransaction(db, actor.run_id!),
    async authorize(db, raw, actor) {
      identityOf(actor);
      const turn = await turns.admit(db, actor);
      await turns.assertCleanContext(db, actor, false);
      await of.authorize(db, raw as Input<Id>, turn);
    },
    async authorizeResult(db, raw, actor) {
      await of.named(db, raw as Output<Id>, await turns.admit(db, actor));
    },
    async execute(db, raw, actor, invocation) {
      const turn = await turns.admit(db, actor);
      await turns.assertCleanContext(db, actor, true);
      if (await countSucceededRequests(db, actor, authority(actor), WRITES) >= READER_WRITES_PER_TURN) {
        throw new OperationUnkeptRefusal(429, "reader", `One turn makes at most ${READER_WRITES_PER_TURN} changes to annotations and notes. Continue in the next turn, or tell the person what is left.`, "reader_turn_limit");
      }
      const done = await of.execute(db, raw as Input<Id>, turn, actor.run_id!, invocation);
      await turns.confirm(db, actor);
      return done;
    },
    ...(of.prepare ? { prepare: (raw: unknown, actor: OperationActor) => of.prepare!(raw as Input<Id>, actor) } : {}),
    async releaseGate(audit, { actor, replayed }) {
      if (replayed) await turns.release(audit, actor, id, [], "the answer of this earlier call is not shown again");
    },
  });
  /** An annotation that an answer named, as the person reads it now. */
  const annotationNamed = async (db: Queryable, output: { annotation_id: string }, turn: FileTurn) => { await ownAnnotation(db, turn, output.annotation_id); };
  const target = async (db: Queryable, input: { annotation_id: string }, turn: FileTurn, withNote = false) => {
    assertAlone(turn);
    const versionId = await writableAnnotation(db, turn, input.annotation_id);
    await lockReaderWriteTarget(db, turn.actor, { annotation_id: input.annotation_id }, undefined, withNote ? await new ReaderDocumentNotes(db).bound(turn.actor, "file_version", versionId) : undefined);
    // Asked again of what is held now: it may have been shared, or the document changed, while this waited.
    await writableAnnotation(db, turn, input.annotation_id);
  };

  return [
    query("reader.annotation.list", {
      alone: false,
      async execute(db, input, actor, mayPrepare) {
        const { turn, versionId } = await document(db, actor, input.file_id), of = reads(turn);
        const found = await annotationsForModel(db, config, turn.actor, versionId, input.cursor, of);
        // Only the second look says that something could not be proven, and what was tried in vain is not tried at every read.
        if (found.provable && mayPrepare) throw new OperationPreparationNeeded();
        const shown = (await readableDocuments(db, turn.actor, [{ document_type: "file_version", document_id: versionId }])).values().next().value;
        if (!shown) throw hidden();
        return { file_id: input.file_id, title: shown.title, open_path: shown.open_path, annotations: found.annotations, unproven_count: found.unproven, next_cursor: found.next_cursor };
      },
      async prepare(input, actor) {
        const db = dbPool(config), { turn, versionId } = await document(db, actor, input.file_id);
        await proveForModel(config, turn.actor, versionId, input.cursor, reads(turn));
      },
      annotations: (output) => output.annotations.map((each) => each.annotation_id),
    }),
    command("reader.annotation.add", {
      async authorize(db, input, turn) {
        await assertFileInTurn(db, turn, input.file_id);
        await lockReaderWriteTarget(db, turn.actor, { document_type: "file_version", document_id: await newestReadable(db, turn.actor, input.file_id) });
      },
      async execute(db, input, turn, runId, invocation) {
        if (invocation?.mayPrepare) throw new OperationPreparationNeeded();
        const versionId = await newestReadable(db, turn.actor, input.file_id), found = invocation?.prepared as FoundPlace | undefined;
        // A new version came in between.
        if (found?.versionId !== versionId) throw refuse(409, "document_changed", "The document changed meanwhile. Try again.");
        const anchor = anchorOf(found.place);
        const made = await new PgFileAnnotationRepository(db).create(turn.actor, {
          document_type: "file_version", document_id: versionId, annotation_type: "highlight", anchor, ...(input.color ? { color: input.color } : {}),
          ...(input.comment ? { comment: { body: input.comment } } : {}),
        } satisfies ReaderFileAnnotationCreate, { agent: { runId }, verified: true });
        return { annotation_id: made.id, file_id: input.file_id, page: input.page };
      },
      async prepare(input, actor) {
        const { turn, versionId } = await document(dbPool(config), actor, input.file_id);
        return findPlace(config, turn.actor.spaceId, versionId, input);
      },
      named: annotationNamed,
    }),
    command("reader.annotation.comment", {
      authorize: (db, input, turn) => target(db, input, turn),
      async execute(db, input, turn, runId) {
        const { thread } = await new PgCommentRepository(db).createComment(turn.actor, input.annotation_id, { body: input.comment }, { runId });
        return { annotation_id: input.annotation_id, thread_id: thread.id };
      },
      named: annotationNamed,
    }),
    command("reader.annotation.note", {
      authorize: (db, input, turn) => target(db, input, turn, true),
      async execute(db, input, turn, runId) {
        const { note } = await new ReaderNoteExcerpts(db).add(turn.actor, input.annotation_id, undefined, { runId });
        return { annotation_id: input.annotation_id, note_id: note.id };
      },
      named: annotationNamed,
    }),
    query("reader.note.read", {
      alone: true,
      async execute(db, input, actor, mayPrepare) {
        const { turn, versionId } = await document(db, actor, input.file_id), note = await noteOf(db, turn.actor, versionId);
        if (mayPrepare && (await provableExcerptAnnotations(db, turn.actor, note.id)).length) throw new OperationPreparationNeeded();
        const quotes = await quotesForModel(db, turn.actor, note.id), ids = blockIds(note.doc), blocks = blocksOf(note.doc);
        if (blocks.length > READER_AGENT_LIMITS.note_blocks) throw refuse(422, "note_too_long", `The note has more than ${READER_AGENT_LIMITS.note_blocks} blocks.`);
        return {
          note_id: note.id, revision: note.version,
          blocks: blocks.map((block, position) => {
            const ref = block.type === READING_EXCERPT_NODE ? ReadingExcerptRefSchema.safeParse(block.attrs) : null, quote = ref?.success ? quotes.get(ref.data.excerptId) : undefined;
            return { position, block_id: ids[position] ?? null, kind: String(block.type), quote: !ref ? null : quote
              ? { text: quote.quote_text, annotation_id: quote.annotation_id, page: quote.page_index === null ? null : quote.page_index + 1 } : { text: NOT_SHOWN, annotation_id: null, page: null } };
          }),
        };
      },
      async prepare(input, actor) {
        const db = dbPool(config), { turn, versionId } = await document(db, actor, input.file_id), note = await noteOf(db, turn.actor, versionId);
        const provable = await provableExcerptAnnotations(db, turn.actor, note.id);
        for (const id of new Set(provable.map((each) => each.version_id))) {
          await proveAnnotations(db, config, turn.actor.spaceId, id, provable.filter((each) => each.version_id === id).map((each) => each.annotation_id));
        }
      },
      annotations: (output) => output.blocks.flatMap((block) => block.quote?.annotation_id ?? []),
    }),
    command("reader.note.organise", {
      async authorize(db, input, turn) {
        assertAlone(turn);
        await assertFileInTurn(db, turn, input.file_id);
        const versionId = await newestReadable(db, turn.actor, input.file_id);
        await lockReaderWriteTarget(db, turn.actor, { document_type: "file_version", document_id: versionId }, undefined, await new ReaderDocumentNotes(db).bound(turn.actor, "file_version", versionId));
      },
      async execute(db, input, turn, runId) {
        const note = await noteOf(db, turn.actor, await newestReadable(db, turn.actor, input.file_id)), notes = new PgKnowledgeRepository(db);
        const held = await held409(notes.holdNoteBody(turn.actor, note.id, noteProjectHeld(db, note.id)));
        if (held.version !== input.revision) throw refuse(409, "note_changed", "The note changed since it was read. Read it again.", { revision: held.version });
        const doc = { ...held.doc, content: arranged(blocksOf(held.doc), input.order) };
        // A heading is the model's own text, so the note takes over the Sources of the Notes this conversation read.
        if (input.order.some((entry) => "heading" in entry)) await inheritConversationNotes(db, turn.actor.spaceId, turn.actor.userId, runId, note.id, config);
        return { note_id: note.id, revision: await notes.writeHeldNote(turn.actor, note.id, held.version, doc, { runId }) };
      },
      async named(db, output, turn) {
        await new PgKnowledgeRepository(db).requireNoteWriteReach(turn.actor, output.note_id);
      },
    }),
  ];
}
