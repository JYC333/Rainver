import {runDestination} from '../../runtimeContext/runDestination.js';
import type {RunRecord} from '../../runs/repository.js';
import {randomUUID} from 'node:crypto';
import {createHash} from 'node:crypto';
import {PROJECT_READING_RECORD_LIMITS,type SourceMaterialReadingContentSchema} from '@rainver/protocol';
import type {z} from 'zod';
import {SourceObjectRefusal} from '../sourceObjectErrors.js';
import {HttpError,withQueryableTransaction,type Queryable} from '../../routeUtils/common.js';
import {canAccessProject} from '../../memory/projectAccess.js';
import {inheritContentAccessGrants} from '../../access/contentAccessInheritance.js';
import {currentPdfOriginal,pdfTextOfRaw,supersededByPdfSql} from '../pdfOriginals.js';
import type {SourceItemRow} from '../sourceRepositoryRows.js';
import {agentReaderContentJson,pmDocToPlainText,type StructuredReaderContent} from '../contentParsing.js';

/** Agent-provided reading text as a Reader document, by the syntax the Agent declared (absent: literal text).
 * Images it references stay `image_policy: none`: Agent-authored content never loads remote images inline. */
export function agentReadingDocument(content:z.infer<typeof SourceMaterialReadingContentSchema>,sourceUri:string):StructuredReaderContent{
 const contentJson=agentReaderContentJson(content.text,content.syntax);
 const plainText=content.syntax==='markdown'?(pmDocToPlainText(contentJson)||content.text):content.text;
 return {schema_version:1,kind:'reader_document',extraction_method:'agent_provided_v1',image_policy:'none',title:null,source_uri:sourceUri,plain_text:plainText,image_count:0,content_json:contentJson};
}

/** Reading metadata of Agent-provided content; the syntax is recorded only when the Agent declared it. */
export function agentReadingMetadata(content:z.infer<typeof SourceMaterialReadingContentSchema>):Record<string,unknown>{
 return {reading_content_kind:content.kind,reading_content_format:content.format,reading_sources:content.sources,...(content.syntax?{reading_content_syntax:content.syntax}:{})};
}
/** Single artifact writer for extracted pages and Agent-prepared reading. Stored
 * as the existing Reader JSON format, without a temporary output.json/file hop. */
export async function storeSourceReaderArtifact(db:Queryable,spaceId:string,itemId:string,title:string,content:StructuredReaderContent,metadata:Record<string,unknown>={},privateOrigin?:{userId:string;runId:string|null;projectId:string},access?:CapturedAccess){
 const id=randomUUID(),now=new Date().toISOString();
 const result=await db.query(`INSERT INTO artifacts(id,space_id,artifact_type,title,content,mime_type,exportable,export_formats_json,canonical_format,preview,metadata_json,created_at,updated_at,visibility,access_level,owner_user_id,trust_level,project_id,run_id)
 SELECT $1::varchar,$2::varchar,'source_reader_document',$4::varchar,$5::text,'application/json',true,'["json"]'::jsonb,'reader_document_json',false,$6::jsonb,$7::timestamptz,$7::timestamptz,CASE WHEN $9::varchar IS NULL THEN visibility ELSE 'private' END,access_level,COALESCE($9::varchar,owner_user_id),CASE WHEN $8::boolean THEN 'low' ELSE 'medium' END,COALESCE($11::varchar,project_id),$10::varchar FROM source_items WHERE id=$3::varchar AND space_id=$2::varchar AND deleted_at IS NULL RETURNING id`,[id,spaceId,itemId,title.slice(0,512),JSON.stringify(content),{schema_version:1,kind:content.kind,extraction_method:content.extraction_method,image_policy:content.image_policy,image_count:content.image_count,source_uri:content.source_uri,...metadata},now,content.extraction_method==='agent_provided_v1',privateOrigin?.userId??null,privateOrigin?.runId??null,privateOrigin?.projectId??null]);
 if(!result.rows.length)throw new HttpError(404,'Material not found');
 if(access)await db.query('UPDATE artifacts SET visibility=$3,access_level=$4,owner_user_id=$5,project_id=COALESCE($6,project_id) WHERE id=$1 AND space_id=$2',[id,spaceId,access.visibility,access.access_level,access.owner_user_id,access.project_id??null]);
 if(!privateOrigin)await grantCapturedAccess(db,spaceId,access??{type:'source_item',id:itemId},{type:'artifact',id},now);
 return id;
}
export interface SavedReadingDocument {artifactId:string;snapshotId:string;contentHash:string;current?:boolean;access?:CapturedAccess}
type CapturedResource='source_item'|'source_snapshot'|'artifact';
type AccessLevel='full'|'summary';
/** Who may read what was written: the ACL of `type`/`id`, or for a saved PDF's text (`grants`) exactly these readers. */
export interface CapturedAccess {type:CapturedResource;id:string;visibility:string;access_level:string;owner_user_id:string|null;project_id?:string|null;grants?:Array<{user_id:string;access_level:AccessLevel;granted_by_user_id:string}>}
/** Gives `target` the readers of `access`: those it names, else those granted its resource. */
export async function grantCapturedAccess(db:Queryable,spaceId:string,access:Pick<CapturedAccess,'type'|'id'|'grants'>,target:{type:string;id:string},at:string){
 if(!access.grants)return inheritContentAccessGrants(db,{spaceId,sourceResourceType:access.type,sourceResourceId:access.id,targetResourceType:target.type,targetResourceId:target.id,inheritedAt:at});
 for(const g of access.grants)await db.query(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
 SELECT gen_random_uuid()::varchar,$1::varchar,$2::varchar,$3::varchar,$4::varchar,$5::varchar,$6::varchar,$7::timestamptz,$7::timestamptz WHERE EXISTS(SELECT 1 FROM space_memberships m WHERE m.space_id=$1 AND m.user_id=$4 AND m.status='active')
 ON CONFLICT(space_id,resource_type,resource_id,grantee_user_id) DO UPDATE SET granted_by_user_id=EXCLUDED.granted_by_user_id,access_level=EXCLUDED.access_level,updated_at=EXCLUDED.updated_at,revoked_at=NULL,revoked_by_user_id=NULL`,[spaceId,target.type,target.id,g.user_id,g.granted_by_user_id,g.access_level,at]);
}
/** Who may read text taken from a saved PDF: only people every one of these admits now — the item, that raw snapshot and
 * its file, and the text itself once written — each at the lowest level any of them gives. Its owner is an owner of one
 * of them that all admit in full; when there is none, no text is written rather than one somebody may not read. */
async function capturedAccess(db:Queryable,spaceId:string,itemId:string,rawSnapshotId:string,text:{id:string;artifact_id:string}|null){
 const rows=(await db.query<Required<Omit<CapturedAccess,'grants'>>&{captured_at:string|null}>(`SELECT 'source_snapshot' AS type,s.id,s.visibility,s.access_level,s.owner_user_id,s.project_id,s.captured_at::text AS captured_at FROM source_snapshots s WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.id=ANY($3::varchar[])
 UNION ALL SELECT 'source_item',i.id,i.visibility,i.access_level,i.owner_user_id,i.project_id,NULL FROM source_items i WHERE i.space_id=$1 AND i.id=$2
 UNION ALL SELECT 'artifact',a.id,a.visibility,a.access_level,a.owner_user_id,a.project_id,NULL FROM source_snapshots s JOIN artifacts a ON a.space_id=s.space_id AND a.id=s.artifact_id WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.id=ANY($3::varchar[])`,[spaceId,itemId,[rawSnapshotId,...(text?[text.id]:[])]])).rows;
 const raw=rows.find(r=>r.id===rawSnapshotId);if(!raw)throw new HttpError(404,'Saved PDF version not found');
 const grants=(await db.query<{resource_type:string;resource_id:string;user_id:string;granted_by_user_id:string;access_level:string}>(`SELECT resource_type,resource_id,grantee_user_id AS user_id,granted_by_user_id,access_level FROM content_access_grants WHERE space_id=$1 AND resource_id=ANY($2::varchar[]) AND revoked_at IS NULL ORDER BY grantee_user_id`,[spaceId,rows.map(r=>r.id)])).rows;
 const level=(user:string)=>Math.min(...rows.map(r=>{
  if(r.owner_user_id===user)return 2;
  const granted=r.visibility==='private'?undefined:grants.find(g=>g.resource_type===r.type&&g.resource_id===r.id&&g.user_id===user)?.access_level;
  return r.visibility==='space_shared'?(r.access_level==='full'||granted==='full'?2:1):granted==='full'?2:granted?1:0;
 }));
 const shared=rows.every(r=>r.visibility==='space_shared'),access_level=rows.some(r=>r.access_level!=='full')?'summary':'full';
 const owners=[raw,...rows].flatMap(r=>r.owner_user_id?[r.owner_user_id]:[]),projects=[...new Set(rows.flatMap(r=>r.project_id?[r.project_id]:[]))];
 const owner=owners.find(user=>level(user)===2)??null;
 const nobody=()=>new HttpError(403,'The people who may read this item and this saved PDF have no owner in common; no text of it was kept');
 if(!owner&&!shared)throw nobody();
 const base={type:'source_snapshot' as const,id:raw.id,owner_user_id:owner,access_level};
 const readers=[...new Set([...owners,...grants.map(g=>g.user_id)])].filter(user=>user!==owner&&level(user)>0)
  .map(user=>({user_id:user,access_level:level(user)===2?'full' as const:'summary' as const,granted_by_user_id:grants.find(g=>g.user_id===user)?.granted_by_user_id??user}));
 // Several Projects contain it and one row names one: only its owner, who must be admitted to each, reads such text.
 if(projects.length>1){
  if(!owner)throw nobody();
  for(const project of projects)if(!await canAccessProject(db,spaceId,project,owner))throw nobody();
  return {access:{...base,visibility:'private',project_id:projects[0]!,grants:[]} as CapturedAccess,capturedAt:raw.captured_at!};
 }
 const access:CapturedAccess={...base,project_id:projects[0]??null,visibility:shared?'space_shared':readers.length?'selected_users':'private',grants:shared?readers.filter(r=>access_level==='summary'&&r.access_level==='full'):readers};
 return {access,capturedAt:raw.captured_at!};
}
/** Join the caller transaction (or open one for a Pool); caller owns Source
 * authority. Body guards preserve reading completion and annotations. */
export async function saveSourceReadingDocument(db:Queryable,input:{spaceId:string;itemId:string;document:StructuredReaderContent;metadata?:Record<string,unknown>;agentProvided?:boolean;analysisProjectId?:string|null;originalSnapshotId?:string|null;summary?:string|null;expectedHash?:string|null;rawSnapshotId?:string}){
 return withQueryableTransaction(db,tx=>writeSourceReadingDocument(tx,input));
}
/** `rawSnapshotId` binds a PDF's text to the version it was read from: captured when that was, readable by no one its item, snapshot or file refuses,
 * written once, and shown as the item's text only while, under the item lock, that version is still the current one
 * (`current`). Text of a version replaced meanwhile is kept as that version's history. */
async function writeSourceReadingDocument(db:Queryable,input:Parameters<typeof saveSourceReadingDocument>[1]):Promise<SavedReadingDocument>{
 const item=(await db.query<SourceItemRow>(`SELECT * FROM source_items WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL FOR UPDATE`,[input.itemId,input.spaceId])).rows[0];if(!item)throw new HttpError(404,'Material not found');
 if(input.expectedHash!==undefined&&item.content_hash!==input.expectedHash)throw new SourceObjectRefusal(409,'Material changed while reading');
 if((item.project_id||input.analysisProjectId)&&input.agentProvided)return saveProjectAnalysis(db,item,input);
 const existing=input.rawSnapshotId?await pdfTextOfRaw(db,input.spaceId,item.id,input.rawSnapshotId):null;
 const captured=input.rawSnapshotId?await capturedAccess(db,input.spaceId,item.id,input.rawSnapshotId,existing):null;
 const current=!input.rawSnapshotId||(await currentPdfOriginal(db,input.spaceId,item.id))?.snapshot_id===input.rawSnapshotId;
 const metadata={...input.metadata,...(input.rawSnapshotId?{raw_source_snapshot_id:input.rawSnapshotId}:{}),reading_method:input.agentProvided?'agent':'extractor',...(!input.agentProvided?{result_provenance:null,reading_method_provenance:null,reading_content_kind:'article',reading_content_format:'source_text',reading_sources:[input.document.source_uri??item.source_uri]}:{}),...(input.agentProvided?{result_provenance:'agent_provided_unverified'}:{})};
 const access:CapturedAccess=captured?.access??{type:'source_item',id:item.id,visibility:item.visibility,access_level:item.access_level,owner_user_id:item.owner_user_id,project_id:item.project_id};
 const artifactId=existing?.artifact_id??await storeSourceReaderArtifact(db,input.spaceId,item.id,item.title,input.document,metadata,undefined,captured?.access);
 const snapshotId=existing?.id??randomUUID(),now=new Date().toISOString(),hash=existing?.content_hash??createHash('sha256').update(input.document.plain_text).digest('hex');
 if(!existing){
 await db.query(`INSERT INTO source_snapshots(id,space_id,project_id,source_item_id,connection_id,snapshot_type,artifact_id,content_hash,source_uri,capture_method,trust_level,metadata_json,captured_at,created_at,updated_at,owner_user_id,visibility,access_level)
 VALUES($1,$2,$3,$4,$5,'extracted',$6,$7,$8,$9,$15,$10,COALESCE($16::timestamptz,$11::timestamptz),$11,$11,$12,$13,$14)`,[snapshotId,input.spaceId,access.project_id??null,item.id,item.connection_id,artifactId,hash,item.source_uri,'full_text',metadata,now,access.owner_user_id,access.visibility,access.access_level,input.agentProvided?'untrusted':'normal',captured?.capturedAt??null]);
 if(!input.agentProvided)await db.query("UPDATE source_snapshots SET reading_role='original' WHERE id=$1",[snapshotId]);
 await grantCapturedAccess(db,input.spaceId,access,{type:'source_snapshot',id:snapshotId},now);
 }
 if(current)await db.query(`UPDATE source_items SET extracted_artifact_id=$3,content_hash=$4,content_state='content_saved',retention_policy=CASE WHEN $7::boolean AND retention_policy IN ('full_snapshot','archived') THEN retention_policy ELSE 'full_text' END,excerpt=COALESCE($5,excerpt),metadata_json=COALESCE(metadata_json,'{}'::jsonb)||$6::jsonb,updated_at=now() WHERE id=$1 AND space_id=$2`,[item.id,input.spaceId,artifactId,hash,input.summary??null,metadata,!!input.rawSnapshotId]);
 return {artifactId,snapshotId,contentHash:hash,current,access};
}

/** Project Agent output is unverified analysis even when it declares source_text.
 * The caller holds the transaction/Source locks and revalidates actual egress.
 * Never mutate article identity/hash/excerpt/reading state here.
 */
async function saveProjectAnalysis(db:Queryable,item:SourceItemRow,input:Parameters<typeof saveSourceReadingDocument>[1]):Promise<SavedReadingDocument>{
 const projectId=item.project_id??input.analysisProjectId!;
 if(!(await db.query('SELECT 1 FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL',[projectId,item.space_id])).rows.length)throw new HttpError(403,'Analysis Project unavailable');
 if(input.document.plain_text.length>PROJECT_READING_RECORD_LIMITS.bodyCharacters)throw new SourceObjectRefusal(422,'Analysis exceeds 200000 characters');
 const runId=typeof input.metadata?.agent_run_id==='string'?input.metadata.agent_run_id:null;
 const run=runId?(await db.query<RunRecord>("SELECT * FROM runs WHERE id=$1 AND space_id=$2",[runId,item.space_id])).rows[0]:null;
 if(runId&&!run)throw new HttpError(403,'Analysis Run unavailable');
 const owner=run?.instructed_by_user_id??item.owner_user_id;
 if(!owner)throw new HttpError(403,'Analysis owner unavailable');
 const hash=createHash('sha256').update(input.document.plain_text).digest('hex');
 if(runId){
  const old=(await db.query<{id:string;artifact_id:string;content_hash:string}>("SELECT id,artifact_id,content_hash FROM source_snapshots WHERE space_id=$1 AND source_item_id=$2 AND origin_run_id=$3 AND reading_role='analysis'",[item.space_id,item.id,runId])).rows[0];
  if(old){if(old.content_hash!==hash)throw new SourceObjectRefusal(409,'Analysis Run already published different content');return {snapshotId:old.id,artifactId:old.artifact_id,contentHash:old.content_hash};}
 }
 // Association with the original available at settlement, not proof that this
 // Run consumed that version (Goal collection need not supply expectedHash).
 // Actual frozen reading dependencies are supplied separately in history refs.
 const original=(await db.query<{id:string;artifact_id:string;content_hash:string}>(`SELECT s.id,s.artifact_id,s.content_hash FROM source_snapshots s JOIN artifacts a ON a.id=s.artifact_id AND a.space_id=s.space_id
 WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.snapshot_type='extracted' AND a.metadata_json->>'extraction_method' IN ('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1') AND (CASE WHEN $3::boolean THEN s.id=$4::varchar ELSE NOT ${supersededByPdfSql('s.space_id','s.source_item_id','s.artifact_id')} END) ORDER BY s.captured_at DESC,s.id DESC LIMIT 1`,[item.space_id,item.id,input.originalSnapshotId!==undefined,input.originalSnapshotId??null])).rows[0];
 const refs=Array.isArray(input.metadata?.reading_history_refs)?input.metadata.reading_history_refs:[];
 const history=original?[...refs,{item_id:item.id,artifact_id:original.artifact_id,content_hash:original.content_hash,snapshot_id:original.id}]:refs;
 if(history.length>PROJECT_READING_RECORD_LIMITS.dependencies)throw new SourceObjectRefusal(422,'Analysis dependency limit is 16');
 const destination=run?await runDestination(db,item.space_id,run):'external_provider';
 const metadata={...input.metadata,reading_analysis_destination:destination,reading_role:'analysis',reading_method:'agent',result_provenance:'agent_provided_unverified',reading_history_refs:history,original_availability:input.originalSnapshotId===null?'unknown':original?'retained':'not_retained'};
 const artifactId=await storeSourceReaderArtifact(db,item.space_id,item.id,item.title,input.document,metadata,{userId:owner,runId,projectId});
 const snapshotId=randomUUID();
 await db.query(`INSERT INTO source_snapshots(id,space_id,project_id,source_item_id,connection_id,snapshot_type,artifact_id,content_hash,source_uri,capture_method,trust_level,metadata_json,captured_at,created_at,updated_at,owner_user_id,visibility,access_level,reading_role,origin_run_id,original_snapshot_id)
 VALUES($1,$2,$3,$4,$5,'summary',$6,$7,$8,'internal','untrusted',$9,now(),now(),now(),$10,'private','full','analysis',$11,$12)`,[snapshotId,item.space_id,projectId,item.id,item.connection_id,artifactId,hash,item.source_uri,metadata,owner,runId,original?.id??null]);
 return {artifactId,snapshotId,contentHash:hash};
}
