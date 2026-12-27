import { projectRuleWorkSubject } from "../sources/gmail/gmailProjectRuleAuthority.js";
/**
 * `monitoring.status.list` (`.agent/architecture/SYSTEM_ACTIONS.md`, "Monitoring and schedule status"): one read-only,
 * content-free answer to "is my monitoring / schedule / automatic follow-up working?", across every kind a person can
 * set up. The turn and its audience come from the stored Run (`monitoringTurn`); each kind is read by its own collector
 * through its owning module's read rule. Nothing is written, started, sent or retried, and no mail, Source item, prompt,
 * configuration, Run output or log is read.
 *
 * Pages are ordered by kind, then id, and the cursor is the last (kind, id) returned for the same kind selection, so a
 * kind that changes between pages neither repeats nor skips what is still there. A kind whose own bound was reached is
 * `truncated`; a kind that failed to read is `unavailable`; a kind the audience may not see is `withheld` — none of the
 * three is ever reported as empty.
 */
import {
  MONITORING_CATEGORIES, MONITORING_STATUS_PAGE_MAX, MonitoringStatusListInputSchema, MonitoringStatusMineInputSchema,
  type MonitoringCategory, type MonitoringStatusItem, type MonitoringStatusListResult, type RegisteredSystemActionDefinition, type SystemActionId,
} from "@rainver/protocol";
import { lockActivePerson } from "../access/activePerson.js";
import { runHostWorkOutsideOperation } from "../../db/operationTransaction.js";
import { canReadProject } from "../projects/access.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import type { ServerConfig } from "../../config.js";
import { getDbPool, type Pool } from "../../db/pool.js";
import type { RunRecord } from "../runs/repository.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { monitoringTurn, type MonitoringTurn } from "./monitoringAudience.js";
import {
  collectAutomations, collectDailyCaptureReport, collectGmail, collectGmailOwn, collectPhdReminders, collectPhdSearches,
  collectProjectMonitoring, collectSourceChannels, collectSourceGoals, collectSourceProcessingRules,
  type Collected, type CollectorContext,
} from "./monitoringCollectors.js";

const TOOL = "monitoring.status.list";
const DEFAULT_LIMIT = 25;

/** What every reader of the Project may already see. Every other kind is the person's own, shown only to them. */
export const PROJECT_SHARED_CATEGORIES: ReadonlySet<MonitoringCategory> = new Set(["gmail_application_update", "project_monitoring", "automation", "source_goal", "source_processing_rule"]);

type Group = { categories: readonly MonitoringCategory[]; shared: boolean; read: (ctx: CollectorContext) => Promise<Partial<Record<MonitoringCategory, Collected>> | null> };
const one = (category: MonitoringCategory, read: (ctx: CollectorContext) => Promise<Collected>) => async (ctx: CollectorContext) => ({ [category]: await read(ctx) });
/** Collectors that answer several kinds at once run once for all of them. */
const GROUPS: readonly Group[] = [
  { categories: ["gmail_mailbox", "gmail_application_update"], shared: true, read: async (ctx) => {
    const found = await collectGmail(ctx);
    return Object.keys(found).length ? found : null;
  } },
  { categories: ["gmail_monitor", "gmail_digest"], shared: false, read: collectGmailOwn },
  { categories: ["project_monitoring"], shared: true, read: one("project_monitoring", collectProjectMonitoring) },
  { categories: ["automation"], shared: true, read: one("automation", collectAutomations) },
  { categories: ["source_goal"], shared: true, read: one("source_goal", collectSourceGoals) },
  { categories: ["source_channel"], shared: false, read: one("source_channel", collectSourceChannels) },
  { categories: ["source_processing_rule"], shared: true, read: one("source_processing_rule", collectSourceProcessingRules) },
  { categories: ["daily_capture_report"], shared: false, read: one("daily_capture_report", collectDailyCaptureReport) },
  { categories: ["phd_opportunity_search"], shared: false, read: one("phd_opportunity_search", collectPhdSearches) },
  { categories: ["phd_reminders"], shared: false, read: one("phd_reminders", collectPhdReminders) },
];

interface Cursor { k: number; i: string; s: string }
const selectionKey = (categories: readonly MonitoringCategory[]) => categories.map((category) => MONITORING_CATEGORIES.indexOf(category)).join(".");
const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decodeCursor(value: string, selection: string): Cursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>;
    if (typeof parsed.k !== "number" || !Number.isInteger(parsed.k) || parsed.k < 0 || parsed.k >= MONITORING_CATEGORIES.length) return null;
    if (typeof parsed.i !== "string" || parsed.s !== selection) return null;
    return { k: parsed.k, i: parsed.i, s: parsed.s };
  } catch { return null; }
}

const refusal = (error: "monitoring_own_turn_required" | "monitoring_cursor_invalid", message: string) =>
  ({ modelResult: { ok: false as const, error, message }, summary: { tool_name: TOOL, ok: false, error } });

export async function listMonitoringStatus(db: Pool, config: ServerConfig, runId: string, spaceId: string, rawInput: unknown) {
  const input = MonitoringStatusListInputSchema.parse(rawInput ?? {});
  const turn = await monitoringTurn(db, runId, spaceId);
  if (!turn) {
    return refusal("monitoring_own_turn_required", "Monitoring status is answered only in a person's own turn, in their own private chat or a conversation every reader of whose Project reads it. Here someone outside the Project can read, this is not their own message, or the conversation has ended or is no longer theirs to use: say so, and that their own conversation of the Project (private, a Room or the mainline) can answer it.");
  }
  const read = await readMonitoringStatus(db, config, runId, turn, input);
  if (!read.ok) return refusal("monitoring_cursor_invalid", "That cursor does not belong to this read. Start again without a cursor, with the same categories.");
  // Run evidence stays content-free: titles and states are in the answer alone. Where others read and the person's own
  // kinds were withheld, the turn offers that person (only them) their own status in place (`owner_view`).
  const ownerView = turn.audience === "project_shared" && read.result.withheld.length > 0;
  return { modelResult: read.result, summary: { tool_name: TOOL, ok: true, ...(ownerView ? { owner_view: true as const } : {}) } };
}

/**
 * `monitoring.status.mine`: the signed-in person's own monitoring, as a conversation only they read of the given
 * Project (which they must read; otherwise none) would list it — the owner-only panel a shared conversation shows
 * them. It reaches their browser only: no model, Run event or other reader.
 */
export async function listOwnMonitoringStatus(db: Pool, config: ServerConfig, identity: { spaceId: string; userId: string }, rawInput: unknown): Promise<MonitoringStatusListResult> {
  const input = MonitoringStatusMineInputSchema.parse(rawInput ?? {});
  try { await lockActivePerson(db, identity.spaceId, identity.userId); } catch { throw hidden(); }
  if (input.scope === "project" && input.project_id === undefined) {
    throw new OperationRefusal(422, "monitoring", "A one-Project read names its Project.", { code: "monitoring_project_required" });
  }
  // A Project the person does not read (left, deleted, never theirs) is refused as unknown — never answered with their
  // Space-wide work, counts or another Project's rules in its place. With `scope: project` (the automation center's
  // Project view) only that Project's work is listed; without it, the Project is the conversation the owner-only panel
  // belongs to, which lists the person's own work as a private conversation of it would.
  if (input.project_id !== undefined && !await canReadProject(db, identity.spaceId, input.project_id, identity.userId)) throw hidden();
  const turn: MonitoringTurn = { person: identity.userId, spaceId: identity.spaceId, projectId: input.project_id ?? null, audience: "private",
    ...(input.scope === "project" ? { scope: "project" as const } : {}) };
  const read = await readMonitoringStatus(db, config, null, turn, { categories: input.categories, limit: input.limit, cursor: input.cursor });
  if (!read.ok) throw new OperationRefusal(409, "monitoring", "That cursor does not belong to this read. Start again without it.", { code: "monitoring_cursor_invalid" });
  return read.result;
}

async function readMonitoringStatus(db: Pool, config: ServerConfig, runId: string | null, turn: MonitoringTurn,
  input: { categories?: MonitoringCategory[] | undefined; limit?: number | undefined; cursor?: string | undefined }): Promise<{ ok: true; result: MonitoringStatusListResult } | { ok: false }> {
  const requested = MONITORING_CATEGORIES.filter((category) => !input.categories || input.categories.includes(category));
  const selection = selectionKey(requested);
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor, selection);
  if (input.cursor !== undefined && !cursor) return { ok: false };
  const limit = Math.min(input.limit ?? DEFAULT_LIMIT, MONITORING_STATUS_PAGE_MAX);

  const withheld = new Set<MonitoringCategory>();
  const unavailable = new Set<MonitoringCategory>();
  const truncated = new Set<MonitoringCategory>();
  const counts: Record<string, number> = {};
  const byCategory = new Map<MonitoringCategory, MonitoringStatusItem[]>();
  const ctx: CollectorContext = { db, config, runId, turn };
  const scope = turn.scope === "project" ? turn.projectId : null;
  for (const group of GROUPS) {
    const wanted = group.categories.filter((category) => requested.includes(category));
    if (!wanted.length) continue;
    const allowed = turn.audience === "private" ? wanted : wanted.filter((category) => group.shared && PROJECT_SHARED_CATEGORIES.has(category));
    for (const category of wanted) if (!allowed.includes(category)) withheld.add(category);
    if (!allowed.length) continue;
    let found: Partial<Record<MonitoringCategory, Collected>> | null;
    try { found = await group.read(ctx); } catch {
      for (const category of allowed) unavailable.add(category);
      continue;
    }
    for (const category of allowed) {
      const collected = found?.[category];
      // A collector that answered for none of its kinds was refused by that kind's own turn rule: withheld, not empty.
      if (!collected) { withheld.add(category); continue; }
      const items = (scope ? await withinProject(db, turn, category, collected.items) : [...collected.items]).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      byCategory.set(category, items);
      counts[category] = items.length;
      if (collected.truncated) truncated.add(category);
    }
  }

  const ordered = requested.flatMap((category) => (byCategory.get(category) ?? []).map((value) => ({ k: MONITORING_CATEGORIES.indexOf(category), value })));
  const after = cursor ? ordered.filter(({ k, value }) => k > cursor.k || (k === cursor.k && value.id > cursor.i)) : ordered;
  const page = after.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = after.length > limit && last ? encodeCursor({ k: last.k, i: last.value.id, s: selection }) : null;
  // The viewer's one work decision per listed item (ADR 0040): what they — with this turn's Agent — may do, whether it runs
  // on its own basis, and what its runs proved. Undecidable here (a fault): left out, never guessed.
  const agentId = runId ? (await db.query<{ agent_id: string | null }>(`SELECT agent_id FROM runs WHERE id=$1`, [runId])).rows[0]?.agent_id ?? null : null;
  const { workItemAuthority } = await import("./workItemAuthority.js");
  const items = await Promise.all(page.map(async ({ value }) => {
    const work = await workItemAuthority(db, { category: value.category, spaceId: turn.spaceId, id: value.id, personUserId: turn.person, agentId, item: value, gmailPush: config.gmailPush !== null }).catch(() => null);
    return work ? { ...value, work } : value;
  }));
  return { ok: true, result: {
    ok: true, checked_at: new Date().toISOString(), audience: turn.audience,
    items, next_cursor: nextCursor, counts,
    withheld: [...withheld], truncated: [...truncated], unavailable: [...unavailable],
    next_step: nextStep(turn, { gmail: requested.some((kind) => kind.startsWith("gmail_")), total: ordered.length, nextCursor: nextCursor !== null, withheld: withheld.size > 0, truncated: truncated.size > 0, unavailable: unavailable.size > 0 }),
  } };
}

/**
 * A one-Project read keeps only items whose work belongs to that Project (`loadWorkSubject`'s Project: a Project item, or
 * the person's own rule posting into it), decided on the server for every kind — collectors that already read within the
 * Project lose nothing, and a kind without a Project (a mailbox) or one undecidable here is left out, never guessed in.
 */
async function withinProject(db: Pool, turn: MonitoringTurn, category: MonitoringCategory, items: readonly MonitoringStatusItem[]): Promise<MonitoringStatusItem[]> {
  const { loadWorkSubject } = await import("../access/workSubjects.js");
  const kept: MonitoringStatusItem[] = [];
  for (const item of items) {
    const subject = await loadWorkSubject(db, category, turn.spaceId, item.id, turn.person, projectRuleWorkSubject).catch(() => null);
    if (subject?.projectId === turn.projectId) kept.push(item);
  }
  return kept;
}

function nextStep(turn: MonitoringTurn, found: { gmail: boolean; total: number; nextCursor: boolean; withheld: boolean; truncated: boolean; unavailable: boolean }): string {
  const parts = [
    "Report each item from its state, delivery and times. Call something real-time only where delivery is realtime; scheduled, delayed and unknown are not. A null time is unknown or does not apply — never say it ran just now, and never invent a next time.",
    "failing retries by itself; needs_owner waits for its owner (reconnect, new card, repair, resume); needs_operator waits for the instance's operator; ended stays stopped. Give each item's next_step; this read changes nothing and starts nothing.",
  ];
  if (found.gmail && turn.projectId) parts.push("For Project Gmail check project.resource_grant.list with {} for current shared access and pending requests. New mail and daily checks use one shared application rule. Never infer a missing connection from withheld or empty lists.");
  if (turn.audience === "project_shared") parts.push("Others read this conversation, so only this Project's Automations, Project monitoring, Following topics, processing rules on its own Sources and Gmail application updates shared with it are listed. withheld kinds are the person's own: this conversation shows them to that person alone, in an owner-only status panel under your reply where they can also pause, resume or delete their Gmail monitors; you do not see it. Mention that panel only for personal monitoring questions. Never guess what it holds.");
  if (found.withheld && turn.audience === "private") parts.push("withheld kinds were refused by their own read rule for this turn: unknown here, not empty.");
  if (found.unavailable) parts.push("unavailable kinds could not be read now: say their status is unknown, not that there are none.");
  if (found.truncated) parts.push("truncated kinds have more items than were read: say so and narrow with categories.");
  if (found.nextCursor) parts.push("More items follow: call again with next_cursor and the same categories before saying this is everything.");
  if (!found.total && !found.withheld && !found.unavailable) parts.push("Nothing of the requested kinds is set up that this conversation may show.");
  parts.push("For detail use the item's detail_tool where the run has it (source.gmail.monitoring.status explains Gmail mailboxes, their fault history and application updates).");
  return parts.join(" ").slice(0, 2000);
}

/** `monitoring.status.mine` (HTTP query): user principal only, their own state; never an Agent tool. */
export function monitoringStatusMineRegistration(config: ServerConfig, definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration {
  return {
    definition: definitions.get("monitoring.status.mine")!,
    readKind: "metadata",
    async resolve(_db, _raw, actor) { return { authority: `monitoring_status:${actor.on_behalf_of_user_id ?? "none"}`, targets: {}, resourceType: "run", resourceId: null }; },
    async authorize(_db, _raw, actor) { if (actor.principal.kind !== "user" || !actor.on_behalf_of_user_id) throw hidden(); },
    // A read-only host read of Rainver's own state, as the Agent tool's: each collector reads through its owning
    // module (one opens its plugin's own transaction), so it runs outside the core's transaction and writes nothing.
    async execute(_db, raw, actor) {
      return runHostWorkOutsideOperation(() => listOwnMonitoringStatus(getDbPool(config.databaseUrl!), config, { spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! }, raw));
    },
  };
}

export function registerMonitoringStatusExecutors(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async (input) => listMonitoringStatus(getDbPool(config.databaseUrl!), config, run.id, run.space_id, input));
}
