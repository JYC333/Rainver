import { HttpError, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { PgProposalRepository, type ProposalListFilters } from "./repository.js";
import { proposalModel } from "./proposalModelProjection.js";

type Reader = Pick<PgProposalRepository, "listVisible" | "getVisible">;
const deps = (db: Queryable): Reader => new PgProposalRepository(db);

function boolQuery(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}

function intQuery(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function resolveStatus(raw: string | undefined): string | null {
  if (raw === undefined) return "pending";
  if (raw === "all") return null;
  if (raw === "pending" || raw === "accepted" || raw === "rejected") return raw;
  throw new HttpError(422, `Invalid status ${JSON.stringify(raw)}`);
}

/** The list route's filters, refused exactly as the route refuses them. */
function listFilters(q: PersonReadInput["query"]): ProposalListFilters {
  const status = resolveStatus(q.status);
  const limit = intQuery(q.limit, 50);
  const offset = intQuery(q.offset, 0);
  if (limit === null || limit < 0 || limit > 200) throw new HttpError(422, "limit must be between 0 and 200");
  if (offset === null || offset < 0) throw new HttpError(422, "offset must be non-negative");
  const urgency = q.urgency;
  if (urgency && !["low", "normal", "high", "critical"].includes(urgency)) throw new HttpError(422, `Invalid urgency ${JSON.stringify(urgency)}`);
  const expired = boolQuery(q.expired);
  if (q.expired !== undefined && expired === null) throw new HttpError(422, `Invalid expired ${JSON.stringify(q.expired)}`);
  const proposalTypes = typeof q.types === "string" ? q.types.split(",").map(type => type.trim()) : null;
  if (q.types !== undefined && (q.type !== undefined || !proposalTypes || proposalTypes.length > 20
    || proposalTypes.some(type => !/^[a-z][a-z0-9_]{0,79}$/u.test(type)))) {
    throw new HttpError(422, "types must contain 1 to 20 comma-separated proposal types and cannot be combined with type");
  }
  return {
    status,
    proposalType: q.type ?? null,
    ...(proposalTypes ? { proposalTypes } : {}),
    urgency: urgency ?? null,
    expired,
    projectId: q.project_id ?? null,
    createdByRunId: q.created_by_run_id ?? null,
    limit,
    offset,
  };
}

/**
 * The browser route's Proposal DTO is unchanged. The personal Assistant's model receives a Proposal's title, summary,
 * rationale and provenance only as far as what they were derived from is released to its destination
 * (`proposalModel`: its report, cited Sources, provenance and the Runs that wrote it); a Proposal whose origin cannot
 * be shown gives the model its reviewed metadata alone.
 */
export const proposalPersonReads = {
  list: personReadEntry({
    id: "proposals.list", resource: "proposal", limitQuery: true, url: "/api/v1/proposals", deps, ...proposalModel,
    read: (repository, identity, { query }) => repository.listVisible(identity.spaceId, identity.userId, listFilters(query)),
  }),
  get: personReadEntry({
    id: "proposals.get", resource: "proposal", url: "/api/v1/proposals/:proposalId", deps, ...proposalModel,
    read: async (repository, identity, { params }) => {
      const proposal = await repository.getVisible(identity.spaceId, identity.userId, params.proposalId ?? "");
      if (!proposal) throw new HttpError(404, "Proposal not found");
      return proposal;
    },
  }),
};
