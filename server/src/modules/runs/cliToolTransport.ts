import {operationRuntime} from '../systemActions/operations/runtime.js';
import {dispatchRunOperation} from './operationToolDispatch.js';
import {OperationToolResponse} from '../systemActions/operations/agentResult.js';
import {loadSystemActionRegistry} from '../systemActions/registry.js';
import {BOUNDED_HISTORY_TOOLS} from '../sessions/conversationHistoryTools.js';
import type { CanonicalToolDefinition } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import {
  SystemActionDispatcher,
  type SystemActionDispatcherDeps,
} from "../systemActions/systemActionDispatcher.js";
import type { AgentRunRecord } from "./repository.js";
import { withRunToolRequest, type RunToolRequestFacts } from "./runToolRequest.js";

export class CliAgentToolTransport {
  constructor(
    private readonly config: ServerConfig,
    private readonly deps: SystemActionDispatcherDeps = {},
  ) {}

  async list(run: AgentRunRecord): Promise<CanonicalToolDefinition[]> {
    this.assertActive(run);
    const dispatcher = await SystemActionDispatcher.create(this.config, run, this.deps);
    return dispatcher.listGrantedDefinitions();
  }

  /**
   * `request` carries the caller's launch and arrival time, resolved from its token by the Run tool
   * route (`runToolRequest.ts`); launch-bound work inside the call refuses without it.
   */
  async call(
    run: AgentRunRecord,
    call: { id: string; name: string; arguments: unknown },
    signal?: AbortSignal,
    request?: RunToolRequestFacts,
  ): Promise<unknown> {
    return request ? withRunToolRequest({ ...request, signal: request.signal ?? signal }, () => this.dispatch(run, call, signal)) : this.dispatch(run, call, signal);
  }

  private async dispatch(
    run: AgentRunRecord,
    call: { id: string; name: string; arguments: unknown },
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.assertActive(run);
    const dispatcher = await SystemActionDispatcher.create(this.config, run, this.deps);
    // Use exactly the model-facing catalogue, including disabled bindings/plugins.
    if (!dispatcher.listGrantedDefinitions().some(tool => tool.name === call.name)) {
      const denied = await dispatcher.dispatch({id:call.id,name:call.name,arguments_json:'{}'});
      return new OperationToolResponse(403, denied.modelResult as Record<string,unknown>, denied.summary);
    }
    const definition=(await loadSystemActionRegistry(this.config)).get(call.name as never);
    if(definition?.execution){
      const runtime=await operationRuntime(this.config);
      const result = await dispatchRunOperation(this.config, run, call, definition,
        (actor, input) => runtime.execute(call.name, input, actor, call.id, call.id, undefined, signal), this.deps.actionEventSink);
      // Preserve the existing Agent cancellation receipt; generic HTTP keeps the typed envelope.
      if(call.name === 'research.cancel_acquisition' && result.body.status === 'succeeded')
        return new OperationToolResponse(result.httpStatus, {ok:true,tool:call.name,...result.body.data as Record<string,unknown>},result.summary);
      return result;
    }
    const result = await dispatcher.dispatch({
      id: call.id,
      name: call.name,
      arguments_json: JSON.stringify(call.arguments ?? {}),
    });
    const body=result.modelResult as Record<string,unknown>|null;
    if(body?.error_code==='idempotency_in_progress'&&body.http_status===409)return new OperationToolResponse(409,body);
    // A history call past its bounds answers the existing retryable 503 (`HistoryBusy`), not a 200 failure.
    if(BOUNDED_HISTORY_TOOLS.has(call.name)&&body?.error_code==='operation_temporarily_unavailable'
      &&body.http_status===503&&body.retryable===true)return new OperationToolResponse(503,body,result.summary);
    return result.modelResult;
  }

  private assertActive(run: AgentRunRecord): void {
    if (run.status !== "running") {
      throw new Error(`CLI tool transport requires a running Run (received '${run.status}').`);
    }
  }
}
