import type { ServerConfig } from "../../config.js";
import { HttpError, optionalString, parsePage, type Queryable } from "../routeUtils/common.js";
import { directContentRootGrants } from "../agents/directContentRoots.js";
import { runOutputModelInputs } from "../runs/runModelClosure.js";
import type { RunModelInputs } from "../runs/runModelProjection.js";
import { dailyBriefingOrigins } from "../sources/postProcessing/briefingOrigins.js";
import {
  ownGated, ownGatedSummary, personReadEntry, pointerAt, referenceOnly, type DeliveredSourceGate, type ReadPointer,
} from "../systemActions/personReadEntry.js";
import { PgActivityRepository } from "./repository.js";

const deps = (db: Queryable, config?: ServerConfig) => new PgActivityRepository(db, config);

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const rowsOf = (body: unknown): unknown[] => Array.isArray(body) ? body : [body];

/**
 * Beside a row on the model path alone (`modelBody`): the level at which the reader holds the Activity through its own
 * formal gate as the person alone (`directContentRootGrants`: its B11 decision without oversight, where its delivery is
 * pinned) — `full`, `summary`, or `none` for a record the browser serves only through a Space owner's or admin's
 * oversight. `pointers` and `modelRow` read it and `modelRow` drops it (`activityModelHeld` reads it for the personal
 * notifications summary, whose rows are such records); the browser never receives it.
 */
const MODEL = "model_activity_level";
type Held = "full" | "summary" | "none";
export const activityModelHeld = (row: unknown): Held => heldAt(row);
const heldAt = (row: unknown): Held => {
  const level = record(row)?.[MODEL];
  return level === "full" || level === "summary" ? level : "none";
};

/**
 * Beside a formal daily briefing row on the model path alone: the model Runs whose post-processing decisions its title
 * and text count (`dailyBriefingOrigins`) and, when the reader may read each in full, their closure
 * (`runOutputModelInputs`) — else `null` — and the Artifacts its writer names (`artifact_ids`, which its text says a
 * digest was written from). `pointers` and `sourceGates` read it; `modelRow` drops it.
 */
const BRIEFING = "model_briefing_inputs";
type BriefingInputs = { runs: string[]; inputs: RunModelInputs | null; artifacts: string[] };
const briefingOf = (row: unknown): BriefingInputs | null => {
  const value = record(record(row)?.[BRIEFING]);
  return value && Array.isArray(value.runs) ? value as unknown as BriefingInputs : null;
};

/** What a record's writer put in it beyond its type, status, source and times: withheld below full level. */
const BODY = ["content", "metadata_json", "target_path"] as const;
/**
 * All the model receives of a record held only through oversight: its id and Space, type, status and times. Nothing
 * that names it, says where it came from or whose it is — no title or URL, no Run, Task, Session, Agent or Project, no
 * owner, author, audience or aggregate key (a private recommendation's key names its owner and Source channel).
 */
const OVERSEEN_FIELDS = ["id", "space_id", "source_type", "status", "occurred_at", "created_at", "updated_at"] as const;

async function activityModelBody(db: Queryable, reader: { spaceId: string; userId: string }, body: unknown) {
  const rows = rowsOf(body);
  const ids = rows.flatMap(row => typeof record(row)?.id === "string" ? [record(row)!.id as string] : []);
  const held = await directContentRootGrants(db, reader.spaceId, reader.userId, "activity", ids, false);
  // A briefing given at any level through the reader's own gate carries its Runs' output in its title.
  const briefings = await dailyBriefingOrigins(db, reader.spaceId, ids.filter(id => held.has(id)));
  const marked: Array<Record<string, unknown>> = [];
  // One after another: the read may run on one transaction's connection.
  for (const row of rows) {
    const id = record(row)?.id as string;
    const briefing = briefings.get(id);
    const runs = briefing?.agentRunIds ?? [], artifacts = briefing?.artifactIds ?? [];
    marked.push({
      ...record(row), [MODEL]: held.get(id)?.level ?? "none",
      ...((runs.length || artifacts.length) && {
        [BRIEFING]: { runs, inputs: runs.length ? await runOutputModelInputs(db, reader, runs) : null, artifacts },
      }),
    });
  }
  return Array.isArray(body) ? marked : marked[0];
}

/**
 * An Activity row as the model receives it: whole when the reader holds it in full through its own gate; at summary
 * level there, as the browser serves a summary-level record (its content and metadata withheld); held through no gate of
 * the reader's own, by the fields `OVERSEEN_FIELDS` names alone.
 */
const activityModelRow = (row: unknown) => {
  const { [MODEL]: _held, [BRIEFING]: _briefing, ...rest } = record(row) ?? {};
  const held = heldAt(row);
  if (held === "full") return rest;
  if (held === "none") return Object.fromEntries(OVERSEEN_FIELDS.filter(key => key in rest).map(key => [key, rest[key]]));
  return {
    ...rest,
    ...Object.fromEntries(BODY.filter(key => key in rest).map(key => [key, key === "content" ? "" : key === "metadata_json" ? {} : null])),
  };
};

/**
 * The record itself: given through its own gate in full (counted as read, its Source lineage — the Run whose output it
 * is — judged), at summary level there (pinned, never counted as read), or, held only through oversight, named by
 * reference alone. A summary-level row is still judged by its record's lineage, which the record vouches for only when
 * the reader's B11 decision on it is full (`readableInternalOrigins`): without that it stays on the card. A formal daily
 * briefing, at either level, also carries the post-processing Runs whose decisions it counts: each read in full through
 * its own gate with its closure, or — not the reader's to read so — as those Runs' output, which the release refuses
 * without them walked (`personalSourceRelease`), so it stays on the card. Given in full (its payload's `artifact_ids`, its
 * text saying whether a digest was written), it names each Artifact its writer listed through that Artifact's own gate at
 * summary level (`ownGatedSummary`: its id and kind, none of its body), pinned to the reader's generation there: one the
 * reader may not read on its own keeps the briefing on the card, and a revocation or a rewrite naming another stops a
 * continued context.
 */
const activityPointers = (row: unknown): Array<ReadPointer | null> => {
  const pointer = pointerAt("activity", row);
  const held = heldAt(row);
  if (held === "none") return [referenceOnly(pointer)];
  const briefing = briefingOf(row);
  return [
    held === "full" ? ownGated(pointer) : ownGatedSummary(pointer),
    ...briefing ? briefing.inputs?.pointers ?? briefing.runs.map((id): ReadPointer => ({ resource_type: "run", id })) : [],
    ...held === "full" && briefing ? briefing.artifacts.map(id => ownGatedSummary({ resource_type: "artifact", id })) : [],
  ];
};

const activitySourceGates = (row: unknown): DeliveredSourceGate[] => briefingOf(row)?.inputs?.gates ?? [];

/**
 * The Activity reads the browser and the personal Assistant share (`PgActivityRepository`): the records of one Space the
 * person reads (`contentReadSql("activity")`, a Space owner's or admin's oversight included), newest first, and one
 * record, which records its B11 detail read as the browser's does (a card's redisplay excepted). The model receives a
 * record's content only through its own formal gate as the person alone, pinned to the level and generation the reader
 * holds (`ownGate`), so a demotion, revocation or re-grant, an archive or a deletion stops a continued context
 * (`personalSourceRelease`); a record whose text a Run wrote — or a formal daily briefing counted — is released only as
 * that Run's output is (`modelSourceLineage`). A record held only through oversight is named by reference with an
 * explicit minimum of fields (`OVERSEEN_FIELDS`). The browser's rows and refusals are unchanged.
 */
export const activityPersonReads = {
  list: personReadEntry({
    id: "activity.list", resource: "activity", url: "/api/v1/activity", aliases: ["/api/v1/activity/"], deps,
    limitQuery: true, sourceGatedPage: true,
    pointers: activityPointers, sourceGates: activitySourceGates, modelBody: activityModelBody, modelRow: activityModelRow,
    read: (repository, identity, { query: q }) => {
      const forUserId = optionalString(q.for_user_id);
      if (forUserId && forUserId !== identity.userId) throw new HttpError(403, "for_user_id must match the authenticated user");
      return repository.list(identity, {
        userId: forUserId,
        projectFolderId: optionalString(q.project_folder_id),
        sourceType: optionalString(q.source_type),
        status: optionalString(q.status),
        projectId: optionalString(q.project_id),
        ...parsePage(q),
      });
    },
  }),
  get: personReadEntry({
    id: "activity.get", resource: "activity", url: "/api/v1/activity/:activityId", deps, recordsReads: true,
    pointers: activityPointers, sourceGates: activitySourceGates, modelBody: activityModelBody, modelRow: activityModelRow,
    read: async (repository, identity, { params, redisplay }) => {
      const row = await repository.getOut(identity, params.activityId ?? "", { recordRead: !redisplay });
      if (!row) throw new HttpError(404, "Activity record not found");
      return row;
    },
  }),
};
