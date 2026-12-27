import { assertRevisionProviderReadable } from "./revisionProvider.js";
import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../../routeUtils/common.js";
import { assertReadingConnectionEgress } from "../../sources/readingMethods/connectionEgress.js";
import { normalizeVersionScopeForWrite } from "../../evolution/assetAccess.js";
import { readingAsset } from "./access.js";
import { generationOf } from "./generationContract.js";
import type { readingMethodContextWith } from "./methodReadContext.js";

/** History authorization is distinct from re-execution freshness. No original body or brief enters this Run. */
export async function assertGenerationReadableWith(
  readingMethodContext: (db: Queryable, identity: SpaceUserIdentity, itemId: string | null | undefined, projectId?: string | null) => ReturnType<typeof readingMethodContextWith>,
  db: Queryable, identity: SpaceUserIdentity, run: RunRecord) {
  const ref = generationOf(run);
  if (!ref || run.space_id !== identity.spaceId || run.instructed_by_user_id !== identity.userId) throw new HttpError(404, 'Generation not found');
  if (!(typeof ref.item_id === 'string' && ref.item_id.length > 0) && !(ref.item_id === null && ref.scope_only === true)) throw new HttpError(403, 'Generation context is missing');
  await readingAsset(db, identity,true,ref.target_key);
  const ctx = await readingMethodContext(db, identity, ref.item_id, ref.project_id);
  if (ctx.projectId !== ref.project_id) throw new HttpError(403, 'Generation scope changed');
  await normalizeVersionScopeForWrite(db, identity, ref.project_id ? 'project' : 'space', ref.project_id ?? identity.spaceId);
  if(ref.provider&&(run.execution_kind!=='provider_task'||(run.model_provider_id&&run.model_provider_id!==ref.provider.id)))throw new HttpError(403,'Generation ProviderTask destination mismatch');
  if(ref.provider) await assertRevisionProviderReadable(db,identity,ref.provider,ctx.source?.id??null);
  else await assertReadingConnectionEgress(db, run, ctx.source?.id ?? null);
  return ctx;
}
