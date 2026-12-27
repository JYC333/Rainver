import type { RunOrchestrationService } from "./orchestrationService.js";
import { briefingRunContext } from "./briefingRunContract.js";
import { isReadingMethodRun } from "./runAccessProjection.js";
import { materialItemContext, nativeCollectionContext } from "./sourceRunContract.js";
import { objectValue } from "../routeUtils/values.js";
import type { RunSettlementPort } from "./finalizationService.js";
import type { diagnoseNoteRecallTerms, noteRecallTask, recallNote } from "../agents/noteRecall.js";
import type { ServerConfig } from "../../config.js";
import type { AgentRunRecord, Queryable, RunRecord } from "./runRepositoryTypes.js";

type GmailDigestRefusal =
  | "gmail_digest_unavailable"
  | "gmail_digest_rule_changed"
  | "gmail_digest_audience_outside_project"
  | "gmail_digest_audience_not_owner"
  | "gmail_digest_agent_not_in_project";

type RunCancellation = RunOrchestrationService["cancelRun"];

interface RunExecutionPolicy {
  prepareRoomResume(db: Queryable, run: AgentRunRecord, roomId: string | null): Promise<boolean>;
  cancelRun: RunCancellation;
  assertSourceDispatch(run: RunRecord): Promise<void>;
  assertBriefingDispatch(run: RunRecord): Promise<void>;
  assertReadingDispatch(run: RunRecord): Promise<void>;
  assertKnowledgeExtractionDispatch(run: AgentRunRecord): Promise<void>;
  settlement(db: Queryable): RunSettlementPort;
  assertWorkDocsDispatch(db: Queryable, run: RunRecord): Promise<void>;
  assertReaderQuestionDispatch(db: Queryable, run: RunRecord): Promise<void>;
  noteRecall: {
    task: typeof noteRecallTask;
    diagnoseTerms: typeof diagnoseNoteRecallTerms;
    recall: typeof recallNote;
  };
  settleGmailDigest<T>(
    db: Queryable,
    run: RunRecord,
    reply: string | null,
    deliver: (db: Queryable, reply: string) => Promise<T>,
  ): Promise<T | null>;
  admitGmailDigest(db: Queryable, identity: { spaceId: string; ownerUserId: string; runId: string }): Promise<
    { ok: true; grantId: string } | { ok: false; code: GmailDigestRefusal }
  >;
}

const bindings = new WeakMap<ServerConfig, RunExecutionPolicy>();

export function bindRunExecutionPolicy(config: ServerConfig, policy: RunExecutionPolicy): void {
  if (!bindings.has(config)) bindings.set(config, policy);
}

export function runExecutionPolicy(config: ServerConfig | undefined): RunExecutionPolicy {
  const policy = config && bindings.get(config);
  if (!policy) throw new Error("Run execution policy is not composed for this server configuration");
  return policy;
}

/** Admit extraction on the canonical live authority before it can reach an adapter. */
export async function assertKnowledgeExtractionRunDispatch(config: ServerConfig, run: AgentRunRecord): Promise<void> {
  if (objectValue(objectValue(run.contract_snapshot_json).workflow_input_json).kind !== "knowledge_candidate_extraction") return;
  await runExecutionPolicy(config).assertKnowledgeExtractionDispatch(run);
}

/** Recheck the owning Source policy at each canonical dispatch boundary. */
export async function assertSourceRunDispatch(config: ServerConfig | undefined, run: RunRecord): Promise<void> {
  if (!materialItemContext(run) && !nativeCollectionContext(run)) return;
  if (!config) throw new Error("source_native_context_refused");
  await runExecutionPolicy(config).assertSourceDispatch(run);
}

/** Dispatch checks run in the same order on the queued and bound Run. */
export async function assertDomainRunDispatch(config: ServerConfig, run: RunRecord): Promise<void> {
  await assertSourceRunDispatch(config, run);
  if (briefingRunContext(run)) await runExecutionPolicy(config).assertBriefingDispatch(run);
  const workflow = (run.contract_snapshot_json as { workflow_input_json?: { source_collection?: unknown } } | null)
    ?.workflow_input_json;
  if (isReadingMethodRun(run) || workflow?.source_collection) await runExecutionPolicy(config).assertReadingDispatch(run);
}

/** Stops the Run through the server's canonical process and settlement wiring. */
export function cancelComposedRun(config: ServerConfig, input: Parameters<RunCancellation>[0]): ReturnType<RunCancellation> {
  return runExecutionPolicy(config).cancelRun(input);
}
