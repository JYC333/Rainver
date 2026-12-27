import { lockReaderDocumentClosure, type ReaderReleaseRef } from './provenance.js';
import { assertDocumentReadable } from "./documentAccess.js";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { lockingTransaction, type GateClosure } from '../files/index.js';
import { HttpError, type Queryable, type SpaceUserIdentity } from '../routeUtils/common.js';
import { lockDocumentVersion } from './documentVersionLock.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { canShareAnnotations, holdFileVersion, readableFileVersion } from './fileVersions.js';
import { registerContentPolicyGuard, type ContentPolicyGuard } from "../access/contentPolicyGuards.js";
import { OperationRefusal } from "../systemActions/operations/errors.js";

/** A Note that the same write changes. */
export interface NoteRef { note_id: string; note_space_id: string }

/** What each transaction holds: its documents, and the Project whose authority was locked for each Note, or null for one of no Project. */
const documentsHeld = new WeakMap<object, Set<string>>(), notesHeld = new WeakMap<object, Map<string, string | null>>();
const documentName = (spaceId: string, type: string, id: string) => `${spaceId}:${type}:${id}`;

/** Whether this transaction holds the document, so that what the gates say of it stays true until the write commits. */
export const holdsDocument = (db: Queryable, spaceId: string, type: string, id: string): boolean =>
  documentsHeld.get(lockingTransaction(db))?.has(documentName(spaceId, type, id)) ?? false;

/** The Project that was locked for this Note ahead of the document. A Note that is in another one by now is a conflict: Projects come before files. */
export const noteProjectHeld = (db: Queryable, noteId: string): { project_id: string | null } =>
  ({ project_id: notesHeld.get(lockingTransaction(db))?.get(noteId) ?? null });

const NOTHING_ELSE: GateClosure = { refs: [], projects: [], folders: [], beforeContent: async () => undefined, afterContent: async () => undefined };

/** Discovery is not authorization. Hold the document (one version of a PDF, or a text with its retained Source body),
 * consent/audience and annotation until the canonical writer commits. A changed
 * target after waiting is a conflict, never permission to follow another root
 * nor to lock a second time: the next request takes every lock in order.
 * The Project of a `note` that the write changes too is locked ahead of the
 * document, in one phase with the document's own Projects. In another Space it
 * goes along as `elsewhere`, so that both Spaces are locked in the order of
 * every release across Spaces (`lockSourceRetrievalReleaseBatch`), whichever of
 * them the Note is in. The Note itself comes afterwards (`noteProjectHeld`). */
export async function lockReaderWriteTarget(db: Queryable, identity: SpaceUserIdentity, input: {
  document_type?: unknown; document_id?: unknown; annotation_id?: string; comment_id?: string; thread_id?: string;
}, together?: () => Promise<GateClosure>, note?: NoteRef | null): Promise<void> {
  registerAnnotationPolicyGuard();
  const project = note ? (await db.query<{ primary_project_id: string | null }>(
    "SELECT primary_project_id FROM space_objects WHERE space_id=$1 AND id=$2", [note.note_space_id, note.note_id])).rows[0]?.primary_project_id ?? null : null;
  const here = note?.note_space_id === identity.spaceId;
  const beside = project && here ? [project] : [], elsewhere = note && !here ? [{ spaceId: note.note_space_id, projects: project ? [project] : [] }] : [];
  const holdsNote = () => {
    if (!note) return;
    const transaction = lockingTransaction(db);
    notesHeld.set(transaction, (notesHeld.get(transaction) ?? new Map<string, string | null>()).set(note.note_id, project));
  };
  /** Runs only when the version's locks are taken now, so a Note is never said to be held after a version that was there before. */
  const ahead = !together && !note ? undefined : async (): Promise<GateClosure> => {
    const closure = await together?.() ?? NOTHING_ELSE;
    holdsNote();
    return { ...closure, projects: [...closure.projects, ...beside], elsewhere: [...closure.elsewhere ?? [], ...elsewhere] };
  };
  const discover = async () => {
    let annotation = input.annotation_id;
    let thread = input.thread_id;
    if (input.comment_id) thread = (await db.query<{thread_id:string}>('SELECT thread_id FROM reader_comments WHERE space_id=$1 AND id=$2', [identity.spaceId,input.comment_id])).rows[0]?.thread_id;
    if (thread) annotation = (await db.query<{annotation_id:string}>('SELECT annotation_id FROM reader_comment_threads WHERE space_id=$1 AND id=$2', [identity.spaceId,thread])).rows[0]?.annotation_id;
    const target = annotation ? (await db.query<{document_type:string;document_id:string}>('SELECT document_type,document_id FROM reader_annotations WHERE space_id=$1 AND id=$2',[identity.spaceId,annotation])).rows[0] : { document_type: input.document_type, document_id: input.document_id };
    if (!target || typeof target.document_type !== 'string' || typeof target.document_id !== 'string') throw new HttpError(404,'Document not found');
    if ((input.comment_id || input.thread_id || input.annotation_id) && !annotation) throw new HttpError(404,'Annotation not found');
    const type = target.document_type, id = target.document_id;
    let project: string | null = null;
    if (type === 'research_report') project = (await db.query<{project_id:string}>('SELECT project_id FROM project_research_reports WHERE space_id=$1 AND id=$2',[identity.spaceId,id])).rows[0]?.project_id ?? null;
    const refs: ReaderReleaseRef[] = [];
    if (type === 'source_item' || type === 'source_snapshot') {
      refs.push({object_type:type,object_id:id});
      // Pin every retained body the current resolver might choose, not just
      // the item's preferred pointer. The rediscovery detects a new fallback.
      if (type === 'source_item') {
        const item = (await db.query<{extracted_artifact_id:string|null}>('SELECT extracted_artifact_id FROM source_items WHERE space_id=$1 AND id=$2',[identity.spaceId,id])).rows[0];
        if (item?.extracted_artifact_id) refs.push({object_type:'artifact',object_id:item.extracted_artifact_id});
        const snapshots = (await db.query<{id:string;artifact_id:string|null}>("SELECT id,artifact_id FROM source_snapshots WHERE space_id=$1 AND source_item_id=$2 AND snapshot_type='extracted' ORDER BY id",[identity.spaceId,id])).rows;
        for (const snapshot of snapshots) { refs.push({object_type:'source_snapshot',object_id:snapshot.id}); if (snapshot.artifact_id) refs.push({object_type:'artifact',object_id:snapshot.artifact_id}); }
      } else {
        const snapshot = (await db.query<{artifact_id:string|null}>('SELECT artifact_id FROM source_snapshots WHERE space_id=$1 AND id=$2',[identity.spaceId,id])).rows[0];
        if (snapshot?.artifact_id) refs.push({object_type:'artifact',object_id:snapshot.artifact_id});
      }
    } else if (type === 'research_notebook') refs.push({object_type:'space_object',object_id:id});
    else if (type !== 'research_report' && type !== 'file_version') throw new HttpError(400,'Unsupported document type');
    return {type,id,project,annotation:annotation??null,thread:thread??null,refs};
  };
  const before = await discover();
  // Its answer is the document gate too, with the version, its places and what their gates consult held.
  if (before.type === 'file_version') await holdFileVersion(db,identity,before.id,ahead);
  else {
    await lockReaderDocumentClosure(db,identity,before.refs,before.type==='research_report'?[before.id]:[],beside,elsewhere);
    holdsNote();
    await lockDocumentVersion(db,identity.spaceId,before.type,before.id);
  }
  if (before.annotation) {
    await db.query('SELECT id FROM reader_annotations WHERE space_id=$1 AND id=$2 FOR UPDATE',[identity.spaceId,before.annotation]);
    await db.query("SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type='reader_annotation' AND resource_id=$2 ORDER BY id FOR SHARE",[identity.spaceId,before.annotation]);
  }
  if (before.thread) await db.query('SELECT id FROM reader_comment_threads WHERE space_id=$1 AND id=$2 FOR UPDATE',[identity.spaceId,before.thread]);
  if (input.comment_id) await db.query('SELECT id FROM reader_comments WHERE space_id=$1 AND id=$2 FOR UPDATE',[identity.spaceId,input.comment_id]);
  // Also a new body that was committed while this waited: it can bring a Project, which has to be locked before all that is held by now.
  if (canonical(before) !== canonical(await discover())) throw new HttpError(409,'Reader target changed; read again');
  if (before.type !== 'file_version') await assertDocumentReadable(db,identity,before.type,before.id);
  if (before.annotation) {
    // An archived annotation has no readable body for anyone, but its author
    // may still restore it (the Reader's Undo); the canonical writer enforces
    // authorship and the document gate above. Everyone else needs `full` now.
    const own = (await db.query("SELECT id FROM reader_annotations WHERE space_id=$1 AND id=$2 AND created_by_user_id=$3 AND status='archived'",[identity.spaceId,before.annotation,identity.userId])).rows.length > 0;
    if (!own && await contentRowDecision(db,identity, 'reader_annotation',before.annotation,{includeOversight:false}) !== 'full') throw new HttpError(404,'Annotation not found');
  }
  const transaction = lockingTransaction(db);
  documentsHeld.set(transaction, (documentsHeld.get(transaction) ?? new Set<string>()).add(documentName(identity.spaceId,before.type,before.id)));
}

/*
 * Who reads an annotation of a PDF, and who decides that: a reader of its
 * version, and its author alone. It is private, or shared with the Project of
 * its file. Annotations of texts have no rule here.
 */

interface CoveredRow { version_id: string; author: string; project_id: string | null }

const covered = async (db: Queryable, spaceId: string, id: string) => (await db.query<CoveredRow>(
  "SELECT file_version_id AS version_id, created_by_user_id AS author, project_id FROM reader_annotations WHERE space_id = $1 AND id = $2 AND file_version_id IS NOT NULL",
  [spaceId, id])).rows[0] ?? null;

async function reads(db: Queryable, identity: SpaceUserIdentity, row: CoveredRow): Promise<boolean> {
  try { await readableFileVersion(db, identity, row.version_id); return true; }
  catch (error) { if (error instanceof HttpError && error.statusCode === 404) return false; throw error; }
}

function refused(message: string): never {
  throw new HttpError(422, message, { detail: message, code: "annotation_sharing_not_allowed" });
}

const guard: ContentPolicyGuard = {
  resourceType: "reader_annotation",
  // The actions of `agentReading.ts`.
  releasedBy: ["reader.annotation.list", "reader.note.read"],
  async readable(db, identity, id) {
    const row = await covered(db, identity.spaceId, id);
    return !row || reads(db, identity, row);
  },
  async manageable(db, identity, id) {
    const row = await covered(db, identity.spaceId, id);
    return !row || row.author === identity.userId && await reads(db, identity, row);
  },
  async lockForUpdate(tx, identity, id, together) {
    const row = await covered(tx, identity.spaceId, id);
    if (!row) return false;
    if (row.author !== identity.userId) throw new HttpError(404, "Content not found");
    await lockReaderWriteTarget(tx, identity, { annotation_id: id }, together);
    return true;
  },
  async checkUpdate(tx, identity, id, update) {
    const row = await covered(tx, identity.spaceId, id);
    if (!row) return;
    if (update.visibility !== "private" && update.visibility !== "space_shared" || update.access_level !== "full" || update.grants.length) {
      refused("An annotation in a PDF is private or shared with its Project");
    }
    if (update.project_id !== row.project_id) refused("An annotation in a PDF stays in the Project of its file");
    if (update.visibility === "space_shared" && !canShareAnnotations(await readableFileVersion(tx, identity, row.version_id))) {
      refused("Only annotations in a PDF that its Project can read may be shared");
    }
  },
};

/** Once per process is enough. The Reader's own entrances ask for it too, so that none depends on what else has started. */
export const registerAnnotationPolicyGuard = (): void => registerContentPolicyGuard("reader", guard);

export const bookmarkCommentRefused = () =>
  new OperationRefusal(422, "reader", "A bookmark in a PDF has no comments", { code: "bookmark_comment_unsupported" });
