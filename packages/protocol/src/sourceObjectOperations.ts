import {z} from 'zod';
/** Ordinary Source item / extracted-evidence object commands and human Note
 * links. Receipts carry identity only; content stays behind the canonical
 * authorized readers, so a replay never returns an older body. */
const id=z.string().trim().min(1).max(64);
const meta=z.record(z.unknown());
const url=z.string().trim().min(1).max(4000).refine(value=>{try{new URL(value);return true;}catch{return false;}},{message:'url must be a valid URL'});
const evidenceStatus=z.enum(['candidate','active','rejected','archived']);
/** Placement follows the connection when one is named; otherwise the access
 * owner places the item (Project when given, else the caller's Personal Space).
 * With a connection, project_id must name the connection's own Project, or,
 * for a connection without one, a Project the caller writes. `visibility`
 * applies to an item a person adds to a Project without a connection, which
 * is shared with the Project unless it says private. */
export const SourceItemSaveUrlInputSchema=z.object({url,title:z.string().trim().min(1).max(2000).optional(),project_id:id.nullable().default(null),connection_id:id.nullable().default(null),visibility:z.enum(['private','space_shared']).optional(),queue_content:z.boolean().default(false)}).strict()
 .refine(input=>!input.visibility||(input.project_id&&!input.connection_id),{message:'visibility applies only to an item added to a Project without a connection'});
export const SourceItemUpdateInputSchema=z.object({source_item_id:id,connection_id:id.nullable()}).strict();
/** Retention-widening processing requests: they write an extraction Job intent only. `queue_content` and
 * `archive_snapshot` save the original (a page with its text, a PDF without); `extract_text` asks for the text,
 * reusing the PDF version already saved. */
export const SourceItemQueueInputSchema=z.object({source_item_id:id,action:z.enum(['queue_content','archive_snapshot','extract_text'])}).strict();
/** The reader discussed the item, or wants one candidate excerpt Evidence row of it. */
export const SourceItemTriageInputSchema=z.object({source_item_id:id,action:z.enum(['mark_discussed','extract_evidence'])}).strict();
/** Structured metadata of the consent refusal: the connection's retention
 * policy forbids the requested level. Carried in `error.metadata`. */
export const SOURCE_RETENTION_REFUSAL_CODE='source_retention_policy' as const;
export const SourceRetentionRefusalMetadataSchema=z.object({code:z.literal(SOURCE_RETENTION_REFUSAL_CODE),requested:z.enum(['metadata_only','summary_only','full_text','full_snapshot','archived'])}).strict();
export type SourceRetentionRefusalMetadata=z.infer<typeof SourceRetentionRefusalMetadataSchema>;
export const SourceItemReceiptSchema=z.object({id,space_id:id}).strict();
/** With a source item/artifact the source decides the Project; a project_id
 * may restate it but never differ from it. */
export const SourceEvidenceCreateInputSchema=z.object({
  title:z.string().trim().min(1).max(2000),
  source_item_id:id.nullable().default(null),
  artifact_id:id.nullable().default(null),
  project_id:id.nullable().default(null),
  source_object_type:z.string().trim().min(1).max(64).nullable().default(null),
  source_object_id:id.nullable().default(null),
  evidence_type:z.string().trim().min(1).max(64).default('excerpt'),
  content_excerpt:z.string().max(200000).nullable().default(null),
  source_uri:z.string().trim().max(4000).nullable().default(null),
  occurred_at:z.string().datetime({offset:true}).nullable().default(null),
  trust_level:z.string().trim().min(1).max(32).default('normal'),
  extraction_method:z.string().trim().min(1).max(64).default('manual'),
  confidence:z.number().finite().nullable().default(null),
  status:evidenceStatus.exclude(['active']).default('candidate'),
  metadata:meta.nullable().default(null),
}).strict();
export const SourceEvidenceUpdateInputSchema=z.object({evidence_id:id,status:evidenceStatus.optional(),confidence:z.number().finite().optional(),metadata:meta.nullable().optional()}).strict().refine(v=>Object.keys(v).length>1,{message:'No changes'});
export const SourceEvidenceReceiptSchema=z.object({id,space_id:id}).strict();
export const SourceEvidenceLinkInputSchema=z.object({
  evidence_id:id,
  target_type:z.enum(['space','project_folder','project','user','agent','run','proposal','artifact','knowledge','memory','task']),
  target_id:id.nullable().default(null),
  link_type:z.enum(['supports','contradicts','derived_from','mentions','context_candidate','used_in_context']).default('context_candidate'),
  status:z.enum(['active','candidate','rejected','archived']).default('active'),
  confidence:z.number().finite().nullable().default(null),
  reason:z.string().trim().max(4000).nullable().default(null),
}).strict();
export const SourceEvidenceLinkReceiptSchema=z.object({id,space_id:id,evidence_id:id}).strict();
const noteLinkType=z.enum(['related_to','references','depends_on','part_of','source_for','derived_from','about','supports','contradicts','supersedes','refines','same_as','explains','prerequisite_of','example_of','applies_to','summarizes','updates']);
export const NoteLinkCreateInputSchema=z.object({note_id:id,target_type:z.string().trim().min(1).max(64),target_id:id,link_type:noteLinkType.default('related_to'),confidence:z.number().min(0).max(1).nullable().default(null),direction:z.enum(['outgoing','incoming']).default('outgoing')}).strict();
export const NoteLinkDeleteInputSchema=z.object({note_id:id,link_id:id}).strict();
export const NoteLinkReceiptSchema=z.object({id,space_id:id,note_id:id}).strict();
/** Atomic Note + link capture: with a target, one team Note per target; without
 * one, the Project inbox Note. */
const readingNoteLabel=z.string().trim().min(1).max(120);
/** Chosen Project Reading rows by reference only (each row's copy ids); the server resolves title, address and why. */
export const NoteJotReadingMaterialsSchema=z.object({items:z.array(z.object({source_item_ids:z.array(id).min(1).max(20)}).strict()).min(1).max(50),labels:z.object({project_material:readingNoteLabel,project_topic:readingNoteLabel,project_digest:readingNoteLabel,supplied:readingNoteLabel}).strict()}).strict();
export const NoteJotInputSchema=z.object({text:z.string().trim().min(1).max(100000),reader_excerpt:z.object({item_id:id,artifact_id:id}).strict().optional(),reading_materials:NoteJotReadingMaterialsSchema.optional(),target_id:id.nullable().default(null),note_id:id.nullable().default(null),project_id:id.nullable().default(null),collection_id:id.nullable().default(null),link_type:noteLinkType.default('references')}).strict().refine(v=>!!v.target_id||!!v.project_id,{message:'A jot without a target requires project_id'}).refine(v=>!v.reader_excerpt||!!v.project_id&&!v.target_id&&!v.note_id&&!v.collection_id,{message:'Reader excerpts create a Project Note'}).refine(v=>!v.reading_materials||!!v.project_id&&!v.reader_excerpt&&!v.target_id&&!v.note_id&&!v.collection_id,{message:'Project Reading materials go to the Project note'});
export const NoteJotReceiptSchema=z.object({id,space_id:id}).strict();
export const SOURCE_OBJECT_SCHEMAS={
  'source.item.save_url':{input:SourceItemSaveUrlInputSchema,output:SourceItemReceiptSchema},
  'source.item.update':{input:SourceItemUpdateInputSchema,output:SourceItemReceiptSchema},
  'source.item.queue':{input:SourceItemQueueInputSchema,output:SourceItemReceiptSchema},
  'source.item.triage':{input:SourceItemTriageInputSchema,output:SourceItemReceiptSchema},
  'source.evidence.create':{input:SourceEvidenceCreateInputSchema,output:SourceEvidenceReceiptSchema},
  'source.evidence.update':{input:SourceEvidenceUpdateInputSchema,output:SourceEvidenceReceiptSchema},
  'source.evidence.link':{input:SourceEvidenceLinkInputSchema,output:SourceEvidenceLinkReceiptSchema},
} as const;
const itemTarget=z.object({source_item_id:id}).strict();
/** Takes away a page somebody saved, and brings it back. An item with a file goes through the recycle bin instead. */
export const SOURCE_ITEM_DELETION_SCHEMAS={
  'source.item.remove':{input:itemTarget,output:SourceItemReceiptSchema},
  'source.item.restore':{input:itemTarget,output:SourceItemReceiptSchema},
} as const;
export const NOTE_LINK_SCHEMAS={
  'knowledge.note.link.create':{input:NoteLinkCreateInputSchema,output:NoteLinkReceiptSchema},
  'knowledge.note.link.delete':{input:NoteLinkDeleteInputSchema,output:NoteLinkReceiptSchema},
  'knowledge.note.jot':{input:NoteJotInputSchema,output:NoteJotReceiptSchema},
} as const;
/** [title, owning module, application service, policy action, side effects]. */
export const SOURCE_OBJECT_DEFINITIONS:Record<keyof typeof SOURCE_OBJECT_SCHEMAS|keyof typeof SOURCE_ITEM_DELETION_SCHEMAS|keyof typeof NOTE_LINK_SCHEMAS,readonly [string,string,string,string,'durable']>={
  'source.item.save_url':['Save a URL as a Source item','sources','PgSourcesRepository.createManualUrl','source.item_create','durable'],
  'source.item.update':['Change a saved URL item\'s Source','sources','PgSourcesRepository.updateItem','source.item_update','durable'],
  'source.item.queue':['Queue Source item content or snapshot','sources','PgSourcesRepository.itemAction','source.item_create','durable'],
  'source.item.triage':['Triage a Source item','sources','PgSourcesRepository.itemAction','source.item_update','durable'],
  'source.item.remove':['Delete a saved page','sources','itemFileWrites.detach','source.item_update','durable'],
  'source.item.restore':['Bring a deleted page back','sources','itemFileWrites.restore','source.item_update','durable'],
  'source.evidence.create':['Create extracted evidence','sources','PgSourcesRepository.createEvidence','evidence.create','durable'],
  'source.evidence.update':['Review extracted evidence','sources','PgSourcesRepository.updateEvidence','evidence.update','durable'],
  'source.evidence.link':['Link extracted evidence','sources','PgSourcesRepository.createEvidenceLink','evidence.link','durable'],
  'knowledge.note.link.create':['Link a Note','knowledge','PgKnowledgeRepository.createNoteLink','note.link.create','durable'],
  'knowledge.note.link.delete':['Remove a Note link','knowledge','PgKnowledgeRepository.deleteNoteLink','note.link.create','durable'],
  'knowledge.note.jot':['Jot a Note','knowledge','PgKnowledgeRepository.jotNoteForObject','note.link.create','durable'],
};
