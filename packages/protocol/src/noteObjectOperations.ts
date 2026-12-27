import { z } from 'zod';
import { AgentNoteMetadataInput } from './noteMetadata.js';
const id = z.string().trim().min(1).max(36),
  nullable = id.nullable(),
  obj = z.record(z.unknown());
const content = {
  title: z.string().optional(),
  excerpt: z.string().nullable().optional(),
  plain_text: z.string().nullable().optional(),
  content_json: obj.nullable().optional(),
  content_format: z.enum(['markdown', 'plain', 'prosemirror_json']).optional(),
  content_schema_version: z.number().int().positive().optional(),
  primary_project_id: nullable.optional(),
  collection_id: nullable.optional()
};
export const NoteDraftSchema = z.object({
  ...content,
  title: z.string().trim().min(1),
  visibility: z.enum(['private', 'space_shared']).optional(),
  status: z.literal('active').optional(),
  created_from_activity_id: nullable.optional(),
  note_type_id: id.optional(),
  template_id: id.optional(),
  /** Makes it the home of the folder or Project it is created in. */
  folder_home: z.literal(true).optional()
}).strict();
export const NoteEditSchema = z.object({
  ...content,
  metadata: AgentNoteMetadataInput.optional(),
  paragraph: z.object({
    block_id: z.string().min(1).max(256).optional(),
    position: z.enum(["before","after"]).optional(),
    before: z.string().max(1200).optional(),
    after: z.string().trim().min(1).max(1200).optional(),
    cite_note_id: id.optional(),
  }).strict().refine(p => p.position ? !!p.block_id && p.after !== undefined
    : p.before !== undefined && (p.block_id || !p.before) &&
      (p.after !== undefined || (!!p.cite_note_id && !!p.before))).optional(),
  status: z.enum(['active', 'archived', 'deleted']).optional(),
  project_role: z.string().nullable().optional(),
  display_mode: z.enum(['document', 'outline']).nullable().optional(),
  expect_version: z.number().int().positive().nullable().optional()
}).strict();
export const CollectionDraftSchema = z.object({
  id: id.optional(),
  name: z.string().trim().min(1),
  parent_id: nullable.optional(),
  sort_order: z.number().int().nullable().optional(),
  /** Turns this Note into the folder: it moves in from the parent and becomes the folder's home. */
  home_note_id: id.optional()
}).strict();
export const CollectionEditSchema = CollectionDraftSchema.omit({
  id: true, home_note_id: true
}).partial().extend({
  is_hidden: z.boolean().optional()
}).strict();
const folderRevision = z.string().datetime().optional();
const receipt = z.object({
  id,
  space_id: id,
  project_ids: z.array(id)
}).strict();
export const NoteObjectReceiptSchema = receipt.extend({
  version: z.number().int().positive()
}).strict();
export const CollectionReceiptSchema = receipt.extend({
  deleted: z.boolean(),
  updated_at: folderRevision
}).strict();
const order = z.number().int().min(0);
export const NoteTreeSchema = z.discriminatedUnion('kind', [z.object({
  kind: z.literal('notes'),
  updates: z.array(z.object({
    note_id: id,
    from_collection_id: id,
    collection_id: id,
    sort_order: order
  }).strict()).min(1).max(500)
}).strict(), z.object({
  kind: z.literal('collections'),
  updates: z.array(z.object({
    id,
    parent_id: nullable,
    sort_order: order
  }).strict()).min(1).max(500)
}).strict()]);
export const NOTE_OBJECT_SCHEMAS = {
  'knowledge.note.create': {
    input: NoteDraftSchema,
    output: NoteObjectReceiptSchema
  },
  'knowledge.note.update': {
    input: z.object({
      note_id: id,
      changes: NoteEditSchema
    }).strict(),
    output: NoteObjectReceiptSchema.extend({
      /**
       * Present when the update wrote a body. True: at `version` the Note holds exactly the body that was sent,
       * so its sender need not read it back. False: the server changed it (block ids added, embedded copies taken
       * out). A replay answers as the first call did, whatever the Note holds now: compare `version` before use.
       */
      stored_as_submitted: z.boolean().optional()
    }).strict()
  },
  'knowledge.collection.create': {
    input: CollectionDraftSchema,
    output: CollectionReceiptSchema
  },
  'knowledge.collection.update': {
    input: z.object({
      collection_id: id,
      changes: CollectionEditSchema,
      expect_updated_at: folderRevision
    }).strict(),
    output: CollectionReceiptSchema
  },
  'knowledge.collection.delete': {
    input: z.object({
      collection_id: id,
      /** Moves the folder's Notes up to its parent, which takes back turning a Note into a folder. */
      keep_notes: z.literal(true).optional(),
      expect_updated_at: folderRevision
    }).strict(),
    output: CollectionReceiptSchema.extend({
      reparented: z.array(z.object({ id, before: z.string().datetime(), after: z.string().datetime() }).strict()).optional()
    })
  },
  'knowledge.collection.ensure_project': {
    input: z.object({
      project_id: id
    }).strict(),
    output: CollectionReceiptSchema
  },
  'knowledge.note.placement.add': {
    input: z.object({
      note_id: id,
      collection_id: id,
      share_with_project: z.boolean().default(false)
    }).strict(),
    output: NoteObjectReceiptSchema
  },
  'knowledge.note.placement.remove': {
    input: z.object({
      note_id: id,
      collection_id: id
    }).strict(),
    output: NoteObjectReceiptSchema
  },
  'knowledge.note.share.revoke': {
    input: z.object({
      note_id: id,
      project_id: id
    }).strict(),
    output: NoteObjectReceiptSchema
  },
  'knowledge.note.tree.reorder': {
    input: NoteTreeSchema,
    output: z.object({
      kind: z.enum(['notes', 'collections']),
      updated: z.number().int().nonnegative()
    }).strict()
  }
} as const;

export const NOTE_OBJECT_TITLES:Record<keyof typeof NOTE_OBJECT_SCHEMAS,string>={
 'knowledge.note.create':'Create a working Note','knowledge.note.update':'Edit one plain paragraph. Supply changes.expect_version and changes.paragraph. For replacement, send block_id, exact before (empty for blank, omit trailing citation arrows), and after. Omit block_id only for an empty document with no blocks. For insertion, send block_id, position (before or after), and after. Omit before when inserting beside a long anchor. Each supplied before and after is limited to 1,200 characters. Existing citations survive replacement. Supply cite_note_id from a second note read this turn, omitting after for link only. Alternatively edit one property, tag or to-do with changes.metadata. Read notes.get with include_metadata, use the property revision as expected (zero when unset), and get to-do block IDs from the body. Changes to types, templates and Agent access are person-only. Reread on conflict. Major edits need the person.',
 'knowledge.collection.create':'Create a Note folder','knowledge.collection.update':'Edit a Note folder','knowledge.collection.delete':'Delete a Note folder','knowledge.collection.ensure_project':'Open the Project Notes folder',
 'knowledge.note.placement.add':'Add a Note placement','knowledge.note.placement.remove':'Remove a Note placement','knowledge.note.share.revoke':'Revoke a Note Project share','knowledge.note.tree.reorder':'Reorder the Notes tree'
};

/** Working changes confined to the current Run's Project. */
export const PROJECT_NOTE_AGENT_ACTIONS = [
  'knowledge.note.create',
  'knowledge.note.update',
  'knowledge.collection.create',
  'knowledge.collection.update',
  'knowledge.note.tree.reorder',
] as const;

export function isProjectNoteAgentAction(id: string): boolean {
  return PROJECT_NOTE_AGENT_ACTIONS.some(action => action === id);
}
