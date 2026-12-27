import type {Queryable} from '../routeUtils/common.js';
import {contentFullReadSql} from '../access/contentAccessSql.js';
import {sourceConnectionReaderConsentClause,sourceDerivedArtifactReadableClause} from './sourceItemAccess.js';
import {rawOfTextReadableSql,supersededByPdfSql} from './pdfOriginals.js';
import {retainedAnalysisPolicySql} from './materialProcessing/policy.js';
export interface OriginalVersion {item_id:string;snapshot_id:string;artifact_id:string;content_hash:string;plain_text:string;source_uri:string|null;captured_at:string}
/** Deterministic retained text only; no Agent claim, private analysis or reader state.
 * By item it is the current text (as of `cutoff`): none when a PDF saved since has no text yet, never the older one.
 * An exact-id read revalidates historical versions without selecting a newer body. */
export async function sharedOriginalVersions(db:Queryable,spaceId:string,audience:string[],input:{itemIds?:string[];snapshotIds?:string[];cutoff?:string;includeText?:boolean;fullText?:boolean}):Promise<OriginalVersion[]>{
 // `fullText` returns the whole retained text (the owner's Information Library copy); otherwise a 6001-character prefix.
 if(!audience.length||!(input.itemIds?.length||input.snapshotIds?.length))return [];
 const full=(type:'source_snapshot'|'source_connection'|'artifact',alias:string)=>contentFullReadSql(type,alias,'u.id',{includeOversight:false});
 return (await db.query<OriginalVersion>(`SELECT ${input.snapshotIds?'':'DISTINCT ON(s.source_item_id)'} s.source_item_id AS item_id,s.id AS snapshot_id,a.id AS artifact_id,s.content_hash,CASE WHEN NOT $6::boolean THEN '' WHEN $7::boolean THEN a.content::jsonb->>'plain_text' ELSE left(a.content::jsonb->>'plain_text',6001) END AS plain_text,s.source_uri,s.captured_at::text AS captured_at
 FROM source_snapshots s JOIN artifacts a ON a.id=s.artifact_id AND a.space_id=s.space_id LEFT JOIN source_connections c ON c.id=s.connection_id AND c.space_id=s.space_id
 WHERE s.space_id=$1 AND s.snapshot_type='extracted' AND s.reading_role IS DISTINCT FROM 'analysis'
 AND a.metadata_json->>'extraction_method' IN ('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1')
 AND ($3::varchar[] IS NULL OR s.source_item_id=ANY($3)) AND ($4::varchar[] IS NULL OR s.id=ANY($4)) AND ($5::timestamptz IS NULL OR s.captured_at<=$5)
 AND ($4::varchar[] IS NOT NULL OR NOT ${supersededByPdfSql('s.space_id','s.source_item_id','s.artifact_id','$5::timestamptz')})
 AND (s.connection_id IS NULL OR c.id IS NOT NULL AND ${retainedAnalysisPolicySql('c')})
 AND NOT EXISTS(SELECT 1 FROM unnest($2::varchar[]) u(id) WHERE NOT COALESCE((${full('source_snapshot','s')} AND ${full('artifact','a')} AND ${rawOfTextReadableSql('s','u.id')} AND (s.connection_id IS NULL OR (${full('source_connection','c')} AND ${sourceConnectionReaderConsentClause('c','u.id','s.captured_at',{includeOversight:false})})) AND ${sourceDerivedArtifactReadableClause('a','u.id',true)}),false))
 ORDER BY s.source_item_id,s.captured_at DESC,s.id DESC`,[spaceId,audience,input.itemIds??null,input.snapshotIds??null,input.cutoff??null,input.includeText!==false,input.fullText===true])).rows;
}
