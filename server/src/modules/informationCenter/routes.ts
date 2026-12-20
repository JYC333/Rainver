import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, params, resolveIdentity, resolvePerson, sendRouteError } from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { readFollows, readItems, readRelationHistory, readSimilar } from "./readModel.js";
import { projectSupply } from "./repository.js";
import { InformationLibraryBackfillQuerySchema, InformationSimilarQuerySchema } from "@rainver/protocol";
import { HttpError } from "../routeUtils/common.js";
import { exportLibrary, readLibrary, readLibraryEntry } from "./library/read.js";
import { previewBackfill } from "./library/operations.js";
import { searchLibrary } from "./library/search.js";
import { readSources } from "./sourcesRead.js";
import { readRecommendationPreferences } from "./recommendation/read.js";
import { readAlertOverview } from "./alerts/read.js";

/**
 * `/me/information-center/*` are person-scoped readers (SECURITY_AND_ACCESS_BOUNDARIES §8b): only the session person,
 * never a browsed Space; each Space through its own membership and read gates. Private, never cached.
 */
export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const db = () => dbPool(context.config);
  const personRead = (url: string, read: (userId: string, q: Record<string, string | undefined>) => Promise<unknown>) =>
    app.get(url, async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const person = await resolvePerson(context.config, request, reply);
      if (!person) return reply;
      try {
        return reply.send(await read(person.userId, (request.query ?? {}) as Record<string, string | undefined>));
      } catch (error) {
        return sendRouteError(reply, error);
      }
    });
  personRead("/api/v1/me/information-center/follows", (userId, q) => readFollows(db(), context.config, userId, q));
  personRead("/api/v1/me/information-center/items", (userId, q) => readItems(db(), context.config, userId, q));
  // All Sources the person reads, used or not, with health, follows and their Source choices (sourcesRead.ts).
  personRead("/api/v1/me/information-center/sources", (userId, q) => readSources(db(), userId, q));
  // The person's own recommendation preferences: what they read, starred and marked, and their settings (recommendation/).
  personRead("/api/v1/me/information-center/recommendations/preferences", (userId, q) => readRecommendationPreferences(db(), context.config, userId, q));
  // The person's own alert rules, settings and recent alerts, re-checked now (alerts/).
  personRead("/api/v1/me/information-center/alerts", userId => readAlertOverview(db(), userId));
  personRead("/api/v1/me/information-center/relations", userId => readRelationHistory(db(), context.config, userId));
  personRead("/api/v1/me/information-center/similar", (userId, q) => {
    const parsed = InformationSimilarQuerySchema.safeParse({ q: q.q });
    if (!parsed.success) throw new HttpError(422, "A topic description of at least two characters is required");
    return readSimilar(db(), context.config, userId, parsed.data.q);
  });

  // The person's own Information Library: retained copies, readable only by their owner (see library/read.ts).
  personRead("/api/v1/me/information-library", (userId, q) => readLibrary(db(), userId, q));
  // The library's default search: retained copies merged with live Project and personal material (library/search.ts).
  personRead("/api/v1/me/information-library/search", (userId, q) => searchLibrary(db(), userId, q));
  personRead("/api/v1/me/information-library/backfill", (userId, q) => {
    const parsed = InformationLibraryBackfillQuerySchema.safeParse({ cursor: q.cursor || undefined });
    if (!parsed.success) throw new HttpError(400, "This backfill position is not valid; start the backfill again", { error: "information_library_cursor_invalid", code: "information_library_cursor_invalid" });
    return previewBackfill(db(), userId, parsed.data.cursor ?? null);
  });
  app.get("/api/v1/me/information-library/entries/:entryId", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      return reply.send(await readLibraryEntry(db(), person.userId, params(request).entryId ?? "", (request.query ?? {}) as Record<string, string | undefined>));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  app.get("/api/v1/me/information-library/export", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const body = await exportLibrary(db(), person.userId, (request.query ?? {}) as Record<string, string | undefined>);
      reply.header("content-disposition", `attachment; filename="information-library-${new Date().toISOString().slice(0, 10)}.json"`);
      return reply.type("application/json").send(body);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // What members' authorized supplies currently give this Project (Space-scoped, Project readers only).
  app.get("/api/v1/projects/:projectId/information-supply", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await projectSupply(db(), identity.spaceId, params(request).projectId ?? "", identity.userId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/me/information-center/relations", operation: "information.topic_relation.create", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/relations/:relationId/revoke", operation: "information.topic_relation.revoke", admission: "person", params: { relationId: "relation_id" } },
    { method: "POST", url: "/api/v1/me/information-center/supplies", operation: "information.supply.create", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/supplies/:grantId/revoke", operation: "information.supply.revoke", admission: "person", params: { grantId: "grant_id" } },
    { method: "POST", url: "/api/v1/me/information-library/keep", operation: "information.library.keep", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-library/remove", operation: "information.library.remove", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-library/entries/:entryId/block", operation: "information.library.block", admission: "person", params: { entryId: "entry_id" } },
    { method: "POST", url: "/api/v1/me/information-library/entries/:entryId/unblock", operation: "information.library.unblock", admission: "person", params: { entryId: "entry_id" } },
    { method: "POST", url: "/api/v1/me/information-library/backfill", operation: "information.library.backfill", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/recommendations/feedback", operation: "information.recommendation.feedback", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/recommendations/shown", operation: "information.recommendation.shown", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/recommendations/preferences", operation: "information.recommendation.preference.set", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/recommendations/reset", operation: "information.recommendation.reset", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/alerts/rules", operation: "information.alert.rule.create", admission: "person" },
    { method: "POST", url: "/api/v1/me/information-center/alerts/rules/:ruleId", operation: "information.alert.rule.update", admission: "person", params: { ruleId: "rule_id" } },
    { method: "POST", url: "/api/v1/me/information-center/alerts/rules/:ruleId/cancel", operation: "information.alert.rule.cancel", admission: "person", params: { ruleId: "rule_id" } },
    { method: "POST", url: "/api/v1/me/information-center/alerts/settings", operation: "information.alert.settings.set", admission: "person" },
  ]);
}
