import type { HostConnectionRegistry, HostFrameSink } from "../../src/modules/hosts/connectionRegistry.js";

/** One `session/prompt` the synthetic Host received, exactly as it arrived on the wire. */
export interface SyntheticAcpPrompt {
  runId: string;
  launchId: string;
  /** `session/new`, or `session/resume` naming the vendor session being continued. */
  sessionMethod: "session/new" | "session/resume";
  sessionId: string;
  prompt: Array<Record<string, unknown>>;
}

/** Reply with text, fail the turn, or send one message of the agent's own (a tool call, a permission request) and leave the turn open. */
export type SyntheticAcpAnswer = { text: string; /** Session updates of the main session sent before the text. */ updates?: Record<string, unknown>[] } | { error: string } | { sends: Record<string, unknown> };

/**
 * An in-process Host daemon at the connection-registry boundary: it speaks the
 * daemon wire frames (`launch` → `launched`, stdin JSON-RPC ↔ `output`,
 * `stdin_close` → `complete`) and a minimal ACP agent behind them that calls
 * no model. Every `session/prompt` is recorded as sent, so a test can compare
 * the actual ACP prompt with the Delivery and Snapshot of the same invocation.
 *
 * The out-of-process equivalent for worker restart tests is
 * `briefingWorkerProcess.mjs`.
 */
export class SyntheticAcpHost {
  readonly prompts: SyntheticAcpPrompt[] = [];
  /** Every `launch` frame, as sent (work surface, provider binding, isolation, model channel). */
  readonly launchFrames = new Map<string, Record<string, unknown>>();
  /** Every `session/set_config_option`, in order. The session's option takes the value unless `refuseConfig` answers otherwise. */
  readonly configRequests: Array<{ runId: string; id: string; value: unknown }> = [];
  /** `error` fails the request; `ignored` acknowledges it while the option stays as it was. */
  refuseConfig: ((id: string, value: unknown) => { error: { code: number; message: string } } | "ignored" | null) | null = null;
  private readonly sessionConfigs = new Map<string, Record<string, unknown>[]>();
  private readonly launches = new Map<string, string>();
  private readonly sessionMethods = new Map<string, SyntheticAcpPrompt["sessionMethod"]>();
  private readonly sink: HostFrameSink;
  private nextSession = 1;

  constructor(
    private readonly registry: HostConnectionRegistry,
    private readonly hostId: string,
    /** What the agent does with a prompt: reply with text, or fail the turn with a JSON-RPC error. */
    public answer: (prompt: SyntheticAcpPrompt) => Promise<SyntheticAcpAnswer> | SyntheticAcpAnswer = () => ({ text: "Done." }),
    public sessionConfigOptions?: readonly Record<string, unknown>[],
  ) {
    this.sink = { send: (frame) => this.receive(frame), close: () => undefined };
  }

  connect(): this {
    this.registry.registerConnection(this.hostId, this.sink);
    return this;
  }

  disconnect(): void {
    this.registry.unregisterConnection(this.hostId, this.sink);
  }

  /** The prompts one Run received, in order. */
  promptsFor(runId: string): SyntheticAcpPrompt[] {
    return this.prompts.filter((prompt) => prompt.runId === runId);
  }

  private out(runId: string, launchId: string, message: Record<string, unknown>): void {
    this.registry.receiveOutput(this.hostId, runId, `${JSON.stringify(message)}\n`, launchId);
  }

  private receive(frame: Record<string, unknown>): void {
    const runId = String(frame.run_id ?? "");
    if(frame.type==='workspace_scope'){
      const workspace=frame.workspace as {workspace_location_id:string};
      queueMicrotask(()=>this.registry.receiveTaskBranchResult(this.hostId,'workspace_scope_result',String(frame.request_id),{ok:true,error:null,root_location_id:workspace.workspace_location_id,cwd_subpath:''}));
      return;
    }

    if(frame.type==='execution_workspace_command' && ['inspect','checkpoint'].includes(String(frame.action))){
      // Protocol fixture only: this Host never edits its mounted repository.
      const ref=(frame.workspace as {execution_workspace:{id:string;generation:number;target_ref?:string}}).execution_workspace;
      queueMicrotask(()=>this.registry.receiveTaskBranchResult(this.hostId,'execution_workspace_result',String(frame.request_id),{
        ok:true,error:null,commit:'a'.repeat(40),branch:`rainver/workspace-${ref.id}-g${ref.generation}`,
        launch_info:{id:ref.id,generation:ref.generation,start_commit:'a'.repeat(40),target_ref:ref.target_ref??null,branch:`rainver/workspace-${ref.id}-g${ref.generation}`,launch_sequence:1},
      }));
      return;
    }
    if (frame.type === "launch") {
      const launchId = String(frame.launch_id);
      this.launches.set(runId, launchId);
      this.launchFrames.set(runId, frame);
      queueMicrotask(() => this.registry.receiveLaunched(this.hostId, runId, launchId));
      return;
    }
    const launchId = String(frame.launch_id ?? this.launches.get(runId) ?? "");
    if (frame.type === "stdin" && typeof frame.value === "string") {
      const request = JSON.parse(frame.value) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (request.id === undefined) return;
      queueMicrotask(() => void this.respond(runId, launchId, request as { id: number | string; method?: string; params?: Record<string, unknown> }));
      return;
    }
    if (frame.type === "stdin_close") {
      queueMicrotask(() => this.registry.receiveComplete(this.hostId, runId, { exit_code: 0, timed_out: false, error: null }, launchId));
      return;
    }
    if (frame.type === "terminate") {
      queueMicrotask(() => this.registry.receiveComplete(this.hostId, runId, { exit_code: 143, timed_out: false, error: null }, launchId));
    }
  }

  private async respond(runId: string, launchId: string, request: { id: number | string; method?: string; params?: Record<string, unknown> }): Promise<void> {
    const reply = (result: Record<string, unknown>) => this.out(runId, launchId, { jsonrpc: "2.0", id: request.id, result });
    if (request.method === "initialize") return reply({ protocolVersion: 1 });
    const sessionConfig = this.sessionConfigOptions ? { configOptions: this.sessionConfigOptions } : {};
    if (request.method === "session/set_config_option" && this.sessionConfigOptions) {
      const id = String(request.params?.configId ?? ""), value = request.params?.value;
      this.configRequests.push({ runId, id, value });
      const refusal = this.refuseConfig?.(id, value) ?? null;
      if (refusal && refusal !== "ignored") return this.out(runId, launchId, { jsonrpc: "2.0", id: request.id, error: refusal.error });
      const current = this.sessionConfigs.get(launchId) ?? this.sessionConfigOptions.map(option => ({ ...option }));
      const next = refusal ? current : current.map(option => option.id === id ? { ...option, currentValue: value } : option);
      this.sessionConfigs.set(launchId, next);
      return reply({ configOptions: next });
    }
    if (request.method === "session/new") {
      this.sessionMethods.set(runId, "session/new");
      return reply({ sessionId: `synthetic-session-${this.nextSession++}`, ...sessionConfig });
    }
    if (request.method === "session/resume") {
      this.sessionMethods.set(runId, "session/resume");
      return reply(sessionConfig);
    }
    if (request.method === "session/prompt") {
      const sessionId = String(request.params?.sessionId ?? "");
      const prompt: SyntheticAcpPrompt = {
        runId,
        launchId,
        sessionMethod: this.sessionMethods.get(runId) ?? "session/new",
        sessionId,
        prompt: (request.params?.prompt ?? []) as Array<Record<string, unknown>>,
      };
      this.prompts.push(prompt);
      // A throwing `answer` (a failed assertion inside it) fails the turn
      // rather than leaving the Run waiting on a reply that never comes.
      const answer = await Promise.resolve()
        .then(() => this.answer(prompt))
        .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
      if ("sends" in answer) return this.out(runId, launchId, { jsonrpc: "2.0", ...answer.sends });
      if ("error" in answer) {
        return this.out(runId, launchId, { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: answer.error } });
      }
      for (const update of answer.updates ?? []) this.out(runId, launchId, { jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      this.out(runId, launchId, {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer.text } } },
      });
      return reply({ stopReason: "end_turn" });
    }
    reply({});
  }
}
