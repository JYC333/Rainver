import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/runRepositoryTypes.js";

export type AssertReadingPromotion = (
  db: Queryable,
  identity: SpaceUserIdentity,
  versionId: string,
  evaluationIds: unknown,
  target: { type: string; id: string | null },
) => Promise<void>;

export type LockReadingPromotionRun = (db: Queryable, run: RunRecord) => Promise<void>;
