import { readingRunDependencies } from "./runReadDependencies.js";
import { EvolutionAssetRefusal } from "../../evolution/assetRefusal.js";
import {readingRunContext} from '../../sources/readingMethods/followingContext.js';
import {generationOf} from './generationContract.js';
import {assertGenerationDispatch} from './generationAuthority.js';
import {getDbPool} from '../../../db/pool.js';
import type {ServerConfig} from '../../../config.js';
import type {RunRecord} from '../../runs/repository.js';
import type {Queryable} from '../../routeUtils/common.js';
import {assertClosedReadingContext} from './closedContextAccess.js';
import {HttpError} from '../../routeUtils/common.js';
import {readingMethodOf,assertFrozenReadingMethod} from './runtime.js';
import {trialContext,assertReadingTrialRun} from './trials.js';
import { assertReadingAudience, assertReadingRunEgress } from "../../sources/readingMethods/context.js";
import { deepReadOf, deepReadingContext, assertDeepReadingAccess } from "../../sources/deepReading/contract.js";
import { sourceCollectionContextOf, assertSourceCollectionContext } from "../../sources/goals/collectionContext.js";
export async function assertReadingRunDispatch(db:Queryable,run:RunRecord){
 await (await import('../../sourceAnnotation/dispatch.js')).assertAnnotationRunDispatch(db,run);
 if(generationOf(run)){await assertGenerationDispatch(db,run);return;}
 if(trialContext(run)){await assertReadingTrialRun(db,run);return;}
 if(sourceCollectionContextOf(run)){await assertSourceCollectionContext(db,run);return;}
 const frozen=readingMethodOf(run);if(!frozen)return;
 const deep=deepReadOf(run);if(deep){await assertClosedReadingContext(db,run.space_id,run.id,deep.project_id);await assertDeepReadingAccess(db,run);const id=(run.contract_snapshot_json as {workflow_input_json:{material_processing:{item_id:string}}}).workflow_input_json.material_processing.item_id;await assertFrozenReadingMethod(db,frozen,await deepReadingContext(db,{spaceId:run.space_id,userId:run.instructed_by_user_id!},deep.project_id,id,deep.following));return;}
 await assertClosedReadingContext(db,run.space_id,run.id,frozen.project_id);
 const deps=await readingRunDependencies(db,run);if(!deps)throw new HttpError(403,'Reading dependencies missing');
 const identity={spaceId:run.space_id,userId:run.instructed_by_user_id!};
 const audience=deps.itemId?(await db.query('SELECT visibility,owner_user_id FROM source_items WHERE id=$1 AND space_id=$2',[deps.itemId,run.space_id])).rows[0]:(await db.query('SELECT visibility,owner_user_id FROM source_connections WHERE id=$1 AND space_id=$2',[deps.connectionId,run.space_id])).rows[0];
 await assertFrozenReadingMethod(db,frozen,await readingRunContext(db,identity,run,frozen.project_id,audience?.visibility==='private'&&audience.owner_user_id===identity.userId));
 if(frozen.project_id){const binding=deps.itemId?(await db.query('SELECT project_id FROM source_items WHERE id=$1 AND space_id=$2',[deps.itemId,run.space_id])).rows[0]:(await db.query('SELECT project_id FROM source_connections WHERE id=$1 AND space_id=$2',[deps.connectionId,run.space_id])).rows[0];if(binding?.project_id!==frozen.project_id)throw new EvolutionAssetRefusal(409,'Reading output Project scope changed');}
 await assertReadingAudience(db,identity,null,deps.itemId,deps.connectionId);
 await assertReadingRunEgress(db,run,deps.connectionId,frozen.project_id);
}
export async function assertReadingDispatch(config:ServerConfig,run:RunRecord){if(!trialContext(run)&&!readingMethodOf(run)&&!generationOf(run)&&!sourceCollectionContextOf(run))return;if(!config.databaseUrl)throw new HttpError(403,'Reading execution requires canonical storage');await assertReadingRunDispatch(getDbPool(config.databaseUrl),run);}
export { readingDependencyRuns, readingRunDependencies } from "./runReadDependencies.js";
