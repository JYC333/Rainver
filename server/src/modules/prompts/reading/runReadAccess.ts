import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { deepReadOf } from "../../sources/deepReading/runContract.js";
import { sourceCollectionContextOf } from "../../sources/goals/collectionRunContract.js";
import { assertReadingAudience } from "../../sources/readingMethods/audienceAccess.js";
import type { readingContexts } from "../../sources/readingMethods/contextRead.js";
import type { assertGenerationReadable } from "./generationAuthority.js";
import { generationOf } from "./generationContract.js";
import { readingRunDependencies } from "./runReadDependencies.js";
import { readingMethodOf } from "./runtime.js";
import type { assertReadingTrialReadable } from "./trials.js";
import { trialContext } from "./trialContract.js";

interface ReadingRunReadChecks extends Pick<ReturnType<typeof readingContexts>, "readingProjectContext" | "assertReadingRunEgress"> {
  assertDeepReadingAccess: ReturnType<typeof import("../../sources/deepReading/historyAccess.js").deepReadingChecks>["assertDeepReadingAccess"];
  assertSourceCollectionContext: (db: Queryable, run: RunRecord) => Promise<void>;
  assertGenerationReadable: typeof assertGenerationReadable;
  assertReadingTrialReadable: typeof assertReadingTrialReadable;
}

export async function readingRunReadableWith(
 { readingProjectContext, assertReadingRunEgress, assertDeepReadingAccess, assertSourceCollectionContext,
   assertGenerationReadable, assertReadingTrialReadable }: ReadingRunReadChecks,
 db:Queryable,run:RunRecord,viewerUserId?:string){
 if(viewerUserId && (trialContext(run)||readingMethodOf(run)||generationOf(run)||sourceCollectionContextOf(run)) && viewerUserId!==run.instructed_by_user_id)return false;
 try{if(sourceCollectionContextOf(run))await assertSourceCollectionContext(db,run);else if(deepReadOf(run))await assertDeepReadingAccess(db,run);else if(generationOf(run))await assertGenerationReadable(db,{spaceId:run.space_id,userId:viewerUserId??run.instructed_by_user_id!},run);else if(trialContext(run))await assertReadingTrialReadable(db,run);else if(readingMethodOf(run)){const deps=await readingRunDependencies(db,run);const identity={spaceId:run.space_id,userId:run.instructed_by_user_id!};await readingProjectContext(db,identity,deps!.projectId);await assertReadingAudience(db,identity,null,deps!.itemId,deps!.connectionId);await assertReadingRunEgress(db,run,deps!.connectionId,deps!.projectId);}return true;}
 catch(e){if(e instanceof HttpError&&[403,404,409,422].includes(e.statusCode))return false;throw e;}
}
