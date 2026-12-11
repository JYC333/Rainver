import { requiredString, type Queryable } from "../routeUtils/common.js";
import { spaceObjectsHeldInFull as heldInFull } from "../agents/relationRoots.js";
import {
  givenOrSummary, ownGatedSummary, personReadEntry, pointerAt, projectParam, referenceOnly, type PersonReadInput, type ReadPointer,
} from "../systemActions/personReadEntry.js";
import { DecisionCaseService } from "./caseService.js";

const deps = (db: Queryable) => new DecisionCaseService(db);
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const project = (params: PersonReadInput["params"]) => requiredString(params.projectId, "project_id");
const caseId = (params: PersonReadInput["params"]) => requiredString(params.caseId, "case_id");

/**
 * Beside a Case on the model path alone (`modelBody`): whether the model may be given what its owner wrote — the reader
 * is served it in full and holds the Case in full through its own formal gate as the person alone
 * (`directContentRootGrants`: no oversight, the gate its delivery is pinned to). `pointers` and `modelRow` read it and
 * `modelRow` drops it; the browser never receives it. A row without it is given as a summary-level one.
 */
const MODEL = "model_content_released";
const released = (row: unknown) => record(row)?.[MODEL] === true;
/** Beside a Case detail on the model path alone (`modelPage`): the `derived_from` relation naming each source Thread it keeps. */
const RELATIONS = "source_relation_ids";

/** The model path's mark on Case rows: released when served in full and held so through the Case's own gate (`MODEL`). */
async function caseModelBody(db: Queryable, reader: { spaceId: string; userId: string }, body: unknown) {
  const rows = Array.isArray(body) ? body : [body];
  const full = await heldInFull(db, reader, rows.flatMap(row => typeof record(row)?.id === "string" ? [record(row)!.id as string] : []));
  const mark = (row: unknown) => ({ ...record(row), [MODEL]: record(row)?.effective_access_level === "full" && full.has(record(row)?.id as string) });
  return Array.isArray(body) ? rows.map(mark) : mark(body);
}

/**
 * A Case as the model receives it: what its owner wrote (its framing; a detail's Options, Criteria, scores and
 * Commitments) only when released, else as the browser serves a summary-level Case — its title, status and who decided
 * when, and the source Threads it names.
 */
function caseModelRow(row: unknown) {
  const { [MODEL]: _released, [RELATIONS]: _relations, ...rest } = record(row) ?? {};
  if (released(row)) return rest;
  const content = Object.fromEntries(["options", "criteria", "scores", "commitments"].filter(key => key in rest).map(key => [key, []]));
  return { ...rest, framing: null, ...content, effective_access_level: "summary" };
}

/**
 * The Case itself: given through its own formal gate in full when released (pinned to the reader's level and
 * generation there), else at summary level there (`ownGatedSummary`: its name and state, never counted as read). A
 * revocation, a re-grant or a deletion stops a continued context either way; a demotion stops a full delivery.
 */
const casePointer = (row: unknown) => givenOrSummary(!released(row), pointerAt("decision_case", row));
const input = (pointer: ReadPointer | null): ReadPointer | null => pointer && { ...pointer, input: true };

/**
 * Each source Thread a Case detail names (the Thread's own gate) and the `derived_from` relation that ties it to the
 * Case (the relation's own: active, both ends held), each at summary level — the tie, never either object's content —
 * so a revoked Thread or an ended tie stops a continued context. A Thread named with no such relation cannot be
 * attributed. Each Thread is what the Case was derived from (`input`), never the row's root: a member's notice of the
 * read is rooted in the Case alone and names a Thread and its tie only as far as that member may read them. A released
 * Case's Commitments name the delivery Task each created by id alone.
 */
function detailPointers(row: unknown): Array<ReadPointer | null> {
  const relations = record(record(row)?.[RELATIONS]);
  return [
    casePointer(row),
    ...strings(record(row)?.source_thread_ids).flatMap(thread => [
      ownGatedSummary(typeof relations?.[thread] === "string" ? { resource_type: "object_relation", id: relations[thread] as string } : null),
      input(ownGatedSummary(pointerAt("inquiry_thread", { id: thread }))),
    ]),
    ...(released(row) && Array.isArray(record(row)?.commitments) ? (record(row)!.commitments as unknown[]) : [])
      .flatMap(commitment => record(commitment)?.created_delivery_task_id ? [referenceOnly(pointerAt("task", commitment, "created_delivery_task_id"))] : []),
  ];
}

/**
 * The Decision Case reads the browser and the personal Assistant share: a Project's Cases and one Case, through the
 * same service, gate and refusals (`DecisionCaseService`: the Project read, then each Case's own `space_object` ACL,
 * grants and level, oversight included as the browser serves it). A read records its B11 read as the browser's does,
 * except a card's redisplay of what it already recorded (`recordsReads`; a list by each Case, `recordsRowReads`). The
 * model receives what a Case's owner wrote only through the Case's own formal gate held in full as the person alone; a
 * Case the reader is served in full only through oversight, or at summary level, reaches the model as the browser
 * serves a summary-level Case, pinned through its own gate at that level.
 */
export const decisionPersonReads = {
  cases: personReadEntry({
    id: "decisions.cases.list", resource: "space_object", url: "/api/v1/projects/:projectId/decision-cases", deps,
    // Each row is a Case of the Project its path names.
    pointers: (row, input) => [projectParam(input), casePointer(row)],
    modelBody: caseModelBody, modelRow: caseModelRow,
    // Each Case served in full is recorded once per card, at the first display that serves it so (`recordsRowReads`).
    recordsRowReads: body => (Array.isArray(body) ? body : [])
      .flatMap(row => record(row)?.effective_access_level === "full" && typeof record(row)?.id === "string" ? [record(row)!.id as string] : []),
    read: (service, identity, { params, query: q, redisplay, recordedRows }) =>
      service.listCases(identity, project(params), q.status || undefined, { record: !redisplay, recorded: recordedRows }),
  }),
  /**
   * One Case. The model's copy keeps each source Thread the release admits with the tie naming it, judged one by one
   * (`modelPage`), so one withheld Thread neither hides the Case nor the other Threads; it is counted as withheld.
   */
  case: personReadEntry({
    id: "decisions.cases.get", resource: "space_object", url: "/api/v1/projects/:projectId/decision-cases/:caseId", deps,
    pointers: detailPointers, modelBody: caseModelBody, modelRow: caseModelRow,
    recordsReads: body => record(body)?.effective_access_level === "full",
    read: (service, identity, { params, redisplay }) => service.getCase(identity, project(params), caseId(params), { record: !redisplay }),
    modelPage: async (service, identity, { params }, releasable) => {
      // The card's read already recorded this read; the model's copy records nothing again.
      const body = await service.getCase(identity, project(params), caseId(params), { record: false });
      const threads = strings(body.source_thread_ids);
      const relations = await service.sourceRelations(identity.spaceId, caseId(params), threads);
      const named = (kept: readonly string[]) => Object.fromEntries(kept.flatMap(thread => relations.has(thread) ? [[thread, relations.get(thread)!]] : []));
      // Each Thread judged as the Case naming it alone.
      const judged = await releasable(threads.map(thread => ({ ...body, source_thread_ids: [thread], [RELATIONS]: named([thread]) })));
      const kept = threads.filter((_, index) => judged[index]);
      return { page: { ...body, source_thread_ids: kept, [RELATIONS]: named(kept) }, skipped: threads.length - kept.length };
    },
  }),
};
