import type { workspaceChangesForRuns } from "../modules/projectFolders/workspaceReadModel.js";
import type { monitoringExecutionBasis } from "../modules/projects/monitoring/budget.js";
import type { MonitoringAdmissionReason } from "../modules/projects/monitoring/admission.js";
import type { PgDailyReportSettingsRepository } from "../modules/dailyReports/repository.js";
import type { projectRuleWriteAdmitted } from "../modules/sources/gmail/gmailProjectRules.js";
import type { Pool } from "pg";
import type { Queryable } from "../modules/routeUtils/common.js";
import type { DecideContent, DecideContentWithRelease } from "../modules/access/contentAccessQuery.js";
import type { RetrievalRegistry } from "../modules/retrieval/registry.js";
import type { retrievalArtifactWithheld, SettleRetrievalArtifact } from "../modules/retrieval/artifactRelease.js";
import type { PinReportReleaseBatch } from "../modules/retrieval/reportReleaseBatch.js";
import type { ReadInternalOrigins } from "../modules/retrieval/lineageReadTypes.js";
import type { DomainRunReadGate } from "../modules/runs/visibleRunRead.js";
import type { CoreDataTool } from "../modules/plugins/coreDataTools.js";

export interface DatabaseReadAuthority {
  readonly workspaceChangesForRuns: typeof workspaceChangesForRuns;
  readonly monitoringWorkRefusal: (...args: Parameters<typeof monitoringExecutionBasis>) => Promise<MonitoringAdmissionReason | null>;
  readonly dailyReportSettings: (db: Queryable, spaceId: string, userId: string) => ReturnType<PgDailyReportSettingsRepository["get"]>;
  readonly projectRuleWriteAdmitted: typeof projectRuleWriteAdmitted;
  readonly run: DomainRunReadGate;
  readonly content: DecideContent;
  readonly contentWithRelease: DecideContentWithRelease;
  readonly retrievalArtifactWithheld: typeof retrievalArtifactWithheld;
  readonly settleRetrievalArtifact: SettleRetrievalArtifact;
  readonly pinReportReleaseBatch: PinReportReleaseBatch;
  readonly readableInternalOrigins: ReadInternalOrigins;
  readonly personalRetrievalRegistry: RetrievalRegistry;
  readonly coreDataTools: readonly CoreDataTool[];
}

const readAuthority = Symbol("database read authority");
type BoundReadAuthority = { readonly [readAuthority]?: DatabaseReadAuthority };

export function getDatabaseReadAuthority(db: Queryable): DatabaseReadAuthority | undefined {
  return (db as BoundReadAuthority)[readAuthority];
}

export function requireDatabaseReadAuthority(db: Queryable): DatabaseReadAuthority {
  const authority = getDatabaseReadAuthority(db);
  if (!authority) throw new Error("Database read authority has not been composed for this entry");
  return authority;
}

export function bindReadAuthority<T extends Queryable>(db: T, authority: DatabaseReadAuthority): T {
  const existing = getDatabaseReadAuthority(db);
  if (existing === authority) return db;
  if (existing) throw new Error("Database read authority is already composed for this entry");
  Object.defineProperty(db, readAuthority, { value: authority });
  return db;
}

/** Only the host entry binds authority. Each checkout inherits its pool's immutable binding. */
export function bindDatabaseReadAuthority(pool: Pool, authority: DatabaseReadAuthority): void {
  if (getDatabaseReadAuthority(pool) === authority) return;
  bindReadAuthority(pool, authority);
  pool.on("acquire", client => bindReadAuthority(client, authority));
}

/** Bind a host-created port without replacing the transaction or exposing its client. */
export function inheritDatabaseReadAuthority<T extends Queryable>(owner: Queryable, port: T): T {
  const authority = getDatabaseReadAuthority(owner);
  if (authority) bindReadAuthority(port, authority);
  return port;
}
