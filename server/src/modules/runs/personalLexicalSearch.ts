import type { WorkRetrievalDomain } from "@rainver/protocol";
import { guardTransactionCommit } from "../../db/tx.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { isPersonalAssistantWebRun } from "../agents/personalAssistant.js";
import { egressSettingsFence, personalAssistantLockKey, recordModelContextSources } from "../agents/personalModelSources.js";
import { localLeaseRouteHolds, personalSourceRelease, type SourceDependencyCollector } from "../agents/personalSourceRelease.js";
import { providerNetworkBinding } from "../networkProfiles/repository.js";
import { withProviderRouteHold } from "../providers/routeHold.js";
import { providerProxyLeases } from "../providers/proxy/lease.js";
import { resolveRuntimeContextPolicyForExecution, runtimeContextPolicyFence } from "../policy/runtimeContextPolicyRepository.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { objectSourceLineage, retrievalLineageRef, sourcedObjectKey, type SourcedObjectRef } from "../retrieval/objectSourceConnections.js";
import type { RetrievalRegistry } from "../retrieval/registry.js";
import { lockRetrievalReleaseBatch, releaseRootResource, type RetrievalReleaseScope } from "../retrieval/releaseClosure.js";
import { RetrievalSearchService } from "../retrieval/searchService.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import type { RetrievalToolService } from "../retrieval/tool/service.js";
import { HttpError, withRepeatableRead, type Queryable } from "../routeUtils/common.js";
import { runDestination } from "../runtimeContext/runDestination.js";
import type { AgentRunRecord, RunRecord } from "./repository.js";
import { evidenceModelInputs } from "./runModelClosure.js";
import type { DeliveredSourceGate, ReadPointer } from "../systemActions/personReadEntry.js";
import { PgRunToolIdentityRepository } from "./runToolIdentityRepository.js";
import { runToolRequest } from "./runToolRequest.js";

const LEXICAL_SCAN_LIMIT = 24;

type ContentLock = NonNullable<RetrievalReleaseScope["additional"]>[number];

function contentLock({ resource_type, id }: SourcedObjectRef): ContentLock | null {
  switch (resource_type) {
    case "space_object":
    case "memory":
    case "source_item":
    case "source_snapshot":
    case "extracted_evidence":
    case "source_connection":
      return { object_type: resource_type, object_id: id };
    default:
      return null;
  }
}

export async function personalRetrievalPolicy(db: Queryable, run: RunRecord) {
  const { policy } = await resolveRuntimeContextPolicyForExecution(db, {
    spaceId: run.space_id, agentId: run.agent_id, userId: run.instructed_by_user_id,
  });
  const snapshot = (await db.query<{ scope: unknown }>(
    `SELECT snapshot_json->'readable_scope' AS scope FROM execution_control_snapshots
       WHERE space_id=$1 AND run_id=$2 ORDER BY created_at DESC LIMIT 1`, [run.space_id, run.id],
  )).rows[0];
  const scope = snapshot?.scope as { allowed_source_types?: string[]; unrestricted_source_categories?: string[];
    retrieval_enabled?: boolean; retrieval_max_candidates?: number } | null;
  return {
    allows(domain: WorkRetrievalDomain) {
      return policy.preferences.retrieval_enabled !== false && scope?.retrieval_enabled === true
        && (Array.isArray(scope.unrestricted_source_categories) && scope.unrestricted_source_categories.includes("retrieval")
          || Array.isArray(scope.allowed_source_types) && scope.allowed_source_types.includes(`retrieval:${domain}`))
        && (policy.constraints.retrieval_domains?.includes(domain) ?? true);
    },
    maxResults: Math.min(
      policy.constraints.retrieval_max_candidates ?? Infinity,
      typeof scope?.retrieval_max_candidates === "number" ? scope.retrieval_max_candidates : Infinity,
    ),
  };
}

async function activeAssistantRun(db: Queryable, expected: RunRecord, userId: string, agentId: string, lock = false) {
  if (lock) await db.query("SELECT id FROM agents WHERE space_id=$1 AND id=$2 FOR SHARE", [expected.space_id, agentId]);
  const current = (await db.query<RunRecord>(
    `SELECT * FROM runs
      WHERE space_id=$1 AND id=$2 AND session_id=$3 AND agent_id=$4 AND instructed_by_user_id=$5
        AND owner_user_id=$5 AND execution_kind='agent' AND status='running'
        AND trigger_origin='manual' AND parent_run_id IS NULL${lock ? " FOR SHARE" : ""}`,
    [expected.space_id, expected.id, expected.session_id, agentId, userId],
  )).rows[0];
  if (lock && current) {
    await db.query("SELECT id FROM sessions WHERE space_id=$1 AND id=$2 FOR UPDATE", [current.space_id, current.session_id]);
  }
  if (!current || !await isPersonalAssistantWebRun(db, current)) {
    throw new HttpError(403, "Personal assistant retrieval is no longer available.");
  }
  return current;
}

export async function runPersonalLexicalSearch(
  db: Queryable,
  run: RunRecord,
  registry: RetrievalRegistry,
  domain: WorkRetrievalDomain,
  actionId: string,
  params: Parameters<RetrievalToolService["toolSearch"]>[1],
  pageCap: number,
) {
  const request = runToolRequest();
  const agentId = run.agent_id, userId = run.instructed_by_user_id, space = run.space_id;
  if (!agentId || !userId || !request?.launchId) {
    throw new HttpError(403, "Personal assistant retrieval requires an active launch.");
  }
  const launchId = request.launchId;
  request.signal?.throwIfAborted();
  // The launch's Provider and every upstream reading Run's are held together, in the global phased order, once the
  // release is judged (`withProviderRouteHold`).
  return withRepeatableRead(db, async tx => withProviderRouteHold(tx, async () => {
    request.signal?.throwIfAborted();
    // Discovery uses the verified snapshot identity and releases nothing. The
    // same rows are pinned in closure order before any result or audit is used.
    const current = await activeAssistantRun(tx, run, userId, agentId);
    const settings = await readSpaceRetrievalSettings(tx, space);
    const policy = await personalRetrievalPolicy(tx, current);
    // The Personal Space's model egress alone; its managed-run `retrieval_tool_mode` governs other Agents (ADR 0013, 2026-12-06).
    if (!settings.externalEgressEnabled
      || !policy.allows(domain) || policy.maxResults <= 0) {
      throw new HttpError(403, "Personal assistant retrieval is disabled by governing policy.");
    }

    const search = new RetrievalSearchService(tx, registry, {
      egressPolicy: { externalEgressEnabled: false },
    });
    const input = {
      spaceId: current.space_id, viewerUserId: current.instructed_by_user_id!, agentId: current.agent_id, runId: current.id,
      actionId,
    };
    const limit = Math.min(params.maxResults ?? 10, policy.maxResults, pageCap);
    const response = await search.search({
      ...params, ...input, maxResults: Math.min(LEXICAL_SCAN_LIMIT, policy.maxResults),
      // Only the local modes run here (the tool offers no other): `exact`, or `lexical` by default.
      mode: params.mode === "exact" ? "exact" : "lexical", includeTrace: false, skipAudit: true,
    });
    const roots = response.items.map(retrievalLineageRef);
    const found = await objectSourceLineage(tx, space, roots);
    const candidates = response.items.flatMap((item, index) => {
      const lineage = found.get(sourcedObjectKey(roots[index]!));
      if (!lineage) return [];
      const refs = lineage.refs.filter(ref => sourcedObjectKey(ref) !== sourcedObjectKey(roots[index]!));
      // Only release dependencies the closure can pin. Artifact reverse-edge
      // writers can change its lineage without versioning the Artifact row.
      if (refs.some(ref => ref.resource_type !== "project" && !contentLock(ref))) return [];
      return [{ item, lineage }];
    });
    const refs = candidates.flatMap(({ lineage }) => lineage.refs);
    const ontologyIds = [...new Set(refs.filter(ref => ref.resource_type === "space_object").map(ref => ref.id))];
    const sourceObjects = ontologyIds.length ? (await tx.query<{ id: string }>(
      "SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) AND object_type='source'",
      [space, ontologyIds],
    )).rows : [];
    const additional: ContentLock[] = [
      ...refs.flatMap(ref => contentLock(ref) ?? []),
      ...candidates.flatMap(({ lineage }) => lineage.connections.map(id => ({ object_type: "source_connection" as const, object_id: id }))),
    ];
    let destination: RetrievalEgressDestination | null = null;
    await lockRetrievalReleaseBatch(tx, [{
      space, user: userId, additional,
      additionalProjects: refs.filter(ref => ref.resource_type === "project").map(ref => ref.id),
      exclusiveRefs: candidates.flatMap(({ item }) => item.object_type === "memory_entry"
        ? [{ object_type: "memory", object_id: item.object_id }] : []),
      groups: [
        { registry, refs: candidates.map(({ item }) => item) },
        // A transitive Source object reads its own mutable extension.
        { registry, refs: sourceObjects.map(({ id }) => ({ object_type: "source", object_id: id })) },
      ],
      beforeContent: async () => {
        const pinned = await activeAssistantRun(tx, current, userId, agentId, true);
        const attempt = (await tx.query<{ launch_id: string | null; status: string; cancel_requested_at: unknown }>(
          `SELECT launch_id,status,cancel_requested_at FROM run_attempts WHERE run_id=$1 AND space_id=$2
            ORDER BY attempt_number DESC LIMIT 1 FOR SHARE`, [pinned.id, space],
        )).rows[0];
        const expires = await new PgRunToolIdentityRepository(tx).lockActiveLaunch(space, pinned.id, launchId);
        if (attempt?.launch_id !== launchId || attempt.status !== "running" || attempt.cancel_requested_at || !expires) {
          throw new HttpError(403, "Personal assistant retrieval is no longer available.");
        }
        const liveDestination = await runDestination(tx, space, pinned, { lock: true });
        const lease = providerProxyLeases.launchDestination(space, pinned.id, launchId);
        if (pinned.model_provider_id ? !lease || lease.providerId !== pinned.model_provider_id || lease.runtimeKey !== pinned.runtime_key : lease) {
          throw new HttpError(409, "Personal assistant retrieval cannot verify the launch's model destination.");
        }
        guardTransactionCommit(tx, () => {
          request.signal?.throwIfAborted();
          if (expires.getTime() <= Date.now()) throw new HttpError(403, "Personal assistant retrieval launch expired.");
          if (lease && providerProxyLeases.launchDestination(space, pinned.id, launchId)?.id !== lease.id) {
            throw new HttpError(409, "Personal assistant retrieval lost the launch's model destination.");
          }
        });
        // A local lease holds only on the route it was minted on (`localLeaseRouteHolds`): rerouted since —
        // another profile, changed proxy or bypass values, a proxied route — this search releases nothing. The
        // Provider proxy refuses that launch's sends on the same judgement; this is the search's own refusal.
        if (lease?.local && !localLeaseRouteHolds(lease, await providerNetworkBinding(tx, space, lease.providerId, lease.upstreamBaseUrl, { lock: true }))) {
          throw new HttpError(409, "Personal assistant retrieval: the launch's model route changed since it was judged local; nothing was released.");
        }
        destination = lease && !lease.local ? "external_provider" : liveDestination;
      },
    }]);
    request.signal?.throwIfAborted();
    if (!destination) throw new HttpError(403, "Personal assistant retrieval is no longer available.");
    // Each hit is judged as the model channel's release judges a read's row (`personalSourceRelease`): its Source
    // lineage for this launch's destination, and evidence only as its own detail gives its text to the model
    // (`evidenceModelInputs`: the evidence through its formal gate in full, with each Run whose output it is read in
    // full with that Run's frozen closure — a post-processing Run's batch, the extracted text at the version read). A
    // hit that cannot be given so — the closure not shown, a Run private or past its bounds, the extracted text
    // rewritten — is dropped before its snippet, its audit or the Session's dependency record exist.
    const identity = { spaceId: space, userId };
    const rows: Array<{ space: string; pointers: ReadPointer[]; gates?: DeliveredSourceGate[] } | null> = [];
    for (const { item } of candidates) {
      const self = retrievalLineageRef(item);
      // A Source item's snippet is given through the gate the search revalidates it by — the item's own read, its body
      // served in full (`revalidateSourcesMany`) — and pinned there with the reader's generation on it (`gate: "item"`):
      // the item's access withdrawn, demoted, or withdrawn and given again stops a continuation, the connection unchanged.
      if (self.resource_type === "source_item") {
        rows.push({ space, pointers: [self], gates: [{ resource_type: "source_item", id: self.id, gate: "item", level: "full" }] });
        continue;
      }
      if (self.resource_type !== "extracted_evidence") { rows.push({ space, pointers: [self] }); continue; }
      const inputs = await evidenceModelInputs(tx, identity, item.object_id);
      rows.push(inputs ? { space, pointers: [{ ...self, ownGate: true }, ...inputs.pointers], gates: inputs.gates } : null);
    }
    const sources: SourceDependencyCollector = new Map();
    const release = personalSourceRelease(tx, current as AgentRunRecord, userId, sources, async () => destination);
    const judgeable = [...rows.keys()].filter(index => rows[index] !== null);
    const judged = await release(judgeable.map(index => rows[index]!));
    const verdicts = new Map(judgeable.map((index, at) => [index, judged[at]!]));
    const readable = await search.revalidateForRelease(input, candidates.map(({ item }) => item), null);
    const chosen: number[] = [];
    for (const [index, { item }] of candidates.entries()) {
      if (chosen.length >= limit) break;
      if (verdicts.get(index) !== null || !readable.has(`${item.object_type}:${item.object_id}`)) continue;
      const root = releaseRootResource(item.object_type);
      if (root && await contentDecisionFromDb(tx, { spaceId: space, userId }, root, item.object_id) !== "full") continue;
      chosen.push(index);
    }
    // The chosen hits delivered: each root pinned to the gate, level and generation it was given under, held `FOR
    // SHARE` with its lineage (a change committed since fails the read and it runs again). A hit the held judgement
    // refuses is not returned, audited or recorded.
    const delivered = chosen.length ? await release(chosen.map(index => rows[index]!), { collect: true }) : [];
    const kept = chosen.filter((_, at) => delivered[at] === null);
    const items = kept.map(index => {
      const { item, lineage } = candidates[index]!;
      return { ...item, source_refs: lineage.connections.map(id => ({ source_connection_id: id })) };
    });
    await search.recordReturnedReads(input, items, "search_hit", "retrieval search");
    // A zero-hit search keeps the existing WeChat and replay behaviour.
    // The released items' Source lineage, each connection at its revision, and each root at the gate it was given
    // through, is what a resume rechecks.
    if (items.length) {
      await recordModelContextSources(tx, { sessionId: current.session_id!, runId: current.id }, [space], new Map(),
        new Map([[space, sources.get(space) ?? null]]));
    }
    return { items, total: items.length };
  }), {
    lockKey: personalAssistantLockKey(userId),
    fences: async () => [egressSettingsFence(space)],
    extendedFences: [
      runtimeContextPolicyFence(space, "space", space),
      runtimeContextPolicyFence(space, "agent", agentId),
      runtimeContextPolicyFence(space, "user", userId),
    ],
    onExhausted: () => new HttpError(409, "Personal assistant retrieval could not read a consistent state; try again."),
  });
}
