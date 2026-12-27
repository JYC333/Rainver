import { requireReadingRunAuthority } from "../../runtimeContext/readingReadLocks.js";
import { readRunRecord } from "../../runs/runRecordRead.js";
import {lockActivePerson} from '../../access/activePerson.js';
import {lockProjectAudience} from '../../projects/access.js';
import { OperationalAlertService } from "../../notifications/operationalAlerts.js";
import {prepareThemeOriginals} from './themePreparation.js';
import {latestBusinessTime,validBusinessTime,safeBusinessCursor} from './watermark.js';
import {preflightGoalSource} from './preflight.js';
import {associateGoalItems} from './goalItems.js';
import {retainCollectedItems,retainSafely} from '../../informationCenter/library/intake.js';
import {queueCollectionAlertsSafely} from '../../informationCenter/alerts/queue.js';
import {queueGoalFollowUpExtraction} from './followUpExtraction.js';
import {applyTopicJudgment} from './topicJudgment.js';
import {BASELINE_MAX_PAGES,upstreamContinuation,goalItemsToWrite} from './selection.js';
import {trustedSearchMetadataOrigins} from './validation.js';
import {CustomSourceHandlerOutputSchema,SourcePolicyEnvelopeSchema} from '@rainver/protocol';
import type {ServerConfig} from '../../../config.js';
import {withTransaction} from '../../../db/tx.js';
import {HttpError,type Pool,type Queryable} from '../../routeUtils/common.js';
import {CustomSourceMaterializationService,type StoredSnapshotPdfs} from '../customSources/customSourceMaterializer.js';
import {PgCustomSourceHandlerRepository} from '../customSources/customSourceHandlerRepository.js';
import {requireGoal,activeGoalIntent,requireGoalSource,goalSourceFingerprint,type GoalRow} from './access.js';
import type {GoalExecutionResult} from './service.js';
import type {GoalBindingRow} from './worker.js';
import {lockGoal} from './transaction.js';
/** The canonical Source materializer is the only item writer. The business
 * cursor commits with accepted material; no retry rewrites successful history. */
export async function materializeGoalBatch(db:Pool,config:ServerConfig,g:GoalRow,b:GoalBindingRow,token:string,runId:string,run:GoalExecutionResult,history=false,settle?:(tx:Queryable,stats:{newItems:number;observedItems:number;unreadable:number})=>Promise<void>){
 const identity={spaceId:g.space_id,userId:g.owner_user_id};const output=CustomSourceHandlerOutputSchema.parse(run.output);
 // Collected PDFs are stored before the transaction that places them; what it does not place is given back.
 const knownItems=(q:Queryable)=>q.query<{id:string;source_external_id:string;source_uri:string|null;content_state:string;excerpt:string|null}>(`SELECT id,source_external_id,source_uri,content_state,excerpt FROM source_items WHERE space_id=$1 AND connection_id=$2 AND (source_external_id=ANY($3::varchar[]) OR source_uri=ANY($4::text[]))`,[g.space_id,b.spec_json.source_connection_id,output.items.map(i=>i.external_id),output.items.map(i=>i.source_uri)]);
 // A saved link can later acquire readable content; never overwrite a body
 // already saved or let repeated link-only samples rewrite reading history.
 const toWrite=(known:Awaited<ReturnType<typeof knownItems>>)=>({...output,items:goalItemsToWrite(output.items,known.rows,b.spec_json.implementation.kind==='agent_search'&&!g.project_id)});
 const store=output.items.some(i=>i.snapshots.length)?new CustomSourceMaterializationService(db,config,(await new PgCustomSourceHandlerRepository(db,config).getEffectiveSettings(identity)).runner):null;
 let storedPdfs:StoredSnapshotPdfs=new Map();
 if(store)storedPdfs=await store.storeSnapshotPdfs({run:{spaceId:g.space_id,sourceConnectionId:b.spec_json.source_connection_id},policyEnvelope:SourcePolicyEnvelopeSchema.parse(run.envelope),sandboxFilesRoot:run.filesRoot,output:toWrite(await knownItems(db))});
 try{return await withTransaction(db,async tx=>{
  const native=(await tx.query<{id:string}>(`SELECT result_json->>'native_run_id' AS id FROM source_goal_runs WHERE id=$1 AND space_id=$2`,[runId,g.space_id])).rows[0];
  if(native?.id){const nativeRun=await readRunRecord(tx, g.space_id,native.id);if(!nativeRun)throw new HttpError(409,'Native reading Run missing');await requireReadingRunAuthority(config)(tx,nativeRun);await (await import('../../prompts/reading/dispatch.js')).assertReadingRunDispatch(tx,nativeRun);}
  // A valid lease is not execution authority. The commit holds the Goal closure
  // in canonical order — Project audience, active person, Goal (`lockGoal`), binding, then the Source's
  // read authority — and re-verifies under it, so a pause/delete, Project writer
  // revocation, Source pause or consent change either commits first and refuses
  // this batch, or waits for it.
  if(g.project_id)await lockProjectAudience(tx,g.space_id,g.project_id);
  await lockActivePerson(tx,g.space_id,g.owner_user_id);
  await lockGoal(tx,g.id,'share',g.space_id);
  // Lock first: neither transaction-start now() nor a predicate evaluated
  // before waiting establishes a live lease after the lock was acquired.
  await tx.query(`SELECT id FROM source_goal_bindings WHERE id=$1 AND goal_id=$2 AND space_id=$3 FOR UPDATE`,[b.id,g.id,g.space_id]);
  const assertLease=async()=>{if(!(await tx.query(`SELECT id FROM source_goal_bindings WHERE id=$1 AND goal_id=$4 AND space_id=$5 AND lease_token=$2 AND revision=$3 AND lease_until>clock_timestamp()`,[b.id,token,b.revision,g.id,g.space_id])).rows.length)throw new HttpError(409,'Execution lease changed');};
  await assertLease();
  await (await import('../../runtimeContext/index.js')).lockSourceConnectionAuthority(tx,g.space_id,b.spec_json.source_connection_id,g.owner_user_id);
  // The work decision under the commit's own locks (ADR 0040), for every path that lands a batch (a collection, an
  // Agent search finishing later): a Project archived, a pause or a lost basis since the work started writes nothing, and
  // is told apart from a lost Source authority (checked next), so it pauses and revokes nothing.
  const refusedWrite=await (await import('../../access/workSubjects.js')).workCapabilityRefusal(tx,'source_goal',g.space_id,g.id,'write');if(refusedWrite)throw refusedWrite;
  const goal=await requireGoal(tx,identity,g.id,true);if(goal.status!=='running' || goal.active_version_id!==g.active_version_id)throw new Error('source_authority_revoked');
  const live=b.spec_json.implementation.kind==='agent_search'?await preflightGoalSource(tx,config,identity,await activeGoalIntent(tx,goal),b.spec_json):await requireGoalSource(tx,config,identity,await activeGoalIntent(tx,goal),b.spec_json);if(b.fixture_json?.authority_sha256 && b.fixture_json.authority_sha256!==goalSourceFingerprint(live))throw new Error('source_authority_revoked');
  const known=await knownItems(tx);
  const fresh=toWrite(known);
  const settings=await new PgCustomSourceHandlerRepository(tx,config).getEffectiveSettings(identity);
  const result=await new CustomSourceMaterializationService(tx,config,settings.runner).materialize({run:{runId,spaceId:g.space_id,sourceConnectionId:live.id,handlerVersionId:g.active_version_id!,goal:{projectId:g.project_id,...(b.spec_json.implementation.kind==='agent_search'?{resultProvenance:'agent_provided_unverified' as const}:{}),id:g.id,bindingId:b.id,bindingRevision:b.revision,implementationSha256:b.spec_json.implementation.kind==='isolated'?b.spec_json.implementation.sha256:null}},policyEnvelope:SourcePolicyEnvelopeSchema.parse(run.envelope),sandboxFilesRoot:run.filesRoot,rawOutputJson:fresh,recordHandlerRun:false,sourceKind:'source_goal',storedPdfs,metadataOnlyOrigins:trustedSearchMetadataOrigins(live.connector_key,b.spec_json.implementation,fresh)});
  if(result.status!=='succeeded')throw new Error('source_materialization_failed');
  // Items already stored for this connection were not rewritten above but still
  // belong to this goal's result; record membership for both in this transaction.
  const keep=new Set(output.items.map(i=>i.external_id)),keepUris=new Set(output.items.map(i=>i.source_uri));
  const memberIds:string[]=[...new Set<string>([...result.itemIds,...(run.memberItemIds??[]),...known.rows.filter(r=>keep.has(r.source_external_id)||r.source_uri!=null&&keepUris.has(r.source_uri)).map(r=>r.id)])];const insertedIds=await associateGoalItems(tx,{spaceId:g.space_id,goalId:g.id,versionId:goal.active_version_id!,bindingId:b.id,connectionId:live.id,goalRunId:runId,itemIds:memberIds});
  // The Source's capture policy queues the body extraction, as a Channel scan does (followUpExtraction.ts).
  await queueGoalFollowUpExtraction(tx,g,b,live.id,runId,memberIds);
  // The owner's Information Library keeps public originals of personal follows; it never fails this collection.
  await retainSafely(tx,t=>retainCollectedItems(t,{spaceId:g.space_id,itemIds:memberIds}));
  // Topic delivery and judgment are recorded with the membership, items and
  // cursor in this transaction; the binding's pre-update state defines baseline.
  // The first-collection window stays open across bounded batches until its
  // page is consumed; it is persisted in the cursor with this batch, so a
  // failed batch keeps it open. Bindings without the flag predate it.
  const windowState=b.cursor_json.baseline_window;
  const baseline=history||(windowState==='open'||windowState===undefined&&!b.last_success_at);
  const deliveredChanges=await applyTopicJudgment(tx,{spaceId:g.space_id,goalId:g.id,goalRunId:runId,bindingId:b.id,versionId:goal.active_version_id!,insertedIds,memberIds,baseline,previousWatermark:typeof b.cursor_json.watermark==='string'?b.cursor_json.watermark:null,includes:g.intent_json.includes??[],rules:(goal as {follow_json?:{rules?:{excluded_origins?:string[];excluded_terms?:string[]}}|null}).follow_json?.rules,signals:run.topicSignals});
  const newItems=insertedIds.length;
  // Information Center alerts (explicit rules first, then proactive urgency) are queued with this collection; never
  // for a backfill/history read or the first-collection baseline, and never failing the collection (alerts/queue.ts).
  if(!history&&!baseline)await queueCollectionAlertsSafely(tx,{spaceId:g.space_id,goalId:g.id,goalRunId:runId,insertedIds,signals:run.topicSignals});
  // One private, clearable pointer per Following, never one notice per Run/item.
  // Replays and unchanged checks do not re-surface a handled notification.
  if(!history&&(newItems>0||deliveredChanges>0))await new OperationalAlertService(tx).emit({
   kind:'following_updates',spaceId:g.space_id,userId:g.owner_user_id,
   title:'Your Following has new reading',message:'Open Reading to see new material and changes.',
   dedupeKey:`following:${g.id}:${g.owner_user_id}`,resurface:'changed',
   payload:{pointer_type:'following_updates',goal_id:g.id,project_id:g.project_id,collection_id:runId},
  });
  // Members recorded from already-stored rows advance the watermark by their
  // persisted publication time, never by re-reading handler output.
  const memberTimes=run.memberItemIds?.length?(await tx.query<{occurred_at:string|null}>(`SELECT occurred_at FROM source_items WHERE space_id=$1 AND id=ANY($2::varchar[])`,[g.space_id,run.memberItemIds])).rows.map(r=>r.occurred_at?new Date(r.occurred_at).toISOString():null):[];
  const base=latestBusinessTime([b.cursor_json.watermark,b.cursor_json.pending_watermark,...output.items.map(i=>i.published_at)]);
  const watermark=latestBusinessTime(memberTimes,base===null?-Infinity:Date.parse(base))??base;
  const {watermark:untrusted,pending_watermark:untrustedPending,...continuation}=safeBusinessCursor(run.cursor);
  const pendingPage=Number(run.cursor.remaining_count)>0 || run.cursor.unrecoverable_remainder===true;
  // The first-collection window ends only when this response is fully
  // committed and the upstream reports no further page (explicit contract,
  // bounded); a batch boundary inside one response is not the window's end.
  const pagesDone=Number(b.cursor_json.baseline_pages??0)+(pendingPage?0:1);
  const moreUpstream=!pendingPage&&upstreamContinuation(run.cursor)==='more'&&pagesDone<BASELINE_MAX_PAGES;
  const baselineWindow=!history&&baseline&&(pendingPage||moreUpstream)?'open':'complete';
  const windowCursor=baselineWindow==='open'?{baseline_window:'open',baseline_pages:pagesDone}:{baseline_window:'complete'};
  const {baseline_pages:_pages,...rest}=continuation as Record<string,unknown>;
  const cursor=pendingPage?{...rest,...(validBusinessTime(b.cursor_json.watermark)?{watermark:b.cursor_json.watermark}:{}),pending_watermark:watermark,...windowCursor}:{...rest,...(watermark===null?{}:{watermark}),...windowCursor};
  if(run.cursor.unrecoverable_remainder===true)await tx.query(`UPDATE source_goal_bindings SET gaps_json=gaps_json || $2::jsonb WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(gaps_json) gap WHERE gap->>'reason'='source_recipe_truncated' AND gap->>'revision'=$3)`,[b.id,JSON.stringify([{from:{watermark:b.cursor_json.watermark??null},at:new Date().toISOString(),status:'unrecoverable',reason:'source_recipe_truncated',recoverable:false,revision:String(b.revision)}]),String(b.revision)]);
  if(!history)await tx.query(`UPDATE source_goal_bindings SET cursor_json=$3,status='active',failures=0,fixture_json=COALESCE(fixture_json,'{}'::jsonb)-'collection_error',last_success_at=now(),retry_at=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2`,[b.id,token,cursor]);
  const unreadable=history?0:await prepareThemeOriginals(tx,config,identity,g.id,memberIds,runId);
  // Lease must still be live at the final commit decision, not only admission.
  // The binding lock prevents replacement/renewal until this transaction ends.
  await assertLease();
  if(settle)await settle(tx,{newItems,observedItems:result.itemIds.length,unreadable});
  return {...result,goal_items_new:newItems,...(unreadable?{originals_not_readable:unreadable}:{}),cursor:history?b.cursor_json:cursor};
 });}finally{await store?.giveBack(storedPdfs.values());}
}
