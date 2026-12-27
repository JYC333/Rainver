import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { isWorkDocsAgentRun, workDocsRunModel } from "../projectWorkDocs/agentRunContract.js";
import { readerQuestionOf } from "./readerQuestionContract.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { runExecutionPolicy } from "./executionPolicyRuntime.js";
import { RunPreparationError } from "./orchestrationErrors.js";
import type { RunRecord } from "./repository.js";

/*
 * An Agent Run that only answers: one closed request, no tool, no account, no
 * persona or memory of the Agent, a runtime state of its own and one model.
 * Two kinds exist: organising work documents, and a question about a PDF.
 */

type Contract = { contract_snapshot_json?: unknown };

export const isClosedAnswerRun = (run: Contract): boolean => isWorkDocsAgentRun(run) || readerQuestionOf(run) !== null;

/** The one model such a Run may use; null for its Agent's default and for any other Run. */
export const closedAnswerModel = (run: Contract): string | null => workDocsRunModel(run) ?? readerQuestionOf(run)?.model.value ?? null;

/** What each kind asks again before every step toward the Agent. The caller holds no lock on the Run. */
export async function assertClosedAnswerDispatch(db: Queryable, run: RunRecord, config: ServerConfig | undefined): Promise<void> {
  if (isWorkDocsAgentRun(run)) {
    if (!config) throw new RunPreparationError("closed_answer_rejected", "A work-document Run needs the server's configuration.");
    await runExecutionPolicy(config).assertWorkDocsDispatch(db, run);
  } else if (readerQuestionOf(run)) {
    if (!config) throw new RunPreparationError("reader_question_refused", "A question about a PDF needs the server's configuration.");
    await runExecutionPolicy(config).assertReaderQuestionDispatch(db, run);
  }
}

export async function assertClosedAnswerMayStart(config: ServerConfig, run: RunRecord): Promise<void> {
  if (!isClosedAnswerRun(run)) return;
  if (!config.databaseUrl) throw new RunPreparationError("closed_answer_rejected", "This Run needs canonical storage");
  await withQueryableTransaction(getDbPool(config.databaseUrl), (tx) => assertClosedAnswerDispatch(tx, run, config));
}
