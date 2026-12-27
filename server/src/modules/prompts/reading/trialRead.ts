import { EvolutionAssetRefusal } from "../../evolution/assetRefusal.js";
import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../../routeUtils/common.js";
import type { readingContexts } from "../../sources/readingMethods/contextRead.js";
import { sha256Json } from "../hash.js";
import { readingAsset } from "./access.js";
import type { assertGenerationReadable } from "./generationAuthority.js";
import { readingDependencyRuns } from "./runReadDependencies.js";
import type { assertSampleAuthority } from "./sampleAuthority.js";
import { PAIR_EVALUATOR, trialContext, type PairRow, type PairRef } from "./trialContract.js";

export async function authorizedPair(db:Queryable,identity:SpaceUserIdentity,id:string){
 const info=(await db.query(`SELECT a.asset_key FROM evolvable_asset_evaluation_runs e JOIN evolvable_assets a ON a.id=e.asset_id WHERE e.id=$1 AND e.space_id=$2 AND e.created_by_user_id=$3`,[id,identity.spaceId,identity.userId])).rows[0];if(!info||!['reading.project_investigation','prompt.revision.method'].includes(String(info.asset_key)))throw new HttpError(404,'Comparison not found');const asset=await readingAsset(db,identity,true,String(info.asset_key));const row=(await db.query<PairRow>(`SELECT * FROM evolvable_asset_evaluation_runs WHERE id=$1 AND asset_id=$2 AND space_id=$3 AND created_by_user_id=$4 AND evaluator_version=$5`,[id,asset.id,identity.spaceId,identity.userId,PAIR_EVALUATOR])).rows[0];if(!row)throw new HttpError(404,'Comparison not found');
 return {row,ref:row.eval_suite_ref_json as PairRef};
}
interface TrialReadChecks extends Pick<ReturnType<typeof readingContexts>, "readingItemContext" | "assertReadingRunEgress"> {
  assertGenerationReadable: typeof assertGenerationReadable;
  assertSampleAuthority: typeof assertSampleAuthority;
}

export async function assertReadingTrialReadableWith(
 { readingItemContext, assertReadingRunEgress, assertGenerationReadable, assertSampleAuthority }: TrialReadChecks,
 db:Queryable,run:RunRecord){
 const trial=trialContext(run);if(!trial)return;
 const identity={spaceId:run.space_id,userId:run.instructed_by_user_id!};const {row,ref}=await authorizedPair(db,identity,trial.evaluation_id);
 const versions=(await db.query<{id:string;content_hash:string}>(`SELECT id,content_hash,version FROM evolvable_asset_versions WHERE id=ANY($1::varchar[])`,[[row.baseline_version_id,row.candidate_version_id]])).rows;
 if(versions.find(v=>v.id===row.baseline_version_id)?.content_hash!==ref.baseline_hash||versions.find(v=>v.id===row.candidate_version_id)?.content_hash!==ref.candidate_hash)throw new EvolutionAssetRefusal(409,'Comparison versions changed');
 const ctx=await readingItemContext(db,identity,ref.item_id,ref.project_id);
 for(const parent of (await readingDependencyRuns(db,run)).slice(1)){const root=await assertGenerationReadable(db,identity,parent);await assertReadingRunEgress(db,run,root.source?.id??null);}

 const sample=(await db.query(`SELECT input_json FROM evaluation_cases WHERE id=$1 AND space_id=$2 AND status='active'`,[ref.case_id,identity.spaceId])).rows[0];if(!sample||sha256Json(sample.input_json)!==ref.case_hash)throw new EvolutionAssetRefusal(409,'Sample changed');
 await assertSampleAuthority(db,identity,ctx,sample.input_json,false);
 await assertReadingRunEgress(db,run,ctx.source?.id??null,ctx.projectId);
}
