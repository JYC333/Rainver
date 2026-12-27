import { holdAgentNotePrivacy } from "../access/noteAgentPrivacy.js";
import { changeNoteMetadata } from "./noteMetadata.js";
import { HttpError } from "../routeUtils/common.js";
import { isDeepStrictEqual } from 'node:util';
import type { ServerConfig } from '../../config.js';
import {lockNoteAudienceRows, noteAudience} from '../agents/conversationNotes.js';
import {personalContextHoldsOtherSpaces} from '../agents/personalModelSources.js';
import {liveNoteGrant, requirePrivateNote} from '../agents/noteGrant.js';
import {inheritConversationNotes, writeParagraph, requireNoteRead} from './noteParagraph.js';
import {markdownToPm} from './noteDocument.js';
import { contentRowDecision } from "../access/contentRowAccess.js";
import type { Queryable, SpaceUserIdentity } from '../routeUtils/common.js';
import {NoteObjectError} from './noteObjectErrors.js';
import { assertWritableSpaceObject } from './knowledgeWriteAccess.js';
import { NOTE_OBJECT_SCHEMAS, isProjectNoteAgentAction, type OperationActor, type RegisteredSystemActionDefinition } from '@rainver/protocol';
import type { OperationRegistration } from '../systemActions/operations/types.js';
import { hidden, OperationError } from '../systemActions/operations/errors.js';
import { PgKnowledgeRepository } from './repository.js';
import { admitNoteMutation, discoverNoteCreationParent, discoverNoteMutation } from './noteObjectAdmission.js';
import { assertProjectReadable, assertProjectWriterForMutation } from '../projects/access.js';
import { noteObjectFailure } from './noteObjectErrors.js';
import { projectOwningCollection } from './noteProjectFolders.js';
import { listSpaceObjectProjectShares } from './spaceObjectProjectShares.js';
import { parseNotesTreeReorder, persistNotesTreeReorder } from './notesTreeReorder.js';
const person = (a: OperationActor) => ({
  spaceId: a.space_id,
  userId: a.on_behalf_of_user_id!
});
// Discovered blockers are current decision help, never durable failure receipts.
// Keep the same safe metadata for visible Notes; do not expose even a count if
// any blocker candidate is unreadable. Plain OperationError forces full rollback.
async function throwCurrentBlocker(db: Queryable, p: SpaceUserIdentity, error: unknown, notes: readonly string[]): Promise<never> {
  if (error instanceof NoteObjectError && (error.responseBody as {code?: string})?.code === 'note_owning_entry_required') {
    for (const note of notes) if (await contentRowDecision(db, p, 'space_object', note, {includeOversight: false}) === 'deny') throw hidden();
    const refusal = noteObjectFailure(error)!;
    const fresh = new OperationError(refusal.code, refusal.httpStatus, false, 'knowledge');
    fresh.body = refusal.body.bind(refusal);
    throw fresh;
  }
  throw error;
}
export function noteObjectRegistrations(defs: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig): OperationRegistration[] {
  return Object.keys(NOTE_OBJECT_SCHEMAS).map(id => ({
    definition: defs.get(id)!,
    ...(id === 'knowledge.note.create' ? {
      userContentCreation: true as const
    } : {}),
    successStatus: id.endsWith('.create') || id.endsWith('.add') ? 201 : 200,
    async resolve(db, raw, actor) {
      const input = raw as Record<string, any>;
      let project: string | null = null;
      if (id === 'knowledge.note.create') project = input.collection_id ? await discoverNoteCreationParent(db, person(actor), input.collection_id) : input.primary_project_id ?? null;
      if (actor.principal.kind === 'agent' && (actor.effective_origin !== 'manual' || input.note_type_id || input.template_id ||
          // What a folder opens with, and turning a Note into one, is the person's to decide.
          input.folder_home || input.home_note_id || input.keep_notes)) throw hidden();
      if (actor.principal.kind === 'agent' && id === 'knowledge.note.create' && !input.collection_id && !project) {
        project = (await db.query<{project_id: string | null}>(
          'SELECT project_id FROM runs WHERE space_id=$1 AND id=$2', [actor.space_id, actor.run_id]
        )).rows[0]?.project_id ?? null;
      }
      const admissionInput = id === 'knowledge.note.create' ? {...input, primary_project_id: project} : input;
      return {
        authority: id === 'knowledge.note.create' ? project ? `project:${project}` : `space:${actor.space_id}` : input.note_id ? `note:${input.note_id}` : `note_collections:${actor.space_id}`,
        targets: id === 'knowledge.note.create' ? {
          project_id: project,
          collection_id: input.collection_id ?? null
        } : {
          note_id: input.note_id ?? null,
          collection_id: input.collection_id ?? null
        },
        resourceType: 'note',
        resourceId: input.note_id ?? null,
        project,
        byPerson: actor.principal.kind !== 'agent',
        admission: await discoverNoteMutation(db, person(actor), id, admissionInput)
      };
    },
    normalizeInput(raw, scope) {
      const input = raw as Record<string, any>;
      if (id === 'knowledge.note.create') return {
        ...input,
        collection_id:input.collection_id??null,created_from_activity_id:input.created_from_activity_id??null,primary_project_id: (scope as typeof scope & {
          project: string | null;
        }).project,
        // A Project Note is shared unless a person asked to keep it theirs. An Agent's is never kept from the Project.
        visibility: (scope as typeof scope & {
          project: string | null;
        }).project && !(input.visibility === 'private' && (scope as typeof scope & { byPerson: boolean }).byPerson) ? 'space_shared' : 'private'
      };
      if (id === 'knowledge.collection.create') return {
        ...input,
        parent_id: input.parent_id ?? null,
        sort_order: input.sort_order ?? null
      };
      if (id === 'knowledge.note.update' && Object.hasOwn(input.changes, 'content_json')) return {
        ...input,
        changes: {
          ...input.changes,
          expect_version: input.changes.expect_version ?? null
        }
      };
      return input;
    },
    async authorize(db, raw, actor, scope) {
      const input = raw as Record<string, any>;
      if (id === 'knowledge.collection.ensure_project' && (await db.query('SELECT id FROM note_collections WHERE space_id=$1 AND project_id=$2', [actor.space_id, input.project_id])).rows.length) {
        await assertProjectReadable(db, actor.space_id, input.project_id, actor.on_behalf_of_user_id!);
        return;
      }
      if (id === 'knowledge.note.create' && input.collection_id && (await discoverNoteCreationParent(db, person(actor), input.collection_id)) !== input.primary_project_id) throw new OperationError('operation_conflict', 409);
      const run = actor.principal.kind === 'agent'
        ? (await db.query<{id:string; space_id:string; project_id:string|null; session_id:string|null; model_override_json:unknown}>(
          'SELECT id, space_id, project_id, session_id, model_override_json FROM runs WHERE space_id=$1 AND id=$2', [actor.space_id, actor.run_id]
        )).rows[0]
        : undefined;
      // A derived Note write rechecks its input Notes. Hold the Session before
      // admission locks the target Note, in the same order as model release.
      if (run?.session_id && (id === 'knowledge.note.create' || id === 'knowledge.note.update')) {
        await lockNoteAudienceRows(db,run);
        await db.query('SELECT id FROM sessions WHERE id=$1 AND space_id=$2 FOR SHARE', [run.session_id,run.space_id]);
      }
      const admission = await admitNoteMutation(db, person(actor), id, input, (scope as typeof scope & {
        admission: unknown;
      }).admission);
      if (input.changes?.paragraph && (!input.changes.expect_version ||
        Object.keys(input.changes).some(k => !['paragraph','expect_version'].includes(k)) || actor.principal.kind !== 'agent')) throw hidden();
      if (input.changes?.metadata && Object.keys(input.changes).some(key => key !== "metadata")) {
        throw new NoteObjectError(422, "Edit metadata separately from the Note body");
      }
      if (actor.principal.kind !== 'agent') return;
      if (!isProjectNoteAgentAction(id) || actor.effective_origin !== 'manual') throw hidden();
      if (!run || await personalContextHoldsOtherSpaces(db,run)) throw hidden();
      const project = run.project_id;
      if (id === 'knowledge.note.update' && !await holdAgentNotePrivacy(db, actor.space_id, input.note_id, actor.run_id!, true)) throw hidden();
      if (id === 'knowledge.note.update' && !input.changes.paragraph && !input.changes.metadata &&
        Object.keys(input.changes).some(k => k !== 'title')) throw hidden();
      const citation = input.changes?.paragraph?.cite_note_id;
      if (input.changes?.paragraph) {
        if (citation === input.note_id) throw hidden();
        for (const note of [input.note_id, citation].filter(Boolean)) {
          await requireNoteRead(db,actor.space_id,person(actor).userId,actor.run_id!,note,note === input.note_id ? input.changes.expect_version : undefined);
          if (await contentRowDecision(db, person(actor), 'space_object', note, {includeOversight:false}) !== 'full') throw hidden();
          if (project) await noteAudience(db, run!, person(actor).userId, {
            kind:'entry', space_id:actor.space_id, read:'notes.get', params:{noteId:note}, query:{}
          });
        }
      }
      if (input.changes?.metadata) {
        const user = person(actor).userId;
        await requireNoteRead(db, actor.space_id, user, actor.run_id!, input.note_id);
        const change = input.changes.metadata;
        if (change.action === 'property' && typeof change.value === 'string' && (change.definition?.kind === 'note' ||
            (await db.query(`SELECT 1 FROM notes n LEFT JOIN note_types ty ON ty.space_id=n.space_id AND ty.id=n.note_type_id
                WHERE n.space_id=$1 AND n.object_id=$2 AND (n.property_values->$3::text->'definition'->>'kind'='note'
                  OR EXISTS (SELECT 1 FROM jsonb_array_elements(ty.properties) prop WHERE prop->>'id'=$3 AND prop->>'kind'='note'))`,
              [actor.space_id, input.note_id, change.property_id])).rows.length)) {
          await requireNoteRead(db, actor.space_id, user, actor.run_id!, change.value);
        }
        if (project) await noteAudience(db, run, user, { kind:'entry', space_id:actor.space_id, read:'notes.get', params:{noteId:input.note_id}, query:{} });
      }
      if (!project) {
        const user = person(actor).userId;
        const grant = await liveNoteGrant(db,actor.space_id,user,actor.run_id!,true);
        if (admission.projects.length || !['knowledge.note.create','knowledge.note.update','knowledge.collection.create'].includes(id)) throw hidden();
        if (id === 'knowledge.note.update') {
          if (!input.changes.paragraph && !input.changes.metadata) throw hidden();
          await requirePrivateNote(db,actor.space_id,user,input.note_id,grant);
          if (citation) await requirePrivateNote(db,actor.space_id,user,citation,grant);
          if ((await listSpaceObjectProjectShares(db,actor.space_id,input.note_id)).length) throw hidden();
        } else {
          const folder = input.collection_id ?? input.parent_id;
          if (input.id || input.created_from_activity_id || input.primary_project_id || input.content_json ||
              (grant.folder_id && grant.folder_id !== folder) || (folder && await projectOwningCollection(db,actor.space_id,folder))) throw hidden();
        }
        return;
      }
      if (admission.projects.some(other => other !== project)) throw hidden();
      await assertProjectWriterForMutation(db, actor.space_id, project, person(actor).userId);
      const changes = input.changes ?? input;
      if (id === 'knowledge.note.create' && (input.primary_project_id !== project || input.created_from_activity_id)) throw hidden();
      if (id === 'knowledge.note.update' &&
          ['primary_project_id', 'collection_id', 'project_role', 'status'].some(key => Object.hasOwn(changes, key))) throw hidden();
      if (id === 'knowledge.collection.create' && (!input.parent_id || input.id)) throw hidden();
      if (id === 'knowledge.collection.update' && (Object.hasOwn(changes, 'parent_id') || Object.hasOwn(changes, 'is_hidden'))) throw hidden();
      if (id === 'knowledge.note.tree.reorder' && input.kind !== 'notes') throw hidden();
      const addressedFolders: string[] = id === 'knowledge.note.tree.reorder'
        ? input.updates.flatMap((row: {from_collection_id: string; collection_id: string}) => [row.from_collection_id, row.collection_id])
        : [input.collection_id ?? input.parent_id].filter(Boolean);
      for (const folder of new Set(addressedFolders)) {
        if (await projectOwningCollection(db, actor.space_id, folder) !== project) throw hidden();
      }
      for (const note of admission.noteRows) {
        if (note.primary_project_id !== project) throw hidden();
        if ((await listSpaceObjectProjectShares(db, actor.space_id, note.id)).some(share => share.project_id !== project)) throw hidden();
      }
    },
    async authorizeResult(db, raw, actor) {
      const output = raw as {
        id?: string;
        space_id?: string;
        project_ids?: string[];
      };
      if (!output.id) return;
      if (output.space_id !== actor.space_id) throw hidden();
      for (const project of output.project_ids ?? []) await (id === 'knowledge.collection.ensure_project' ? assertProjectReadable : assertProjectWriterForMutation)(db, actor.space_id, project, actor.on_behalf_of_user_id!);
      if (id.startsWith('knowledge.note.') && !id.endsWith('reorder')) {
        await assertWritableSpaceObject(db, person(actor), output.id, 'Note not found');
      }
    },
    async execute(db, raw, actor) {
      const input = raw as Record<string, any>,
        p = person(actor),
        repo = new PgKnowledgeRepository(db);
      if (id === 'knowledge.note.tree.reorder') {
        try { return await persistNotesTreeReorder(db, p, parseNotesTreeReorder(input)); }
        catch (error) { return throwCurrentBlocker(db, p, error, input.kind === 'notes' ? input.updates.map((row: {note_id: string}) => row.note_id) : []); }
      }
      let out: Record<string, unknown>, storedAsSubmitted: boolean | undefined;
      switch (id) {
        case 'knowledge.note.create':
          out = actor.principal.kind === 'agent'
            ? await repo.createNote(p, {...input, ...(!input.content_json && input.plain_text && {
              content_json: markdownToPm(input.plain_text), content_format: 'prosemirror_json'
            })}, actor.run_id!)
            : await repo.createNote(p, input);
          break;
        case 'knowledge.note.update':
          if (input.changes.metadata) {
            try {
              await changeNoteMetadata(db, p, input.note_id, input.changes.metadata, actor.run_id ?? undefined);
            } catch (failure) {
              if (failure instanceof HttpError) {
                if (failure.statusCode === 404 || failure.statusCode === 403) throw hidden();
                if (failure.statusCode === 409 || failure.statusCode === 422) throw new NoteObjectError(failure.statusCode, failure.message);
              }
              throw failure;
            }
            out = (await repo.getNote(p, input.note_id, { editor: 'project', withoutBody: true, logRead: false }))!;
          } else if (input.changes.paragraph) {
            out = await writeParagraph(db,p.spaceId,input.note_id,actor.run_id!,input.changes.expect_version,input.changes.paragraph);
          } else {
            const { stored, ...updated } = await repo.updateNote(p, input.note_id, input.changes);
            out = updated;
            // Compared with the row the write returned, so also what the database itself makes of a value counts.
            if (stored) storedAsSubmitted = isDeepStrictEqual(stored.content_json, input.changes.content_json)
              && (typeof input.changes.plain_text !== 'string' || stored.plain_text === input.changes.plain_text);
          }
          break;
        case 'knowledge.note.placement.add':
          out = await repo.addNotePlacement(p, input.note_id, input.collection_id, input.share_with_project);
          break;
        case 'knowledge.note.placement.remove':
          out = await repo.removeNotePlacement(p, input.note_id, input.collection_id);
          break;
        case 'knowledge.note.share.revoke':
          out = await repo.revokeNoteProjectShare(p, input.note_id, input.project_id);
          break;
        case 'knowledge.collection.create':
          out = await repo.createNoteCollection(p, input);
          break;
        case 'knowledge.collection.update':
          out = await repo.updateNoteCollection(p, input.collection_id, input.changes, input.expect_updated_at);
          break;
        case 'knowledge.collection.ensure_project':
          out = await repo.ensureProjectNotesCollection(p, input.project_id);
          break;
        case 'knowledge.collection.delete':
          {
            const scope = await import('./noteObjectAdmission.js').then(m => m.discoverNoteMutation(db, p, id, input));
            let reparented;
            try { reparented = await repo.deleteNoteCollection(p, input.collection_id, input.expect_updated_at, input.keep_notes); }
            catch(error){ await throwCurrentBlocker(db, p, error, scope.notes); }
            return {
              id: input.collection_id,
              space_id: p.spaceId,
              project_ids: scope.projects,
              deleted: true,
              reparented
            };
          }
        default:
          throw new OperationError('operation_internal_error', 500);
      }
      if (actor.principal.kind === 'agent' && (id === 'knowledge.note.create' || id === 'knowledge.note.update')) {
        await inheritConversationNotes(db,p.spaceId,p.userId,actor.run_id!,String(out.id),config);
      }
      return {
        id: out.id,
        space_id: out.space_id,
        project_ids: id.startsWith('knowledge.collection.') && out.project_id ? [out.project_id] : [],
        ...(id.startsWith('knowledge.collection.') ? {
          deleted: false,
          updated_at: out.updated_at
        } : {
          version: out.version,
          ...(storedAsSubmitted !== undefined && { stored_as_submitted: storedAsSubmitted })
        })
      };
    },
    classifyError(error){
      const pg=error as {code?:string;constraint?:string};
      if(id==='knowledge.collection.create'&&pg?.code==='23505'&&pg.constraint==='note_collections_pkey')return noteObjectFailure(new NoteObjectError(409,'Collection id already exists'));
      return noteObjectFailure(error);
    }
  }));
}
