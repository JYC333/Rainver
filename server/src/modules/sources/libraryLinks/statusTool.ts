/**
 * `library.link.status`: finds a link the person saved by hand (`manualLinkClause`) — by id or by address — and
 * reports its body status, the Reader route and the Projects the person privately linked it to. Read-only and
 * content-free: the title and address are what was saved (extraction never rewrites them), never page text.
 *
 * Only the person's own Web personal Assistant turn (`libraryLinkReader`) while its launch may still read
 * (`launchReads`). What it names reaches the model through the same release as the person's account reads
 * (`personalAccountRead.ts`), in one snapshot under the person's Assistant lock and the Space's egress fence:
 * - the Space's own model egress setting (`sourceVerdict`) — off, nothing is named (`library_link_withheld`);
 * - each item judged by `personalSourceRelease` through its own read as the person alone (`own`, summary level: no
 *   body), with its Source lineage, Agent allowance and destination consent — any row withheld refuses the whole
 *   answer (`library_link_withheld`), never a partial one;
 * - the delivered items are pinned as this Session's model context (`recordModelContextSources`), so a revoked item or
 *   Space retires the context before a resume or replay, and logged as the Agent's reads (`recordAgentDataRead`).
 * Only the person's own hand-saved links are looked up: an item from a Source subscription, a Project or another
 * person is answered exactly as an address or id that matches nothing (an empty list), so its existence never shows
 * and it never hides the person's own link with the same address. A private Project link is named only while the
 * person still reads that Project.
 *
 * Lock order as the account read: the person's Assistant lock, the Space (egress, membership), the Session, then the
 * Run and its attempt; a deadlock (40P01) reads again from a fresh snapshot, and an aborted call is refused.
 */
import { LibraryLinkStatusInputSchema, type LibraryLinkStatusOutput, type SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { recordAgentDataRead } from "../../contentAccess/agentReads.js";
import { launchReads } from "../../agents/personalAccountRead.js";
import { lockPersonalAssistant, personalAssistantLockKey, recordModelContextSources } from "../../agents/personalModelSources.js";
import { egressSettingsFence, sourceVerdict } from "../../agents/sourceSpaceEgress.js";
import { launchDestinationFor, personalSourceRelease, recordedLaunchRun, type SourceDependencyCollector } from "../../agents/personalSourceRelease.js";
import { canReadProject } from "../../projects/access.js";
import { withProviderRouteHold } from "../../providers/routeHold.js";
import { dbPool, HttpError, withRepeatableRead, type Queryable } from "../../routeUtils/common.js";
import type { AgentRunRecord, RunRecord } from "../../runs/repository.js";
import { runToolRequest } from "../../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { namedOnly, type DeliveredSourceGate, type ReadPointer } from "../../systemActions/personReadEntry.js";
import { normalizeUrl } from "../sourceRepositoryMappers.js";
import { LINK_COLUMNS, linkContent, linkReaderPath, manualLinkClause, type LibraryLinkRow } from "./linkState.js";
import { libraryLinkReader } from "./turn.js";

const TOOL = "library.link.status";
const MAX_ITEMS = 5;

type Refusal = "library_personal_assistant_required" | "library_link_withheld";
const MESSAGES: Record<Refusal, string> = {
  library_personal_assistant_required: "Saved links are looked up only in the person's own personal Assistant conversation. Say so, and that they can ask there.",
  library_link_withheld: "The person's settings do not let this link's details reach the Assistant's model here. Do not retry or save it again; tell them to open it from their Library in the app.",
};
const refusal = (error: Refusal) => ({
  modelResult: { ok: false as const, error, message: MESSAGES[error] },
  summary: { tool_name: TOOL, ok: false, error },
});

export async function readLibraryLinkStatus(config: ServerConfig, run: RunRecord, rawInput: unknown) {
  const input = LibraryLinkStatusInputSchema.parse(rawInput ?? {});
  const caller = runToolRequest();
  const pool = dbPool(config);
  const person = caller?.launchId && !caller.signal?.aborted ? await libraryLinkReader(pool, run) : null;
  if (!person || !caller?.launchId) return refusal("library_personal_assistant_required");
  const launchId = caller.launchId, space = run.space_id;
  return withRepeatableRead(pool, async tx => {
    await lockPersonalAssistant(tx, person);
    // Space (egress setting and membership), Session, then the launch and the Run's own admission, inside the snapshot.
    const verdict = (await sourceVerdict(tx, person, space, space)).verdict;
    if (run.session_id) await tx.query("SELECT id FROM sessions WHERE id=$1 AND space_id=$2 FOR UPDATE", [run.session_id, space]);
    if (await launchReads(tx, run as AgentRunRecord, caller, true) === null) throw new HttpError(403, "The link status launch is no longer authorized.");
    const current = (await tx.query<RunRecord>("SELECT * FROM runs WHERE id=$1 AND space_id=$2", [run.id, space])).rows[0];
    if (!current?.session_id || current.session_id !== run.session_id || await libraryLinkReader(tx, current) !== person) return refusal("library_personal_assistant_required");
    if (verdict) return refusal("library_link_withheld");

    const filter = input.source_item_id
      ? { clause: "si.id = $3 AND $4::text IS NULL", value: input.source_item_id }
      : { clause: "(si.canonical_uri = $3 OR si.source_uri = $3 OR si.source_uri = $4::text)", value: normalizeUrl(input.url!) };
    const params = [space, person, filter.value, input.url ?? null];
    // Only the person's own hand-saved links: any other item with this address or id is as absent as no match.
    const rows = (await tx.query<LibraryLinkRow>(
      `SELECT ${LINK_COLUMNS} FROM source_items si WHERE si.space_id = $1 AND ${filter.clause} AND ${manualLinkClause("si", "$2")}
        ORDER BY si.created_at DESC, si.id LIMIT ${MAX_ITEMS + 1}`, params,
    )).rows;
    const listed = rows.slice(0, MAX_ITEMS);
    const projectsOf = new Map<string, string[]>();
    for (const row of listed) projectsOf.set(row.id, await readableLinkedProjects(tx, space, person, row.id));

    const recorded = await recordedLaunchRun(tx, space, run.id, { lock: true });
    if (!recorded) throw new HttpError(403, "The link status launch is no longer authorized.");
    const destinationFor = launchDestinationFor(tx, recorded, { launchId, providerId: recorded.model_provider_id }, { lock: true, guardCommit: true });
    return withProviderRouteHold(tx, async () => {
      const sources: SourceDependencyCollector = new Map();
      const release = personalSourceRelease(tx, current as AgentRunRecord, person, sources, destinationFor, config);
      // Each item through its own read as the person alone, at summary level (its saved title and address, no body);
      // the Projects it is privately linked to are named, never read.
      const releaseRows = listed.map(row => ({
        space,
        pointers: [{ resource_type: "source_item", id: row.id } as ReadPointer, ...projectsOf.get(row.id)!.map(id => namedOnly({ resource_type: "project", id })!)],
        gates: [{ resource_type: "source_item", id: row.id, gate: "own", level: "summary" }] as DeliveredSourceGate[],
      }));
      if (releaseRows.length) {
        if ((await release(releaseRows)).some(verdict => verdict !== null)) return refusal("library_link_withheld");
        if ((await release(releaseRows, { collect: true })).some(verdict => verdict !== null)) return refusal("library_link_withheld");
      }
      const items: LibraryLinkStatusOutput["items"] = [];
      for (const row of listed) {
        items.push({
          source_item_id: row.id, space_id: row.space_id, title: row.title, url: row.source_uri ?? row.canonical_uri,
          saved_at: new Date(String(row.created_at)).toISOString(), content: await linkContent(tx, row),
          reader_path: linkReaderPath(row, null),
          projects: projectsOf.get(row.id)!.map(project => ({ project_id: project, reader_path: linkReaderPath(row, project) })),
        });
      }
      if (caller.signal?.aborted) throw new HttpError(403, "The link status launch is no longer authorized.");
      if (items.length) {
        // What a resume or a replay of this context is judged by, and the owner's log of the Agent's reads.
        await recordModelContextSources(tx, { sessionId: current.session_id!, runId: current.id }, [space], new Map(),
          new Map([[space, sources.get(space) ?? null]]));
        await recordAgentDataRead(tx, {
          spaceId: space, ownerUserId: person, runId: current.id, agentId: current.agent_id, actionId: TOOL,
          resourceType: "source_item", resourceIds: items.map(item => item.source_item_id), dataClass: "personal", grantId: null, launchId,
        });
      }
      const result: LibraryLinkStatusOutput = {
        ok: true, space_id: space, items,
        next_step: [
          items.length ? "Report each link's content.status: fetching is still in progress, saved has a body, failed keeps only the link (say so plainly with its reason), link_only has no body requested. Share reader_path to open it. To read a saved body, use personal.account.read kind entry with reader.documents.get." : "No link the person saved in this Space's Library matches.",
          "space_id is this conversation's Space: only its Projects can be linked.",
          rows.length > MAX_ITEMS ? "More links match than were listed." : "",
        ].filter(Boolean).join(" "),
      };
      return { modelResult: result, summary: { tool_name: TOOL, ok: true, items: items.length } };
    });
  }, {
    lockKey: personalAssistantLockKey(person),
    fences: async () => [egressSettingsFence(space)],
    // A deadlock with a Project, Room or Run writer leaves nothing behind: read again from a fresh snapshot.
    retryOn: error => (error as { code?: unknown })?.code === "40P01",
    onExhausted: () => new HttpError(409, "The link status could not read a consistent state; try again."),
  });
}

/** The Projects of this Space the person privately linked the item to and still reads. */
async function readableLinkedProjects(db: Queryable, space: string, person: string, itemId: string): Promise<string[]> {
  const links = (await db.query<{ project_id: string }>(
    `SELECT project_id FROM source_item_private_project_links WHERE space_id=$1 AND user_id=$2 AND source_item_id=$3
      ORDER BY created_at, project_id LIMIT 20`, [space, person, itemId],
  )).rows;
  const readable: string[] = [];
  for (const link of links) if (await canReadProject(db, space, link.project_id, person)) readable.push(link.project_id);
  return readable;
}

export function registerLibraryLinkExecutors(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async input => readLibraryLinkStatus(config, run, input));
}
