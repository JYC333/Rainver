import type { ReaderOrigin } from "@rainver/protocol";

/** The Run whose model wrote something for the person. It is kept for the record and never shown. */
export interface AgentMark { runId: string }

/** The values of `origin` and `origin_run_id`. */
export const originOf = (agent?: AgentMark): [origin: ReaderOrigin, runId: string | null] => agent ? ["agent", agent.runId] : ["person", null];
