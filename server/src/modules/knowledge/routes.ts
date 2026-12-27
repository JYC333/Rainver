import { registerNoteMarkdownRoutes } from "./noteMarkdownRoutes.js";
import { registerNoteAttachmentRoutes } from "./noteAttachmentRoutes.js";
import { registerNoteMetadataRoutes } from "./noteMetadataRoutes.js";
import { registerNoteBookmarkRoute } from "./noteBookmarkRoute.js";
import { syncNotes } from "./offlineNotes.js";
import { checkPayload } from "./offlineBody.js";
import { suggestOfflineMerge } from "./offlineMergeSuggestion.js";
import { knowledgePersonReads, readNoteBlock, validationMessage } from "./personReads.js";
import { registerPersonReadRoute, type PersonReadEntry } from "../systemActions/personReadEntry.js";
import {registerContentRetrievalRoutes} from '../retrieval/contentRequests.js';
import {registerOperationAdapters} from "../systemActions/operations/routeAdapter.js";
import {registerNoteLinkOperationRoutes} from "./noteLinkOperationRoutes.js";
import {registerKnowledgeReviewRoutes} from '../knowledgePromotion/reviewOperationRoutes.js';
import {registerNoteObjectOperationRoutes} from './noteObjectOperationRoutes.js';
import {registerNoteControlOperationRoutes} from './noteControlOperationRoutes.js';
import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import * as protocol from "@rainver/protocol";
import type {ClaimTrajectoryRequest} from "@rainver/protocol";
import type {ServerConfig} from "../../config.js";
import type {ModuleContext} from "../../gateway/routeRegistry.js";
import {dbPool,HttpError,jsonBody,optionalString,params,query,resolveIdentity,resolvePerson,sendRouteError} from "../routeUtils/common.js";
import {requireSpaceOwnerOrAdmin} from "../routeUtils/access.js";

import {PgKnowledgeRepository} from "./repository.js";

import {buildClaimTrajectory} from "./claimReviewLoop.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerNoteMetadataRoutes(app, context);
  registerNoteMarkdownRoutes(app, context);
  registerNoteBookmarkRoute(app, context);
  registerNoteAttachmentRoutes(app, context);
  app.post("/api/v1/knowledge/notes/offline/merge-suggestion", { bodyLimit: 16 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolveIdentity(context.config, request, reply);
    if (!person) return reply;
    try {
      const input = protocol.OfflineMergeSuggestion.safeParse(jsonBody(request));
      if (!input.success) throw new HttpError(422, "Invalid merge suggestion request");
      return reply.send(await suggestOfflineMerge(dbPool(context.config), context.config, person, input.data));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  app.post("/api/v1/knowledge/notes/offline", { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolveIdentity(context.config, request, reply);
    if (!person) return reply;
    try {
      const body = jsonBody(request);
      checkPayload(body);
      const input = protocol.OfflineNoteRequest.safeParse(body);
      if (!input.success) throw new HttpError(422, "Invalid sync request");
      return reply.send(await syncNotes(dbPool(context.config), person, input.data));
    } catch (error) {
      // Only a refusal after identity and scope admission is a Note refusal.
      if (error instanceof HttpError && error.responseBody === undefined &&
          (error.statusCode === 403 || error.statusCode === 404)) {
        const refusal = { code: protocol.OFFLINE_NOTE_DENIED, detail: error.message } satisfies protocol.OfflineAccessRefusal;
        return reply.code(error.statusCode).send(refusal);
      }
      return sendRouteError(reply, error);
    }
  });
  registerContentRetrievalRoutes(app,context,'knowledge');
  registerNoteControlOperationRoutes(app,context);
  registerOperationAdapters(app,context.config,[{"method": "POST", "url": "/api/v1/knowledge/items/proposals", "operation": "knowledge.item.propose_create"}, {"method": "PATCH", "url": "/api/v1/knowledge/items/:itemId/proposals", "operation": "knowledge.item.propose_update", "params": {"itemId": "item_id"}}, {"method": "DELETE", "url": "/api/v1/knowledge/items/:itemId", "operation": "knowledge.item.propose_archive", "params": {"itemId": "item_id"}}, {"method": "POST", "url": "/api/v1/knowledge/claims/proposals", "operation": "knowledge.claim.propose_create"}, {"method": "PATCH", "url": "/api/v1/knowledge/claims/:claimId/proposals", "operation": "knowledge.claim.propose_update", "params": {"claimId": "claim_id"}}, {"method": "DELETE", "url": "/api/v1/knowledge/claims/:claimId", "operation": "knowledge.claim.propose_archive", "params": {"claimId": "claim_id"}}, {"method": "POST", "url": "/api/v1/knowledge/object-relations/proposals", "operation": "knowledge.relation.propose_create"}, {"method": "DELETE", "url": "/api/v1/knowledge/object-relations/:relationId", "operation": "knowledge.relation.propose_archive", "params": {"relationId": "relation_id"}}]);
  registerOperationAdapters(app,context.config,[{"method": "POST", "url": "/api/v1/knowledge/object-schema/imports/proposals", "operation": "knowledge.object_schema.propose_import"}, {"method": "POST", "url": "/api/v1/knowledge/object-schema/profiles/proposals", "operation": "knowledge.object_kind.propose_create"}, {"method": "PATCH", "url": "/api/v1/knowledge/object-schema/profiles/:profileId/proposals", "operation": "knowledge.object_kind.propose_update", "params": {"profileId": "profile_id"}}, {"method": "POST", "url": "/api/v1/knowledge/object-schema/profiles/:profileId/deprecate-proposals", "operation": "knowledge.object_kind.propose_deprecate", "params": {"profileId": "profile_id"}}, {"method": "DELETE", "url": "/api/v1/knowledge/object-schema/profiles/:profileId", "operation": "knowledge.object_kind.propose_archive", "params": {"profileId": "profile_id"}}]);
  registerOperationAdapters(app,context.config,[{"method": "POST", "url": "/api/v1/knowledge/retrieval/feedback", "operation": "knowledge.retrieval.feedback"}, {"method": "POST", "url": "/api/v1/knowledge/retrieval/reindex", "operation": "knowledge.retrieval.reindex"}]);
  registerNoteLinkOperationRoutes(app,context);
  registerNoteObjectOperationRoutes(app,context);
  registerKnowledgeReviewRoutes(app,context,'evidence');
  const repository = () => new PgKnowledgeRepository(dbPool(context.config));
  // The person's Notes, Knowledge items and claims: one read for the browser and the Web personal Assistant (`knowledgePersonReads`).
  const resolve = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context.config, request, reply);
  // Each read builds its own dependencies, as the Assistant's dispatcher does (`entry.deps(db, config)`).
  const { blockReference, ...jsonReads } = knowledgePersonReads;
  for (const entry of Object.values(jsonReads) as PersonReadEntry<unknown>[]) {
    registerPersonReadRoute(app, entry, resolve, () => entry.deps(dbPool(context.config), context.config));
  }

  registerOperationAdapters(app, context.config, [{
    method: "PATCH", url: "/api/v1/me/notes/organizer", operation: "notes.organizer.change", admission: "person",
  }]);
  app.get("/api/v1/me/notes/organizer", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      return reply.send(await repository().myNotesOrganizer(person.userId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/me/notes/folder-counts", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const place = protocol.MyNotesPlaceSchema.safeParse(query(request));
      if (!place.success) throw new HttpError(422, "Name one Project or folder");
      return reply.send(await repository().myFolderCounts(person.userId, place.data));
    } catch (error) { return sendRouteError(reply, error); }
  });

  app.get("/api/v1/me/notes/graph", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const input = protocol.MyNoteGraphQuery.safeParse(query(request));
      if (!input.success) throw new HttpError(422, "Invalid graph filter");
      return reply.send(await repository().personalGraph(person.userId, input.data, context.config.frontendUrl));
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get("/api/v1/me/notes/preview", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const input = protocol.MyNotePreviewQuery.safeParse(query(request));
      if (!input.success) throw new HttpError(422, "Invalid reference");
      const preview = await repository().personalPreview(person.userId, input.data, request.headers["if-none-match"]);
      reply.header("ETag", preview.etag);
      return preview.body ? reply.send(preview.body) : reply.code(304).send();
    } catch (error) { return sendRouteError(reply, error); }
  });

  app.get("/api/v1/me/notes", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const filter = protocol.MyNotesQuerySchema.safeParse(query(request));
      if (!filter.success) throw new HttpError(422, "Invalid My Notes filter");
      return reply.send(await repository().myNotes(person.userId, filter.data));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/knowledge", knowledgeHealth(context));
  app.get("/api/v1/knowledge/", knowledgeHealth(context));

  app.get("/api/v1/knowledge/summary", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await repository().summary(identity));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Maintenance scan: a read-only, batched report of review
  // candidates (duplicates, orphans, thin pages, suggested relations) over the
  // derived projection. It writes NOTHING canonical — acting on a finding stays
  // on the proposal/approval flow. Owner/admin only, and every finding is
  // revalidated through the same read gate as search (no private-title leak).
  // Member/reviewer initiation is allowed only when the Space Context Ops scan
  // setting opts into member scans.

  // Advisory claim trajectory. Read-only and viewer-gated (the service
  // only loads visible claims), so it needs no Context Ops scan authority.
  app.get("/api/v1/knowledge/claims/trajectory", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const q = query(request);
      // optionalString returns null for missing params, but the schema fields are
      // .optional() (undefined, not null), so only include keys that are present.
      const subjectObjectId = optionalString(q.subject_object_id);
      const claimId = optionalString(q.claim_id);
      const limit = optionalString(q.limit);
      const body = parseClaimTrajectoryBody(protocol.ClaimTrajectoryRequestSchema, {
        ...(subjectObjectId ? { subject_object_id: subjectObjectId } : {}),
        ...(claimId ? { claim_id: claimId } : {}),
        ...(limit ? { limit: Number(limit) } : {}),
      });
      const response = await buildClaimTrajectory(dbPool(context.config), {
        spaceId: identity.spaceId,
        userId: identity.userId,
        subjectObjectId: body.subject_object_id ?? null,
        claimId: body.claim_id ?? null,
        limit: body.limit,
      });
      return reply.send(response);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Deterministic, access-safe contradiction-discovery scan. Gated by
  // Context Ops scan authority; optionally fans findings into a Claim Candidate
  // Packet so the only canonical write path stays the proposal-gated packet flow.

  // Deterministic candidate-relation discovery scan. Gated by Context Ops
  // scan authority; emits a single batched proposal packet — never a direct edge
  // or item write.

  // The object-kind registry and one kind are person reads (`knowledgePersonReads.objectProfiles` / `objectProfile`).

  app.get("/api/v1/knowledge/object-schema/export", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    if (!(await requireSpaceMaintenanceRole(context.config, identity, reply))) return reply;
    try {
      return reply.send(await repository().exportObjectSchema(identity));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });


  // Source records, one Source and the items citing it are person reads
  // (`knowledgePersonReads.sources` / `source` / `sourceItems`).

  app.post("/api/v1/knowledge/notes/query", { bodyLimit: 4096 }, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const definition = parseProtocolBody(protocol.NoteQueryRequestSchema, jsonBody(request));
      return reply.send(await repository().evaluateNoteQuery(identity, definition));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });


  /**
   * The Project's notes folder, created on first use. The Project notes surface
   * is hoisted to it, so it has to exist before the surface can show anything.
   * Notes are a Project-level surface reachable from every Area. Do not
   * create this folder from the Research Area.
   */


  registerOperationAdapters(app, context.config, [{ method: 'POST', url: '/api/v1/knowledge/notes/deleted/purge', operation: 'knowledge.note.trash.purge' }]);

  // "jot a note" from an evidence or material card. Creates (or appends
  // to) a note and makes the note_link in one call, so the connection is
  // recorded without a trip to the Notes page and back for an id.

  /**
   * Placements. A note may sit in several folders at once; adding one is a
   * separate action from moving the note, and removing the last one is refused
   * rather than quietly leaving a note no tree can reach.
   */

  // Cross-Project shares, the items a Note produced and its revisions are
  // person reads (`knowledgePersonReads`: notes.shares, notes.promoted,
  // notes.revisions). Shares are gated by the note's own read gate, so a
  // caller who cannot see the note cannot learn which Projects can.

  // Promote a selected passage into a Knowledge Item. Builds an ordinary
  // knowledge_create proposal — the review gate still applies — and records the
  // originating Note as provenance.

  app.get(blockReference.url, { config: { personRead: blockReference.id } }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const block = await readNoteBlock(dbPool(context.config), identity, {
        params: params(request), query: query(request),
      }, request.headers["if-none-match"]);
      reply.header("ETag", block.etag);
      return block.body ? reply.send(block.body) : reply.code(304).send();
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // A Note's block backlinks are a person read (`knowledgePersonReads.blockBacklinks`: notes.block_backlinks).


}

function knowledgeHealth(context: ModuleContext) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    return reply.send({ ok: true });
  };
}

async function requireSpaceMaintenanceRole(
  config: ServerConfig,
  identity: { spaceId: string; userId: string },
  reply: FastifyReply,
): Promise<boolean> {
  return requireSpaceOwnerOrAdmin(config, identity, reply);
}

type ProtocolSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } };
};

function parseClaimTrajectoryBody(
  schema: ProtocolSchema<ClaimTrajectoryRequest>,
  value: unknown,
): ClaimTrajectoryRequest {
  return parseProtocolBody(schema, value);
}

function parseProtocolBody<T>(schema: ProtocolSchema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(422, validationMessage(parsed.error.issues));
  return parsed.data;
}
