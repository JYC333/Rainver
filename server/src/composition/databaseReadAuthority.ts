import { workspaceChangesForRuns } from "../modules/projectFolders/workspaceReadModel.js";
import { monitoringExecutionBasis } from "../modules/projects/monitoring/budget.js";
import { MonitoringAdmissionError } from "../modules/projects/monitoring/admission.js";
import { PgDailyReportSettingsRepository } from "../modules/dailyReports/repository.js";
import { projectRuleWriteAdmitted } from "../modules/sources/gmail/gmailProjectRules.js";
import { getDbPool, getOperationAuditPool, type Pool } from "../db/pool.js";
import { bindDatabaseReadAuthority, bindReadAuthority, type DatabaseReadAuthority } from "../db/readAuthority.js";
import type { Queryable } from "../modules/routeUtils/common.js";
import { coreDataTools } from "./coreDataTools.js";
import {
  decideContent, decideContentWithRelease, domainRunReadGate, personalAggregatedRetrievalRegistry,
  pinReportReleaseBatch, readableInternalOrigins, retrievalArtifactWithheld, settleRetrievalArtifact,
} from "./runReadAuthority.js";

const authority: DatabaseReadAuthority = Object.freeze({
  run: Object.freeze(domainRunReadGate),
  workspaceChangesForRuns,
  projectRuleWriteAdmitted,
  monitoringWorkRefusal: async (...args: Parameters<typeof monitoringExecutionBasis>) => {
    try {
      await monitoringExecutionBasis(...args);
      return null;
    } catch (error) {
      if (!(error instanceof MonitoringAdmissionError)) throw error;
      return error.reason;
    }
  },
  dailyReportSettings: (db: Queryable, spaceId: string, userId: string) =>
    new PgDailyReportSettingsRepository(db).get(spaceId, userId),
  content: decideContent,
  contentWithRelease: decideContentWithRelease,
  retrievalArtifactWithheld,
  settleRetrievalArtifact,
  pinReportReleaseBatch,
  readableInternalOrigins,
  personalRetrievalRegistry: personalAggregatedRetrievalRegistry,
  coreDataTools: coreDataTools(),
});

export function composeDatabaseReadAuthority(pool: Pool): Pool {
  bindDatabaseReadAuthority(pool, authority);
  return pool;
}

/** Operation releases use a separate reserved pool and the same live read authority. */
export function composeServerDatabaseReadAuthority(databaseUrl: string): void {
  composeDatabaseReadAuthority(getDbPool(databaseUrl));
  composeDatabaseReadAuthority(getOperationAuditPool(databaseUrl));
}

/** Explicit assembly for an embedded caller's standalone query port. */
export function composeDatabaseReadPort<T extends Queryable>(db: T): T {
  return bindReadAuthority(db, authority);
}
