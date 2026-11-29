/**
 * PluginHostContextImpl — the PluginHostContext passed to an operation
 * package's activate() call.
 *
 * It collects the package's declared operation executors (`actions`); the
 * host adds the lifecycle port and gathers the Jobs, schedules and proposal
 * executors that port registers. Enablement gating of those contributions is
 * the lifecycle's (`../background.ts`), not this context's.
 */

import type {z} from "zod";
import type {
  RainverPlugin,
  PluginActionPort, PluginOperationExecutor,
  PluginHostContext,
} from "@rainver/protocol";
import type { JobHandler } from "../../jobs/handlerRegistry.js";
import type { ScheduledTask } from "../../scheduler/registry.js";
import type { ProposalApplier } from "../../proposals/applierRegistry.js";

export interface PluginContributions {
  pluginId: string;
  jobHandlers: Array<{ jobType: string; handler: JobHandler }>;
  schedulerTasks: ScheduledTask[];
  proposalAppliers: Array<{ proposalType: string; applier: ProposalApplier;payloadSchema?:z.ZodType }>;
}

export class PluginHostContextImpl implements PluginHostContext {
  readonly operationExecutors = new Map<string,PluginOperationExecutor>();
  readonly actions:PluginActionPort;
  readonly pluginId: string;

  private readonly _contributions: PluginContributions;

  constructor(plugin: RainverPlugin) {
    const manifest=plugin.operationManifest;
    if(!manifest)throw new Error(`plugin ${plugin.id} is not an operation package`);
    this.pluginId = plugin.id;
    this.actions={register:(id,execute)=>{
      if(!manifest.operations.some(o=>o.id===id)||this.operationExecutors.has(id))throw new Error('Undeclared/duplicate plugin operation');
      this.operationExecutors.set(id,execute);
    }};
    this._contributions = {
      pluginId: plugin.id,
      jobHandlers: [],
      schedulerTasks: [],
      proposalAppliers: [],
    };
  }

  getContributions(): PluginContributions {
    return this._contributions;
  }
}
