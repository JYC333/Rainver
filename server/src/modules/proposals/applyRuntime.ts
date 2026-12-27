import type { ServerConfig } from "../../config.js";
import type { ProposalApplierContributor } from "./applierRegistry.js";
import type { ConversationContinuationRegistry } from "./continuationRegistry.js";
import type { PgProposalApplyService } from "./applyService.js";

type ProposalApplyFactory = (contributor?: ProposalApplierContributor) => PgProposalApplyService;

interface ProposalRuntime {
  createApplyService: ProposalApplyFactory;
  continuations: ConversationContinuationRegistry;
}

const bindings = new WeakMap<ServerConfig, ProposalRuntime>();

export function bindProposalRuntime(config: ServerConfig, assemble: () => ProposalRuntime): void {
  if (!bindings.has(config)) bindings.set(config, assemble());
}

function proposalRuntime(config: ServerConfig): ProposalRuntime {
  const runtime = bindings.get(config);
  if (!runtime) throw new Error("Proposal runtime is not composed for this server configuration");
  return runtime;
}

export function proposalApplyRuntime(config: ServerConfig, contributor?: ProposalApplierContributor): PgProposalApplyService {
  return proposalRuntime(config).createApplyService(contributor);
}

export function proposalContinuations(config: ServerConfig): ConversationContinuationRegistry {
  return proposalRuntime(config).continuations;
}
