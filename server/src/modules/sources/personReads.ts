import { loadConfig, type ServerConfig } from "../../config.js";
import { listSourceRecipePrimitives } from "./sourceRecipes/primitiveRegistry.js";
import { resolveContentResourceType } from "../ontology/entities.js";
import { HttpError, optionalString, parsePage, requiredString, toDbDate, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { isValidTimezone, localDayUtcBounds } from "../scheduler/localDay.js";
import { namedOnly, optionalPointer, personReadEntry, pointerAt, type DeliveredSourceGate } from "../systemActions/personReadEntry.js";
import { SourceProviderCatalogService } from "./catalog/sourceProviderCatalogService.js";
import { PgSourcesRepository } from "./repository.js";
import { PgCustomSourceHandlerRepository } from "./customSources/customSourceHandlerRepository.js";
import { evidenceModel } from "./evidenceModelProjection.js";

const deps = (db: Queryable, config?: ServerConfig) => ({ db, config: config ?? loadConfig({}) });

const originPointer = (row: unknown) => {
  const type = (row as { source_object_type?: unknown } | null)?.source_object_type;
  const resource = typeof type === "string" ? (type === "activity_record" ? "activity" : type === "run_event" ? type : resolveContentResourceType(type)) : null;
  return resource ? optionalPointer(resource, row, "source_object_id").map(namedOnly) : [];
};

/** The body level a Source item row was served at (`itemOut`): anything but `summary` counts as full. */
const levelOf = (row: unknown): DeliveredSourceGate["level"] =>
  (row as { effective_access_level?: unknown } | null)?.effective_access_level === "summary" ? "summary" : "full";
const idOf = (row: unknown) => {
  const id = (row as { id?: unknown } | null)?.id;
  return typeof id === "string" && id ? id : null;
};
/** A Source item row delivered through `gate`, at the level it was served. */
const itemGate = (gate: DeliveredSourceGate["gate"]) => (row: unknown): DeliveredSourceGate[] => {
  const id = idOf(row);
  return id ? [{ resource_type: "source_item", id, gate, level: levelOf(row) }] : [];
};

const items = {
  resource: "source_item", deps,
  pointers: (row: unknown) => [
    pointerAt("source_item", row),
    ...optionalPointer("source_connection", row, "connection_id"),
    ...optionalPointer("project", row, "project_id").map(namedOnly),
    ...originPointer(row),
    ...["raw_artifact_id", "extracted_artifact_id", "summary_artifact_id"]
      .flatMap(key => optionalPointer("artifact", row, key).map(namedOnly)),
  ],
};

/**
 * Evidence rows, as the Evidence pages read them. The model receives a row's text only through the evidence's own
 * formal gate with every Run whose output it carries (`evidenceModel`: the judgement a Proposal borrowing the same
 * evidence passes), pinned so a continuation judges it again by that gate; otherwise the row's own record. The
 * browser body is unchanged.
 */
const evidence = { resource: "extracted_evidence", deps, ...evidenceModel };

export const sourcePersonReads = {
  providers: personReadEntry({
    id: "sources.providers", resource: "source_provider", url: "/api/v1/sources/providers",
    deps: db => new SourceProviderCatalogService(db),
    read: catalog => catalog.listPublicProviders(),
  }),
  /**
   * The server's Source recipe step registry (a constant of this server: no Space data, no Source content), as
   * the recipe editor reads it. The body is one object; each primitive is attributed by its name.
   */
  recipePrimitives: personReadEntry({
    id: "sources.recipe_primitives", resource: "source_recipe_primitive", url: "/api/v1/sources/source-recipes/primitives",
    deps: () => null,
    pointers: row => (row as { primitives: Array<{ name: string }> }).primitives
      .map(primitive => ({ resource_type: "source_recipe_primitive", id: primitive.name })),
    read: async () => ({ primitives: listSourceRecipePrimitives() }),
  }),
  /**
   * The Space's Custom Source policy, which every active member reads as the Source settings page does (who may create
   * one, its default capture and retention, allowed domains, download limit, whether credentialed Sources and automatic
   * repairs are allowed): a setting of the Space — no credential, no Source content. Attributed to the Space.
   */
  customSourceSpaceSettings: personReadEntry({
    id: "sources.custom_source_settings.space", resource: "space", url: "/api/v1/sources/custom-source-settings/space", deps,
    pointers: row => [pointerAt("space", row, "space_id")],
    read: ({ db, config }, identity) => new PgCustomSourceHandlerRepository(db, config).getSpacePolicy(identity),
  }),
  items: personReadEntry({
    ...items, id: "sources.items.list", url: "/api/v1/sources/items", limitQuery: true, sourceGatedPage: true,
    // The Library lists an item by its subscription (`library_enabled`), never by connection ownership alone.
    sourceGates: itemGate("library"),
    read: ({ db, config }, identity, { query: q }) => withReadSnapshot(db, tx =>
      new PgSourcesRepository(tx, config).listItems(identity, {
        libraryStatus: optionalString(q.library_status),
        readStatus: optionalString(q.read_status),
        contentState: optionalString(q.content_state),
        connectionId: optionalString(q.connection_id),
        itemType: optionalString(q.item_type),
        libraryType: optionalString(q.library_type),
        sourceDomain: optionalString(q.source_domain),
        createdAfter: toDbDate(q.created_after),
        occurredAfter: toDbDate(q.occurred_after),
        q: optionalString(q.q),
        ...parsePage(q),
      })),
  }),
  projectItems: personReadEntry({
    id: "sources.project_items", resource: "project_source_item_link", url: "/api/v1/sources/project-items", deps,
    limitQuery: true, sourceGatedPage: true,
    pointers: (row: unknown) => [
      pointerAt("project_source_item_link", row),
      namedOnly(pointerAt("project", row, "project_id")),
      namedOnly(pointerAt("project_source_binding", row, "project_source_binding_id")),
      namedOnly(pointerAt("source_channel", row, "source_channel_id")),
      pointerAt("source_connection", row, "source_connection_id"),
      ...items.pointers((row as { item?: unknown }).item),
    ],
    // The link and the item it carries, judged together by the Project item list's gate at the item's level.
    sourceGates: (row: unknown) => {
      const link = idOf(row), item = (row as { item?: unknown } | null)?.item, itemId = idOf(item);
      return link && itemId ? [
        { resource_type: "project_source_item_link", id: link, gate: "project_link", level: levelOf(item) },
        { resource_type: "source_item", id: itemId, gate: "project_link", level: levelOf(item) },
      ] : [];
    },
    read: ({ db, config }, identity, { query: q }) => withReadSnapshot(db, tx => {
      const page = parsePage(q);
      const day = optionalString(q.matched_date);
      const timezone = optionalString(q.matched_timezone) ?? "UTC";
      if (day) {
        const date = new Date(`${day}T00:00:00.000Z`);
        if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) ||
            !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
          throw new HttpError(422, "matched_date must be a valid YYYY-MM-DD date");
        }
        if (!isValidTimezone(timezone)) throw new HttpError(422, "matched_timezone must be a valid time zone");
      }
      return new PgSourcesRepository(tx, config).listProjectItems(identity, {
        projectId: requiredString(q.project_id, "project_id"),
        sourceChannelId: optionalString(q.source_channel_id),
        itemType: optionalString(q.item_type),
        sourceDomain: optionalString(q.source_domain),
        matchedDayBounds: day ? localDayUtcBounds(day, timezone) : null,
        createdAfter: toDbDate(q.created_after),
        occurredAfter: toDbDate(q.occurred_after),
        q: optionalString(q.q),
        ...page,
      });
    }),
  }),
  item: personReadEntry({
    ...items, id: "sources.items.get", url: "/api/v1/sources/items/:itemId",
    sourceGates: itemGate("item"),
    read: ({ db, config }, identity, { params }) => withReadSnapshot(db, async tx => {
      const item = await new PgSourcesRepository(tx, config).getItem(identity, params.itemId ?? "");
      if (!item) throw new HttpError(404, "Source item not found");
      return item;
    }),
  }),
  evidenceList: personReadEntry({
    ...evidence, id: "sources.evidence.list", url: "/api/v1/sources/evidence", limitQuery: true, sourceGatedPage: true,
    read: ({ db, config }, identity, { query: q }) => withReadSnapshot(db, tx =>
      new PgSourcesRepository(tx, config).listEvidence(identity, {
        status: optionalString(q.status),
        evidenceType: optionalString(q.evidence_type),
        sourceItemId: optionalString(q.source_item_id),
        projectId: optionalString(q.project_id),
        connectionId: optionalString(q.connection_id),
        ...parsePage(q),
      })),
  }),
  evidence: personReadEntry({
    ...evidence, id: "sources.evidence.get", url: "/api/v1/sources/evidence/:evidenceId",
    read: ({ db, config }, identity, { params }) => withReadSnapshot(db, async tx => {
      const item = await new PgSourcesRepository(tx, config).getEvidence(identity, params.evidenceId ?? "");
      if (!item) throw new HttpError(404, "Evidence not found");
      return item;
    }),
  }),
};
