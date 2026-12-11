import { resolveIdentity as resolveRouteIdentity } from "../routeUtils/common.js";
import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { PgProposalRepository } from "./repository.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { proposalPersonReads } from "./personReads.js";
import {
  PgProposalApplyService,
} from "./applyService.js";
import type {
  ProposalOut,
  ProposalPage,
} from "@rainver/protocol";

interface ProposalServices {
  repository: Pick<PgProposalRepository, "listVisible" | "getVisible">;
  applyService: Pick<
    PgProposalApplyService,
    "accept" | "reject" | "approveEgressGrantingUser" | "rollback"
  >;
}

type ProposalServicesFactory = (context: ModuleContext) => ProposalServices;
type ProposalIdentity = { spaceId: string; userId: string };
type ProposalIdentityOverride =
  | ProposalIdentity
  | ((request: FastifyRequest) => Promise<ProposalIdentity | null> | ProposalIdentity | null);

let servicesFactoryOverride: ProposalServicesFactory | null = null;
let identityOverride: ProposalIdentityOverride | null = null;

export function __setProposalServicesFactoryForTests(
  factory: ProposalServicesFactory | null,
): void {
  servicesFactoryOverride = factory;
}

export function __setProposalIdentityForTests(
  identity: ProposalIdentityOverride | null,
): void {
  identityOverride = identity;
}

function proposalServices(context: ModuleContext): ProposalServices {
  if (servicesFactoryOverride) return servicesFactoryOverride(context);
  return {
    repository: PgProposalRepository.fromConfig(context.config),
    applyService: PgProposalApplyService.fromConfig(context.config, context.pluginHost),
  };
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  // Shared with the Web personal Assistant: one read function per route.
  const resolve = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context, request, reply);
  registerPersonReadRoute(app, proposalPersonReads.list, resolve, () => proposalServices(context).repository);
  registerPersonReadRoute(app, proposalPersonReads.get, resolve, () => proposalServices(context).repository);

  registerOperationAdapters(app,context.config,[
    {method:"POST",url:"/api/v1/proposals/:proposalId/accept",operation:"proposal.accept",params:{proposalId:"proposal_id"},query:{confirm_incomplete_patch:"confirm_incomplete_patch"}},
    {method:"POST",url:"/api/v1/proposals/:proposalId/rollback",operation:"proposal.rollback",params:{proposalId:"proposal_id"}},
{method:'POST',url:'/api/v1/proposals/:proposalId/reject',operation:'proposal.reject',params:{proposalId:'proposal_id'}},{
    method:'POST',url:'/api/v1/proposals/:proposalId/approvals/egress-granting-user',
    operation:'proposal.egress.approve',params:{proposalId:'proposal_id'},
  }]);
}

async function resolveIdentity(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<ProposalIdentity | null> {
  if (identityOverride) {
    return typeof identityOverride === "function"
      ? identityOverride(request)
      : identityOverride;
  }
  return resolveRouteIdentity(context.config, request, reply);
}

export type { ProposalOut, ProposalPage };
