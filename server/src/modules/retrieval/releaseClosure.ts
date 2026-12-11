import {getReportReleasePlan} from "./reportReleasePlan.js";
import type {RetrievalObjectType} from '@rainver/protocol';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {lockSourceRetrievalRelease,lockSourceRetrievalReleaseBatch,sourceRetrievalReleaseProjects} from '../sources/retrievalReleaseLocks.js';
import {contentDecisionFromDb} from '../access/contentAccessQuery.js';
import {canonical} from '../systemActions/operations/repository.js';
import {SOURCE_LINEAGE_READER_ARTIFACT_KEY} from './sourcePolicy.js';
import type {RetrievalRegistry} from './registry.js';
import {citedSourceLineages,lineageArtifacts,objectSourceLineage,retrievalLineageRef,sourcedObjectKey,summaryVersionTable,type ObjectSourceLineage} from './objectSourceConnections.js';
import type {HeldRooms} from '../contentAccess/demotionReleaseClosure.js';

export type ReleaseRef={object_type:RetrievalObjectType;object_id:string;publication_id?:string;source_draft_version?:number};

export function projectSummaryPublication(value:Record<string,unknown>) {
 const {object_id,publication_id,source_draft_version}=value;
 if(typeof object_id!=='string'||!object_id.trim()||object_id.includes(':')
   ||typeof publication_id!=='string'||!publication_id.trim()||publication_id.includes(':')
   ||typeof source_draft_version!=='number'||!Number.isSafeInteger(source_draft_version)||source_draft_version<1
   ||source_draft_version>2147483647)return null;
 return {publication_id,source_draft_version};
}

export function releaseRefKey(ref:ReleaseRef):string {
 return JSON.stringify([ref.object_type,ref.object_id,ref.publication_id,ref.source_draft_version]);
}
/** Refs owned by one retrieval registry; one release may span several. */
export interface ReleaseGroup{registry:RetrievalRegistry;refs:readonly ReleaseRef[]}
type SourceRef=Parameters<typeof lockSourceRetrievalRelease>[3][number];
/** Rows pinned after the shared Source closure (Projects, person, Space,
 * folders, roots, grants, channels): `extension` rows (sorted by key), then
 * `lineage` rows. See `lockRetrievalReleaseClosure` for the writer contract. */
type RowLock={key:string;phase:'extension'|'lineage';sql:string;params:unknown[]};
/** `ownershipRefs`/`ownershipLocks`/`ownershipProjects` are lock-only pins a
 * physical send or a managed tool reply adds (`pinSourceOwnership`): the Source
 * rows, Knowledge Source records, Claim anchors and Artifacts (with their
 * owning Projects) its canonical gate walks to resolve connections. They never
 * add content Projects. */
type Lineage={sourceRefs:SourceRef[];projects:string[];locks:RowLock[];fingerprint:unknown;incompleteSummaryId?:string;summaryDependencyProjects?:string[];ownershipRefs?:SourceRef[];ownershipLocks?:RowLock[];ownershipProjects?:string[];readerArtifacts?:string[]};
/** Two independent decisions of one closure: whether it pins the Source
 * ownership rows lineage resolution walks (`pin`), and whether its lineage
 * comparison includes each walked Claim's canonical edges (`claimEdges`). */
type LineageMode={pin:boolean;claimEdges:boolean};
const READ_ONLY:LineageMode={pin:false,claimEdges:false};

export class IncompleteSummaryReleaseClosure extends HttpError {
 constructor(){super(409,'Project summary lineage could not be pinned; read again');}
}

const EXTENSION_TABLE:Partial<Record<string,string>>={knowledge_item:'knowledge_items',note:'notes',claim:'claims',source:'sources'};
const PROVENANCE_TARGET:Partial<Record<string,string>>={knowledge_item:'knowledge',note:'note',memory_entry:'memory'};
const rowLock=(table:string,column:string,id:string):RowLock=>({key:`${table}:${id}`,phase:'extension',sql:`SELECT ${column} FROM ${table} WHERE space_id=$1 AND ${column}=$2 FOR SHARE`,params:[id]});
/** A Knowledge Source whose `sources` row a lineage read connections from: its
 * root joins the shared Source closure (step 2), its row the extension phase. */
const sourceRecordClosure=(ids:readonly string[])=>({
 refs:ids.map(object_id=>({object_type:'space_object' as const,object_id})),
 locks:ids.map(id=>rowLock('sources','object_id',id)),
});
/** A Claim whose `claim_sources` edges a lineage walked: its root joins the
 * shared Source closure (step 2), its `claims` row the extension phase and its
 * edges the lineage phase — the formal Claim writer's root → `claims` →
 * `claim_sources` order (`proposalApplier`, `lockMutationRoots`). */
const claimAnchorClosure=(ids:readonly string[])=>({
 refs:ids.map(object_id=>({object_type:'space_object' as const,object_id})),
 locks:ids.flatMap(id=>[rowLock('claims','object_id',id),
  {key:`claim_sources:${id}`,phase:'lineage' as const,sql:'SELECT id FROM claim_sources WHERE space_id=$1 AND claim_id=$2 ORDER BY id FOR SHARE',params:[id]}]),
});

/** Artifacts whose canonical `metadata_json` a lineage walk read
 * (`ObjectSourceLineage.artifacts`: an Artifact's own `source_connection_ids`
 * among it), sorted, with their owning Projects as read before any lock. Each
 * owning Project joins step 1 as a lock dependency only, never a content
 * Project, and each `artifacts` row the extension phase, after the Run, the
 * Source rows and the roots (an Artifact the Reader Artifact plan already
 * covers keeps that plan's earlier Source content-phase lock, before the Run).
 * The formal in-place matrix rewrite (`ensureEvidenceMatrix` in the synthesis
 * requeue, `ProjectResearchSynthesisCoordinator.queue`) runs only after
 * `advanceOperation` holds the owning Project `FOR UPDATE` and then the
 * Operation row (`lockOperationRow`), so it waits at the Project for a
 * reader's share, or holds it first and the reader, waiting in its Project
 * phase, rediscovers it. The rows' owning Projects are the recheck fingerprint. */
export type ArtifactOwnership={ids:string[];projects:string[];rows:{id:string;project_id:string|null}[]};
const NO_ARTIFACTS:ArtifactOwnership={ids:[],projects:[],rows:[]};
export async function discoverArtifactOwnership(db:Queryable,space:string,ids:readonly string[]):Promise<ArtifactOwnership>{
 const sorted=[...new Set(ids)].sort();
 if(!sorted.length)return {ids:[],projects:[],rows:[]};
 const rows=(await db.query<{id:string;project_id:string|null}>('SELECT id,project_id FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id',[space,sorted])).rows;
 return {ids:sorted,projects:[...new Set(rows.flatMap(r=>r.project_id?[r.project_id]:[]))].sort(),rows};
}
const artifactOwnershipLocks=(owned:ArtifactOwnership)=>owned.ids.map(id=>rowLock('artifacts','id',id));
async function assertArtifactOwnership(db:Queryable,space:string,owned:ArtifactOwnership){
 if(owned.ids.length&&canonical((await discoverArtifactOwnership(db,space,owned.ids)).rows)!==canonical(owned.rows))throw new HttpError(409,'Cited Artifact ownership changed; read again');
}
/** A caller's own lock plan outside a release closure (a Delivery or stored
 * preview with no Note group): the `artifacts` rows `FOR SHARE` in id order,
 * after its Run, Source rows and roots and before `claims`/`sources` rows (the
 * closure's sorted extension order), then the owners its Project phase took. */
export async function holdArtifactOwnership(db:Queryable,space:string,owned:ArtifactOwnership):Promise<void>{
 if(!owned.ids.length)return;
 await db.query('SELECT id FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE',[space,owned.ids]);
 await assertArtifactOwnership(db,space,owned);
}
async function artifactOwnershipClosure(db:Queryable,space:string,ids:readonly string[]){
 const owned=await discoverArtifactOwnership(db,space,ids);
 return {projects:owned.projects,locks:artifactOwnershipLocks(owned),rows:owned.rows};
}

/** The canonical content resource whose decision must be `full` before a
 * derived body may be released: a Thread's or Knowledge object's ontology
 * root, a Memory entry. Source rows are full-only in their adapter, and a
 * Project public summary is a reviewed Space-wide publication whose gate is
 * its live publication, active Project and Source policy. */
export function releaseRootResource(type:RetrievalObjectType):'space_object'|'memory'|null{
 if(type==='memory_entry')return 'memory';
 if(type==='source_item'||type==='extracted_evidence'||type==='project_public_summary')return null;
 return 'space_object';
}

/** The read dependencies each domain's adapter and release gate rest on. A
 * pinning closure (`mode.pin`: a physical send or a managed tool reply) also
 * pins every Claim anchor and Artifact the canonical lineage of a non-summary
 * ref walks (a summary's come from its citation lineage) and compares that
 * Claim set and those Artifacts' owning Projects on recheck. Only a closure with `mode.claimEdges` (a physical send, whose payload
 * was prepared from them) also compares each walked Claim's canonical edges.
 * Other closures (reports, read-only results, the managed tool reply) compare a
 * summary's Claim set, Source rows and connections, never its walked edges:
 * the edges are the physical send's and a Delivery's or preview's own locked
 * comparison, and a reply's own locked recheck reads the live connections.
 * Only a pinning closure compares a summary's walked Artifact ids (with their
 * owners); a report or read-only closure ignores which Artifacts a lineage
 * reached when its connections, Source rows and Claims are unchanged. */
async function discoverLineage(db:Queryable,space:string,registry:RetrievalRegistry,ref:ReleaseRef,mode:LineageMode=READ_ONLY):Promise<Lineage>{
 const own=await discoverOwnLineage(db,space,registry,ref,mode);
 if(!mode.pin||ref.object_type==='project_public_summary')return own;
 const lineageRef=retrievalLineageRef(ref);
 const walked=(await objectSourceLineage(db,space,[lineageRef])).get(sourcedObjectKey(lineageRef))??null;
 const claims=claimAnchorClosure(walked?.claims??[]);
 const artifacts=await artifactOwnershipClosure(db,space,walked?lineageArtifacts(walked.refs):[]);
 return {...own,ownershipRefs:claims.refs,ownershipLocks:[...claims.locks,...artifacts.locks],ownershipProjects:artifacts.projects,
  fingerprint:{own:own.fingerprint,claims:walked?walked.claims??[]:null,artifacts:artifacts.rows,
  ...(mode.claimEdges?{claimEdges:walked?walked.claimEdges??[]:null}:{})}};
}

/** What a closure compares of a summary's citation lineage: its walked Claim
 * edges only with `mode.claimEdges`, and the Artifact ids it walked only with
 * `mode.pin` (which also compares their owners): a report or read-only closure
 * keeps neither, so a formal Claim update moving evidence between Artifacts
 * that name the same connections is not drift for it. */
function comparedLineage(lineage:ObjectSourceLineage,mode:LineageMode){
 const {claimEdges,artifacts,...rest}=lineage;
 return {...rest,...(mode.claimEdges&&claimEdges?{claimEdges}:{}),...(mode.pin&&artifacts?{artifacts}:{})};
}

async function discoverOwnLineage(db:Queryable,space:string,registry:RetrievalRegistry,ref:ReleaseRef,mode:LineageMode):Promise<Lineage>{
 const {object_type:type,object_id:id}=ref;
 if(type==='source_item'||type==='extracted_evidence')return {sourceRefs:[ref],projects:[],locks:[],fingerprint:null};
 if(type==='inquiry_thread'){
  const row=(await db.query<{project_id:string;lifecycle_status:string}>('SELECT project_id,lifecycle_status FROM inquiry_threads WHERE space_id=$1 AND object_id=$2',[space,id])).rows[0]??null;
  return {sourceRefs:[{object_type:'space_object',object_id:id}],projects:row?[row.project_id]:[],locks:[rowLock('inquiry_threads','object_id',id)],fingerprint:row};
 }
 if(type==='project_public_summary'){
  const published=(await db.query<{id:string;source_draft_version:number;source_refs_json:unknown;status:string}>(
   `SELECT pub.id,pub.source_draft_version,pub.source_refs_json,p.status
      FROM project_public_summary_publications pub JOIN projects p ON p.id=pub.project_id AND p.space_id=pub.space_id
     WHERE pub.space_id=$1 AND pub.project_id=$2 AND p.deleted_at IS NULL`,[space,id])).rows[0]??null;
  const lineage=published?.status==='active'?(await citedSourceLineages(db,space,[published.source_refs_json]))[0]:null;
  const notes=[];
  for(const note of lineage?.notes??[]){
   const found=await discoverLineage(db,space,registry,{object_type:'note',object_id:note});
   notes.push({note,...found});
  }
  const versions=lineage?.summaryVersions??[];
  // Only a pinning closure reads the walked Artifacts' owning Projects.
  const owned=mode.pin?await artifactOwnershipClosure(db,space,lineage?.artifacts??[]):null;
  return {
   sourceRefs:[...(lineage?.connections??[]).map(object_id=>({object_type:'source_connection' as const,object_id})),...notes.flatMap(n=>n.sourceRefs)],
   ownershipRefs:[
    ...(lineage?.sourceRows?.items??[]).map(object_id=>({object_type:'source_item' as const,object_id})),
    ...(lineage?.sourceRows?.snapshots??[]).map(object_id=>({object_type:'source_snapshot' as const,object_id})),
    ...(lineage?.sourceRows?.evidence??[]).map(object_id=>({object_type:'extracted_evidence' as const,object_id})),
    ...sourceRecordClosure(lineage?.sourceRecords??[]).refs,
    ...claimAnchorClosure(lineage?.claims??[]).refs,
   ],
   ownershipLocks:[...sourceRecordClosure(lineage?.sourceRecords??[]).locks,...claimAnchorClosure(lineage?.claims??[]).locks,...owned?.locks??[]],
   ownershipProjects:owned?.projects??[],
   projects:[id,...notes.flatMap(n=>n.projects)],
   summaryDependencyProjects:versions.map(v=>v.projectId),
   readerArtifacts:notes.flatMap(n=>n.readerArtifacts??[]),
   locks:[rowLock('project_public_summary_publications','project_id',id),
    ...versions.map(v=>rowLock(summaryVersionTable(v.storage),'project_id',v.projectId)),
    ...notes.flatMap(n=>n.locks)],
   fingerprint:{published,lineage:lineage&&comparedLineage(lineage,mode),notes:notes.map(n=>[n.note,n.fingerprint]),...(owned?{artifacts:owned.rows}:{})},
   ...(!lineage?{incompleteSummaryId:id}:{}),
  };
 }
 // Knowledge and Memory: root, extension row, accepted provenance and claim sources.
 const object=await registry.adapterFor(type)?.loadCanonical(db,space,type,id);
 const target=PROVENANCE_TARGET[type];
 const provenance=target?(await db.query<{source_type:string;source_id:string;reader_artifact:string|null}>(
  `SELECT source_type,source_id,evidence_json->>'${SOURCE_LINEAGE_READER_ARTIFACT_KEY}' AS reader_artifact
     FROM provenance_links WHERE space_id=$1 AND target_type=$2 AND target_id=$3 ORDER BY source_type,source_id,id`,[space,target,id])).rows:[];
 const claimSources=type==='claim'?(await db.query<{source_object_id:string|null}>('SELECT source_object_id FROM claim_sources WHERE space_id=$1 AND claim_id=$2 ORDER BY source_object_id NULLS FIRST',[space,id])).rows:[];
 const connections=object?.sourceConnectionIds.slice().sort()??[];
 const claimRoots=claimSources.flatMap(c=>c.source_object_id?[c.source_object_id]:[]);
 const extension=EXTENSION_TABLE[type];
 const readerArtifacts=provenance.flatMap(p=>type==='note'&&p.source_type==='source_item'&&p.reader_artifact?[p.reader_artifact]:[]);
 return {
  sourceRefs:[{object_type:type==='memory_entry'?'memory':'space_object',object_id:id},...connections.map(c=>({object_type:'source_connection' as const,object_id:c})),
   ...provenance.filter(p=>['source_item','source_snapshot','extracted_evidence'].includes(p.source_type)).map(p=>({object_type:p.source_type as 'source_item',object_id:p.source_id})),
   ...claimRoots.map(c=>({object_type:'space_object' as const,object_id:c}))],
  projects:[],
  readerArtifacts,
  locks:[...(type==='claim'?claimAnchorClosure([id]).locks:extension?[rowLock(extension,'object_id',id)]:[]),...claimRoots.map(c=>rowLock('sources','object_id',c)),
   ...(target?[{key:`provenance_links:${target}:${id}`,phase:'lineage' as const,sql:'SELECT id FROM provenance_links WHERE space_id=$1 AND target_type=$2 AND target_id=$3 ORDER BY id FOR SHARE',params:[target,id]}]:[])],
  fingerprint:{connections,provenance,claimSources},
 };
}

/** Pin the complete current read closure of every ref in every group, once,
 * in ONE global order (all FOR SHARE):
 *
 *  1. Project audiences, sorted.
 *  2. Person, Space, folders, every Source/ontology/Memory root with its
 *     shares and grants, Source channels/subscriptions/windows (the shared
 *     Source closure, `lockSourceRetrievalRelease`).
 *  3. Extension rows of every domain, sorted by key: `notes`,
 *     `knowledge_items`, `claims`, `sources`, `inquiry_threads`,
 *     `project_public_summary_publications`. A physical send or a managed
 *     tool reply (`pinSourceOwnership`) also pins, for each cited summary, the Source
 *     item/snapshot/evidence rows and Knowledge Source roots (step 2) and
 *     `sources` rows (here) its lineage resolved connections from, and for
 *     every ref the Claim anchors its canonical lineage walks: roots (step 2),
 *     `claims` rows (here), `claim_sources` (step 4), and the Artifacts whose
 *     metadata it read: owning Projects (step 1), `artifacts` rows (here,
 *     after the Run); a Delivery with a Note group passes the same for its
 *     summary, Brief and ranked lineages (`sourceRecords`, `claims`,
 *     `artifacts`), and a stored preview for its ranked Notes
 *     (`sourceRecords`, `claims`; its own plan already holds their Artifacts).
 *  4. Accepted provenance and claim-source rows.
 *
 * Writer contract (a waits-for cycle needs a writer that X-locks two of these
 * rows in the opposite order; S/S never conflicts):
 *  - Root then extension — Note `writeNote`/body save and rollback
 *    (`noteRevisionService`), Note metadata CTE, project-role assignment,
 *    capture relocation; Knowledge update/archive and Claim update/archive
 *    (`lockMutationRoots`, then extension, then `claim_sources`; the apply
 *    authority replay first takes every referenced root — target, supersession
 *    target, subject, holder, evidence objects — `FOR UPDATE` sorted by id,
 *    after only `FOR SHARE` Project/Source rows); Source object
 *    update CTE; Inquiry operation admission (roots, then `inquiry_threads`).
 *    These follow 2 → 3 → 4 directly.
 *  - Extension then root — only the Inquiry Thread services (iteration,
 *    thread tree, problem facts, research pin). Each first takes the Thread's
 *    Project `FOR UPDATE` (`lockActiveProjectForMutation`), which conflicts
 *    with step 1's `FOR SHARE`, so a closure and such a writer serialize on the
 *    Project before either touches the Thread or its root.
 *  - Publication publish/revoke X-lock only the publication row here.
 *  - The Research Evidence Matrix rewrite (`ensureEvidenceMatrix`) X-locks
 *    its `artifacts` row only after its owning Project `FOR UPDATE` (step 1;
 *    the synthesis requeue's `advanceOperation` then takes its Operation
 *    row), never after a Run, Source row or extension row of this closure.
 *
 * Any mix of Note/Knowledge/Inquiry/Source/Project contributions therefore
 * takes one acyclic order. Discovery is authority-free; a lineage that changed
 * while waiting is a 409, never a second, unsorted closure. */
export async function lockRetrievalReleaseClosure(db:Queryable,space:string,user:string,groups:readonly ReleaseGroup[],additional:readonly SourceRef[]=[],additionalProjects:readonly string[]=[],artifactRoots:readonly string[]=[]):Promise<void>{
 await lockRetrievalReleaseBatch(db,[{space,user,groups,additional,additionalProjects,artifactRoots}]);
}

export interface RetrievalReleaseScope {
 space:string; user:string; groups:readonly ReleaseGroup[]; allowInactiveViewer?:true;
 additional?:readonly SourceRef[]; additionalProjects?:readonly string[]; artifactRoots?:readonly string[]; artifactBatch?:true;
 heldRooms?:HeldRooms;
 /** The preview's allowed content Project, excluding Projects held just to pin dependencies. */
 isolatedProjectId?:string;
 /** Pin caller authority after Project/Space/Folder locks and before Source roots. */
 beforeContent?:()=>Promise<void>;
 /** Roots the caller will also write (for example, a Memory read counter). */
 exclusiveRefs?:readonly SourceRef[];
 /** Pin the Source ownership rows used to resolve each ref's connection set:
  * a summary's item/snapshot/evidence rows and each Knowledge Source's root and
  * `sources` row, and every Claim anchor (root, `claims` row, `claim_sources`)
  * and Artifact (owning Project, `artifacts` row) the canonical lineage of each
  * ref walks. A physical send and a managed tool
  * reply, whose final read checks walk these rows, so a formal rebind
  * (`source.item.update`) or Evidence Matrix rewrite waits for commit or is
  * rediscovered. */
 pinSourceOwnership?:true;
 /** Also compare each walked Claim's canonical edges (`claimEdges`) on recheck,
  * independently of `pinSourceOwnership`: only a physical send, whose payload
  * was prepared from those edges. */
 compareClaimEdges?:true;
 /** Knowledge Sources whose `sources` rows the caller's own lineage read (a
  * Delivery's summaries, Briefs and ranked lineages): roots join the Source closure,
  * rows the extension phase. Their Projects are lock dependencies only, never
  * content Projects of an isolated Room. */
 sourceRecords?:readonly string[];
 /** Claim anchors the caller's own lineage walked (a Delivery's summaries,
  * Briefs and ranked lineages): roots join the Source closure, `claims` rows the
  * extension phase, `claim_sources` the lineage phase. Lock-only, like
  * `sourceRecords`; the caller compares its own lineage on recheck. */
 claims?:readonly string[];
 /** Artifacts whose metadata the caller's own lineage read (a Delivery's
  * summaries, Briefs and ranked lineages), as the caller discovered them before
  * its Project phase and Run (`discoverArtifactOwnership`): `artifacts` rows
  * join the extension phase and their owning Projects step 1, which the caller
  * already holds; lock-only. Once held, the rows' owners are compared with this
  * same snapshot, never with a re-read taken after the Run, so a move to `NULL`
  * or to another Project the caller holds is drift. */
 artifacts?:ArtifactOwnership;
 /** A report preflight keeps these summaries withheld while releasing other inputs. */
 incompleteSummaryIds?:Set<string>;
}
/** Cross-Space callers discover all lineage before any lock; the canonical
 * Source owner pins its phases globally, then all extensions and lineage. */
export async function lockRetrievalReleaseBatch(db:Queryable,scopes:readonly RetrievalReleaseScope[]):Promise<void>{
 const plans=[];
 const held=getReportReleasePlan(db);
 if(held){
  const normalize=(type:string)=>type==='memory_entry'?'memory':['knowledge_item','note','claim','source','inquiry_thread'].includes(type)?'space_object':type;
  for(const scope of scopes){
   const refs=[...scope.groups.flatMap(g=>g.refs),...(scope.additional??[]),...(scope.artifactRoots??[]).map(id=>({object_type:"artifact",object_id:id}))];
   if(scope.beforeContent||scope.pinSourceOwnership||scope.compareClaimEdges||scope.sourceRecords?.length||scope.claims?.length||scope.artifacts?.ids.length||scope.exclusiveRefs?.length||scope.additionalProjects?.length||scope.isolatedProjectId||refs.some(r=>!held.refs.has(r.object_type+":"+r.object_id)&&!held.refs.has(normalize(r.object_type)+":"+r.object_id)))throw new HttpError(409,"Report inputs changed; run again");
   if(refs.some(r=>r.object_type==='project_public_summary'&&held.incompleteSummaryIds.has(r.object_id)))throw new IncompleteSummaryReleaseClosure();
  }
  return;
 }
 for(const {space,user,groups,allowInactiveViewer,additional=[],additionalProjects=[],artifactRoots=[],artifactBatch,heldRooms,isolatedProjectId,beforeContent,exclusiveRefs,pinSourceOwnership,compareClaimEdges,sourceRecords=[],claims=[],artifacts:owned=NO_ARTIFACTS,incompleteSummaryIds} of [...scopes].sort((a,b)=>a.space.localeCompare(b.space))){
  const sorted=uniqueGroups(groups).map(g=>({...g,refs:[...g.refs].sort((a,b)=>(a.object_type+':'+a.object_id).localeCompare(b.object_type+':'+b.object_id))}));
  const mode:LineageMode={pin:!!pinSourceOwnership,claimEdges:!!compareClaimEdges};
  const discover=async()=>{const out:Lineage[]=[];for(const g of sorted)for(const r of g.refs)out.push(await discoverLineage(db,space,g.registry,r,mode));return out;};
  const before=await discover();
  const roots=[...new Set([...artifactRoots,...before.flatMap(l=>l.readerArtifacts??[])])].sort();
  const artifactPlan=roots.length?await (await import("../contentAccess/demotionReleaseClosure.js")).prepareArtifactReleaseClosure(db,{spaceId:space,userId:user},roots,heldRooms,artifactBatch):null;
  const records=sourceRecordClosure([...new Set(sourceRecords)].sort());
  const anchors=claimAnchorClosure([...new Set(claims)].sort());
  const locks=[...new Map([...before.flatMap(l=>[...l.locks,...(pinSourceOwnership?l.ownershipLocks??[]:[])]),...records.locks,...anchors.locks,...artifactOwnershipLocks(owned)].map(l=>[l.key,l])).values()].sort((a,b)=>a.key.localeCompare(b.key));
  const sourceRefs=[...before.flatMap(l=>[...l.sourceRefs,...(pinSourceOwnership?l.ownershipRefs??[]:[])]),...records.refs,...anchors.refs];
  const ownershipProjects=[...(pinSourceOwnership?before.flatMap(l=>l.ownershipProjects??[]):[]),...owned.projects];
  plans.push({space,user,allowInactiveViewer,additional,additionalProjects,ownershipProjects,owned,sourceRefs,discover,before,locks,artifactPlan,beforeContent,exclusiveRefs,incompleteSummaryIds,isolatedProjectId});
 }
 await lockSourceRetrievalReleaseBatch(db,plans.map(p=>({spaceId:p.space,userId:p.user,allowInactiveViewer:p.allowInactiveViewer,refs:[...p.sourceRefs,...p.additional,...(p.artifactPlan?.refs??[])],additionalProjects:[...new Set([...p.additionalProjects,...p.ownershipProjects,...p.before.flatMap(l=>[...l.projects,...(l.summaryDependencyProjects??[])]),...(p.artifactPlan?.projects??[])])].sort(),additionalFolders:p.artifactPlan?.folders,exclusiveRefs:p.exclusiveRefs,beforeContent:async()=>{await p.artifactPlan?.beforeContent();await p.beforeContent?.();}})));
 for(const p of plans)await p.artifactPlan?.afterContent();
 for(const phase of ['extension','lineage'] as const)for(const p of plans)for(const l of p.locks)if(l.phase===phase)await db.query(l.sql,[p.space,...l.params]);
 for(const p of plans){
  const current=await p.discover();
  if(canonical(p.before.map(l=>l.fingerprint))!==canonical(current.map(l=>l.fingerprint)))throw new HttpError(409,'Retrieval lineage changed; read again');
  await assertArtifactOwnership(db,p.space,p.owned);
  if(p.isolatedProjectId)await assertContentProjects(db,p.space,current,p.isolatedProjectId);
  // An unresolved citation can become readable after this check, but its
  // Project and version rows are outside the held lock set.
  for(const {incompleteSummaryId:id} of current){
   if(id===undefined)continue;
   if(!p.incompleteSummaryIds)throw new IncompleteSummaryReleaseClosure();
   p.incompleteSummaryIds.add(id);
  }
 }
}

/** The Projects and Reader Artifact Rooms to discover before taking the Run
 * lock. Reader authority and Projects reached by additional refs only affect locks. */
export async function retrievalReleaseAuthority(db:Queryable,space:string,groups:readonly ReleaseGroup[],additional:readonly SourceRef[]=[]){
 const lineage=await discoverRetrievalLineages(db,space,groups);
 const projects=await retrievalContentProjects(db,space,lineage);
 const readers=[...new Set(lineage.flatMap(l=>l.readerArtifacts??[]))].sort();
 const readerAuthority=readers.length
  ? await (await import('../contentAccess/demotionReleaseClosure.js')).artifactReleaseAuthority(db,space,readers)
  : {projects:[],rooms:[]};
 const additionalProjects=additional.length?await sourceRetrievalReleaseProjects(db,space,additional):[];
 return {projects,summaryDependencyProjects:lineage.flatMap(l=>l.summaryDependencyProjects??[]),readerAuthority,additionalProjects};
}

async function discoverRetrievalLineages(db:Queryable,space:string,groups:readonly ReleaseGroup[]){
 const lineage:Lineage[]=[];
 for(const group of uniqueGroups(groups))for(const ref of group.refs)lineage.push(await discoverLineage(db,space,group.registry,ref));
 return lineage;
}

/** The caller already holds the retrieval content locks for these refs. */
export async function assertIsolatedRetrievalProjects(db:Queryable,space:string,groups:readonly ReleaseGroup[],projectId:string){
 await assertContentProjects(db,space,await discoverRetrievalLineages(db,space,groups),projectId);
}

async function assertContentProjects(db:Queryable,space:string,lineage:readonly Lineage[],projectId:string){
 if((await retrievalContentProjects(db,space,lineage)).some(id=>id!==projectId)){
  throw new HttpError(409,"Isolated Room execution cannot receive another Project's context");
 }
}

function retrievalContentProjects(db:Queryable,space:string,lineage:readonly Lineage[]){
 return sourceRetrievalReleaseProjects(db,space,lineage.flatMap(l=>l.sourceRefs),[...new Set(lineage.flatMap(l=>l.projects))].sort());
}

const uniqueGroups=(groups:readonly ReleaseGroup[])=>groups.map(g=>({registry:g.registry,refs:[...new Map(g.refs.map(r=>[releaseRefKey(r),r])).values()]})).filter(g=>g.refs.length);

/** Lock-only dependencies of a caller's own walked lineage (a stored preview's
 * ranked Notes): the Source rows and connections it resolved, Knowledge Source
 * records and Claim anchors. They join the same ordered closure as the refs
 * (`additional`, `sourceRecords`, `claims`), never its content Projects, and
 * `recheck` compares that lineage again once the closure is held. */
export type ReleaseLineagePins={additional:readonly SourceRef[];sourceRecords:readonly string[];claims:readonly string[];recheck:()=>Promise<void>};
export type RetrievalReleaseOptions={rawMemory?:boolean;heldRooms?:HeldRooms;isolatedProjectId?:string;lineagePins?:ReleaseLineagePins};

/** The one current-audience check for a released or persisted retrieval
 * result, in the caller's transaction: pins the shared closure, then runs
 * `withheldPinnedReleaseRefs`. Returns how many refs are not releasable. */
export async function withheldReleaseRefs(tx:Queryable,identity:SpaceUserIdentity,groups:readonly ReleaseGroup[],auditReason:string|null,options:RetrievalReleaseOptions={}):Promise<number>{
 const unique=uniqueGroups(groups);
 try{
  const pins=options.lineagePins;
  await lockRetrievalReleaseBatch(tx,[{space:identity.spaceId,user:identity.userId,groups:unique,heldRooms:options.heldRooms,isolatedProjectId:options.isolatedProjectId,
   ...(pins?{additional:pins.additional,sourceRecords:pins.sourceRecords,claims:pins.claims}:{})}]);
 }catch(error){
  if(error instanceof IncompleteSummaryReleaseClosure)return 1;
  throw error;
 }
 await options.lineagePins?.recheck();
 return withheldPinnedReleaseRefs(tx,identity,unique,auditReason,options);
}

/** The release decision once the caller has pinned the closure of `groups`
 * (`lockRetrievalReleaseClosure`) in this transaction. Every ref needs: its
 * canonical root decision `full` (a Thread or Knowledge root's summary is not
 * its full content), its adapter's current read, and the search release gate
 * `revalidateForRelease` — canonical Source lineage and `sourcePolicyAllowsRead`
 * (consent, archive, owner) for the viewer. `canonical` runs that gate over
 * the canonical lineage without requiring a projection row (stored reports);
 * it records no read, so it requires `auditReason` null. Returns how many refs
 * are not releasable; a partially withheld result records no read. */
export async function withheldPinnedReleaseRefs(tx:Queryable,identity:SpaceUserIdentity,groups:readonly ReleaseGroup[],auditReason:string|null,options:{rawMemory?:boolean;canonical?:boolean;agentId?:string|null}={}):Promise<number>{
 if(options.canonical&&auditReason!==null)throw new Error('canonical release checks record no read');
 const unique=uniqueGroups(groups);
 let withheld=0;
 for(const g of unique)for(const ref of g.refs){
  const root=releaseRootResource(ref.object_type);
  if(root&&await contentDecisionFromDb(tx,identity,root,ref.object_id)!=='full'){withheld++;continue;}
  if(!options.rawMemory){
   const current=await g.registry.adapterFor(ref.object_type)?.revalidate(tx,identity.spaceId,ref.object_type,ref.object_id,identity.userId);
   const wrongPublication=(ref.publication_id!==undefined||ref.source_draft_version!==undefined)
    &&(current?.summaryPublication?.publication_id!==ref.publication_id||current?.summaryPublication?.source_draft_version!==ref.source_draft_version);
   if(!current||current.text===null||wrongPublication)withheld++;
  }
 }
 if(withheld||options.rawMemory)return withheld;
 const {RetrievalSearchService}=await import('./searchService.js');
 const viewer={spaceId:identity.spaceId,viewerUserId:identity.userId,agentId:options.agentId};
 for(const g of unique){const search=new RetrievalSearchService(tx,g.registry);const allowed=options.canonical?await search.revalidateCanonicalForRelease(viewer,g.refs):await search.revalidateForRelease(viewer,g.refs,null);withheld+=g.refs.filter(r=>!allowed.has(r.object_type+':'+r.object_id)).length;}
 if(withheld||auditReason===null)return withheld;
 for(const g of unique)await new RetrievalSearchService(tx,g.registry).revalidateForRelease(viewer,g.refs,auditReason);
 return 0;
}
