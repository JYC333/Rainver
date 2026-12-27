import {READER_JOB_OPERATIONS,READER_OPERATION_SCHEMAS,READER_WRITE_JOB,type ReaderFileAnnotationCreate,type OperationActor,type ReaderOperationId,type ReaderWriteReceipt,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import type {OperationRegistration,ResolvedOperation} from '../systemActions/operations/types.js';
import {OperationBusinessError,OperationRefusal,hidden} from '../systemActions/operations/errors.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";
import {HttpError,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {contentDecisionFromDb} from '../access/contentAccessQuery.js';
import { contentRowDecision } from "../access/contentRowAccess.js";
import {PgJobQueueRepository} from '../jobs/repository.js';
import { PgAnnotationRepository, PgCommentRepository, PgReaderActionRepository } from "./repository.js";
import { assertDocumentReadable } from "./documentAccess.js";
import {ReaderAppearanceSettings} from './positions.js';
import {ReaderDocumentNotes} from './documentNotes.js';
import {ReaderNoteExcerpts,type ExcerptTarget} from './noteExcerpts.js';
import {PgKnowledgeRepository} from '../knowledge/repository.js';
import {PgFileAnnotationRepository} from './fileAnnotations.js';
import {ReaderFilePositionStore} from './filePositions.js';
import {lockReaderWriteTarget} from './writeAuthority.js';

type Input=Record<string,any>;
/** Authority-free target lineage. It is a fingerprint, never permission. */
interface Target{document_type:string;document_id:string;annotation_id:string|null;thread_id:string|null;comment_id:string|null}
type Scope=ResolvedOperation&{bound:Target|null;excerpt?:ExcerptTarget};
const person=(a:OperationActor):SpaceUserIdentity=>({spaceId:a.space_id,userId:a.on_behalf_of_user_id!});
const JOB=new Set<string>(READER_JOB_OPERATIONS);
const CREATED=new Set(['reader.annotation.create','reader.comment.create','reader.evidence.create','reader.memory.propose','reader.knowledge.propose']);
/** What takes a quote by the rules of a text document. */
const TEXT_ONLY=new Set(['reader.annotation.range.replace','reader.evidence.create','reader.memory.propose','reader.knowledge.propose']);
/** What concerns a reference in a Note, in the Note's Space, which may not be the document's. */
const EXCERPT=new Set<string>(['reader.note_excerpt.share','reader.note_excerpt.convert']);
const without=(i:Input,...keys:string[])=>Object.fromEntries(Object.entries(i).filter(([k])=>!keys.includes(k)));

export async function discoverReaderTarget(db:Queryable,spaceId:string,i:Input):Promise<Target|null>{
 if(i.version_id!==undefined)return {document_type:'file_version',document_id:String(i.version_id),annotation_id:null,thread_id:null,comment_id:null};
 if(i.comment_id===undefined&&i.thread_id===undefined&&i.annotation_id===undefined&&i.document_id===undefined)return null;
 let comment:string|null=i.comment_id??null,thread:string|null=i.thread_id??null,annotation:string|null=i.annotation_id??null;
 if(comment){thread=(await db.query<{thread_id:string}>('SELECT thread_id FROM reader_comments WHERE space_id=$1 AND id=$2',[spaceId,comment])).rows[0]?.thread_id??null;if(!thread)throw hidden();}
 if(thread){annotation=(await db.query<{annotation_id:string}>('SELECT annotation_id FROM reader_comment_threads WHERE space_id=$1 AND id=$2',[spaceId,thread])).rows[0]?.annotation_id??null;if(!annotation)throw hidden();}
 if(annotation){
  const row=(await db.query<{document_type:string;document_id:string}>('SELECT document_type,document_id FROM reader_annotations WHERE space_id=$1 AND id=$2',[spaceId,annotation])).rows[0];
  if(!row)throw hidden();
  return {document_type:row.document_type,document_id:row.document_id,annotation_id:annotation,thread_id:thread,comment_id:comment};
 }
 return {document_type:String(i.document_type),document_id:String(i.document_id),annotation_id:null,thread_id:null,comment_id:null};
}

/** The receipt's target must still be readable as the person alone, on every fresh and replayed release. */
async function authorizeReceipt(db:Queryable,out:ReaderWriteReceipt,a:OperationActor):Promise<void>{
 const p=person(a);
 if(out.space_id!==a.space_id)throw hidden();
 if(out.kind==='appearance'){if(out.id!==p.userId)throw hidden();return;}
 if(out.kind==='excerpt'){
  // The reference is a part of the Note, and the receipt says nothing of the original.
  const excerpt=await new ReaderNoteExcerpts(db).target(a.space_id,out.id);if(!excerpt)throw hidden();
  await new PgKnowledgeRepository(db).requireNoteWriteReach(p,excerpt.note_id);return;
 }
 if(out.kind==='evidence'||out.kind==='proposal'){
  if(await contentDecisionFromDb(db,p,out.kind==='evidence'?'extracted_evidence':'proposal',out.id,{includeOversight:false})==='deny')throw hidden();
  return;
 }
 if(!out.document_type||!out.document_id)throw hidden();
 await assertDocumentReadable(db,p,out.document_type,out.document_id);
 if(out.kind==='note'){
  if(!out.note_space_id||!await new ReaderDocumentNotes(db).names(p,out.document_type,out.document_id,{note_id:out.id,note_space_id:out.note_space_id}))throw hidden();
  return;
 }
 if(out.kind==='position'){if(out.document_type!=='file_version'||out.id!==out.document_id)throw hidden();return;}
 if(out.kind==='job'){
  if(!(await db.query('SELECT id FROM jobs WHERE id=$1 AND space_id=$2 AND user_id=$3 AND job_type=$4',[out.job_id,a.space_id,p.userId,READER_WRITE_JOB])).rows.length)throw hidden();
 }
 if(out.annotation_id){
  // A creator keeps sight of their own archived annotation; anyone else needs current full access.
  const row=(await db.query<{created_by_user_id:string}>('SELECT created_by_user_id FROM reader_annotations WHERE space_id=$1 AND id=$2 AND document_type=$3 AND document_id=$4',[a.space_id,out.annotation_id,out.document_type,out.document_id])).rows[0];
  if(!row)throw hidden();
  if(row.created_by_user_id!==p.userId&&await contentRowDecision(db,p,'reader_annotation',out.annotation_id,{includeOversight:false})!=='full')throw hidden();
 }
 if(out.kind==='thread'&&!(await db.query('SELECT id FROM reader_comment_threads WHERE space_id=$1 AND id=$2 AND annotation_id=$3',[a.space_id,out.id,out.annotation_id])).rows.length)throw hidden();
 if(out.kind==='comment'&&!(await db.query('SELECT c.id FROM reader_comments c JOIN reader_comment_threads t ON t.id=c.thread_id AND t.space_id=c.space_id WHERE c.space_id=$1 AND c.id=$2 AND t.annotation_id=$3',[a.space_id,out.id,out.annotation_id])).rows.length)throw hidden();
}

/** Human-only Reader commands. Each runs the canonical Reader writer inside the
 * core transaction after the Reader target fence pinned the document closure;
 * the two body-reading writers only queue their one-attempt Job here. */
export function readerRegistrations(defs:ReadonlyMap<string,RegisteredSystemActionDefinition>,_config:ServerConfig):OperationRegistration[]{
 return (Object.keys(READER_OPERATION_SCHEMAS) as ReaderOperationId[]).map(id=>({
  definition:defs.get(id)!,
  // The fence locks Projects before people, like every writer that holds a file.
  domainAuthorizationFirst:true as const,
  successStatus:JOB.has(id)?202:CREATED.has(id)?201:200,
  async resolve(db,raw,a){
   if(EXCERPT.has(id)){
    const excerpt=await new ReaderNoteExcerpts(db).target(a.space_id,(raw as Input).excerpt_id);if(!excerpt)throw hidden();
    return {authority:`reader_note_excerpt:${excerpt.id}`,targets:excerpt,resourceType:'note',resourceId:excerpt.note_id,bound:null,excerpt} as Scope;
   }
   const bound=await discoverReaderTarget(db,a.space_id,raw as Input);
   return {authority:bound?`reader_document:${bound.document_type}:${bound.document_id}`:`reader_appearance:${a.on_behalf_of_user_id}`,targets:bound??{user_id:a.on_behalf_of_user_id},resourceType:'reader_document',resourceId:bound?.document_id??null,bound} as Scope;
  },
  async authorize(db,raw,a,scope){
   const {bound:b,excerpt}=scope as Scope;
   if(excerpt){await new ReaderNoteExcerpts(db).hold(person(a),excerpt);return;}
   if(!b)return;
   await lockReaderWriteTarget(db,person(a),{document_type:b.document_type,document_id:b.document_id,...(b.annotation_id?{annotation_id:b.annotation_id}:{}),...(b.thread_id?{thread_id:b.thread_id}:{}),...(b.comment_id?{comment_id:b.comment_id}:{})},
    undefined,id==='reader.annotation.note.add'?await new ReaderDocumentNotes(db).bound(person(a),b.document_type,b.document_id):null);
   if(canonical(await discoverReaderTarget(db,a.space_id,raw as Input))!==canonical(b))throw new OperationBusinessError('operation_conflict',409,'reader');
   // A range Job is queued only for the annotation's own creator.
   if(id==='reader.annotation.range.replace'&&!(await db.query('SELECT id FROM reader_annotations WHERE space_id=$1 AND id=$2 AND created_by_user_id=$3',[a.space_id,b.annotation_id,a.on_behalf_of_user_id])).rows.length)throw hidden();
  },
  async authorizeResult(db,raw,a){await authorizeReceipt(db,raw as ReaderWriteReceipt,a);},
  classifyError(error){
   if(error instanceof HttpError&&[400,409,422].includes(error.statusCode))return new OperationBusinessError(error.statusCode===409?'operation_conflict':'operation_invalid_input',error.statusCode===409?409:422,'reader');
   return undefined;
  },
  async execute(db,raw,a){
   const i=raw as Input,p=person(a),b=await discoverReaderTarget(db,a.space_id,i);
   const receipt=(kind:ReaderWriteReceipt['kind'],rid:string,extra:Partial<ReaderWriteReceipt>={}):ReaderWriteReceipt=>({id:rid,space_id:a.space_id,document_type:(b?.document_type??null) as ReaderWriteReceipt['document_type'],document_id:b?.document_id??null,annotation_id:b?.annotation_id??null,kind,...extra});
   if(b?.document_type==='file_version'&&TEXT_ONLY.has(id))throw new OperationRefusal(422,'reader','A PDF does not support this',{code:'reader_document_unsupported'});
   if(JOB.has(id)){
    if(id==='reader.position.write'&&Date.parse(i.client_at)>Date.now()+5*60_000)throw new OperationRefusal(422,'reader','Reading position time is in the future');
    const job=await new PgJobQueueRepository(db).enqueue({job_type:READER_WRITE_JOB,space_id:a.space_id,user_id:p.userId,max_attempts:1,payload:{operation:id,user_id:p.userId,request:i}});
    return receipt('job',job.id,{job_id:job.id});
   }
   if(EXCERPT.has(id)){
    const excerpts=new ReaderNoteExcerpts(db),excerpt=await excerpts.target(a.space_id,i.excerpt_id);if(!excerpt)throw hidden();
    if(id==='reader.note_excerpt.convert')return receipt('excerpt',excerpt.id,{converted:await excerpts.convert(p,excerpt)});
    await excerpts.share(p,excerpt,i.shared);return receipt('excerpt',excerpt.id);
   }
   switch(id){
    case 'reader.annotation.create':{const ann=i.document_type==='file_version'?await new PgFileAnnotationRepository(db).create(p,i as ReaderFileAnnotationCreate):await new PgAnnotationRepository(db).createAnnotation(p,i);return {...receipt('annotation',ann.id),annotation_id:ann.id};}
    case 'reader.annotation.update':return receipt('annotation',(await new PgAnnotationRepository(db).updateAnnotation(p,i.annotation_id,without(i,'annotation_id'))).id);
    case 'reader.annotation.archive':return receipt('annotation',i.annotation_id,{revision:await new PgAnnotationRepository(db).archiveAnnotation(p,i.annotation_id)});
    case 'reader.comment.create':return receipt('thread',(await new PgCommentRepository(db).createComment(p,i.annotation_id,{body:i.body})).thread.id);
    case 'reader.comment.update':return receipt('comment',(await new PgCommentRepository(db).updateComment(p,i.comment_id,without(i,'comment_id'))).id);
    case 'reader.thread.update':return receipt('thread',(await new PgCommentRepository(db).updateThread(p,i.thread_id,{status:i.status})).id);
    case 'reader.evidence.create':return receipt('evidence',(await new PgReaderActionRepository(db).createEvidence(p,i.annotation_id,without(i,'annotation_id'))).id);
    case 'reader.memory.propose':case 'reader.knowledge.propose':return receipt('proposal',(await new PgReaderActionRepository(db).createProposal(p,i.annotation_id,without(i,'annotation_id'))).id);
    case 'reader.file_position.write':return receipt('position',i.version_id,{accepted:await new ReaderFilePositionStore(db).write(p,i.version_id,without(i,'version_id'))});
    case 'reader.appearance.set':await new ReaderAppearanceSettings(db).set(p,i);return receipt('appearance',p.userId);
    case 'reader.document_note.create':{const out=await new ReaderDocumentNotes(db).create(p,i.document_type,i.document_id,without(i,'document_type','document_id'));if(!out.note)throw new HttpError(409,'Document note unavailable');return receipt('note',out.note.id,{note_space_id:out.note.space_id});}
    case 'reader.annotation.note.add':{const {note}=await new ReaderNoteExcerpts(db).add(p,i.annotation_id,i.title);return receipt('note',note.id,{note_space_id:note.space_id});}
    default:throw hidden();
   }
  },
 }));
}
