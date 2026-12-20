/**
 * "All Sources" (`GET /me/information-center/sources`): every Source connection the person reads,
 * in each Space they are an active member of — used by a follow or not, active, paused, archived or
 * failing — with its statistics, running state, the follows that use or chose it, and why it needs
 * attention with where that is resolved.
 *
 * Person-scoped (SECURITY_AND_ACCESS_BOUNDARIES §8b): the browsed Space is ignored; each Space is read
 * through the Source's own read decision without Space oversight (`contentReadSql`, includeOversight
 * false), follows through the goal read (`goalVisibleSql`), item counts through each item's gate
 * (`goalItemReadableSql`). Another person's credential use, private follows and their bindings are
 * never named; account use is shown only to the Source's owner. Writes nothing.
 */
import { INFORMATION_SOURCE_LIMIT, InformationSourceQuerySchema, type InformationSource, type InformationSourceChange, type InformationSourceFollow, type InformationSourceList, type SourceGoalSourcePreference } from "@rainver/protocol";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { HttpError, type Pool } from "../routeUtils/common.js";
import { cursorText } from "./keys.js";
import { canReadProject } from "../projects/access.js";
import { goalItemReadableSql, goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { goalPresentationTitleSql } from "../sources/goals/presentation.js";
import { channelTopicSql } from "../sources/sourceConnectionScheduler.js";

/** Codes a topic owner resolves by confirming the changed Source on the topic page (goals/reconfirm.ts). */
const CHANGED = new Set(["source_authority_revoked", "source_scope_changed"]);
const ACCESS = new Set(["source_unavailable", "source_goal_source_inactive", "source_access_denied", "source_credential_required", "source_native_credential_required"]);
const CHANGES_PER_SOURCE = 20;

interface SourceRow {
  id: string; space_id: string; name: string; project_id: string | null; project_name: string | null; owner_user_id: string; owner_name: string | null;
  status: string; repair_status: string; has_credential: boolean; access_level: string; provider: string | null;
  channels: number; items: number; last_collected_at: string | null; addresses: string[] | null;
}
interface BindingRow {
  source_connection_id: string; goal_id: string; goal_status: string; owner_user_id: string; project_id: string | null; title: string | null;
  status: string; failures: number; last_success_at: string | null; error: string | null; next_run_at: string | null; collecting: boolean; in_plan: boolean;
  collector?: "channel";
}
interface ChangeRow {
  id: string; goal_id: string; source_connection_id: string; preference: SourceGoalSourcePreference; previous_preference: SourceGoalSourcePreference;
  actor_kind: "person" | "agent"; actor_user_id: string; reason: string; created_at: string; undone_at: string | null; undo_of_change_id: string | null;
  latest: boolean; goal_owner: string; goal_status: string; project_id: string | null; title: string | null;
}

const iso = (value: string | Date | null) => value === null ? null : new Date(value).toISOString();
const topicPath = (projectId: string | null, goalId: string) => projectId ? `/projects/${encodeURIComponent(projectId)}/sources/goals/${encodeURIComponent(goalId)}` : `/library/reading/goals/${encodeURIComponent(goalId)}`;

interface SourceCursor { s: string; n: string; i: string }
function decodeSourceCursor(raw: string | undefined): SourceCursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as SourceCursor;
    // Space and Source ids, and a Space name (which may be empty): bounded and free of NUL, so a bind never fails.
    if (cursorText(c.s, 36) && typeof c.n === "string" && (c.n === "" || cursorText(c.n, 1000)) && cursorText(c.i, 36)) return c;
  } catch { /* fall through */ }
  throw new HttpError(422, "information_source_cursor_invalid", { error: "information_source_cursor_invalid" });
}
const encodeSourceCursor = (c: SourceCursor) => Buffer.from(JSON.stringify(c), "utf8").toString("base64url");

/**
 * Scope is applied in SQL before paging: a Project view reads only that Project's Sources (after the person's own read
 * of the Project), a detail only its one Source, so no other private Source is fetched to be filtered in the browser.
 * Pages walk Spaces by id, then Source name and id, by keyset (`next_cursor`), so nothing is cut at a fixed ceiling.
 */
export async function readSources(db: Pool, userId: string, rawQuery: unknown = {}): Promise<InformationSourceList> {
  const parsed = InformationSourceQuerySchema.safeParse(rawQuery ?? {});
  if (!parsed.success) throw new HttpError(422, "Invalid All Sources filter");
  const query = parsed.data;
  const cursor = decodeSourceCursor(query.cursor);
  const limit = query.limit ?? INFORMATION_SOURCE_LIMIT;
  const readable = await listReadableSpaces(db, userId);
  if (query.space_id && !readable.some(s => s.id === query.space_id)) throw new HttpError(404, "information_source_scope_unavailable", { error: "information_source_scope_unavailable" });
  if (query.project_id && !(await canReadProject(db, query.space_id!, query.project_id, userId))) throw new HttpError(404, "information_source_scope_unavailable", { error: "information_source_scope_unavailable" });
  const spaces = readable.filter(s => (!query.space_id || s.id === query.space_id) && (!cursor || s.id >= cursor.s)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const types = new Map((await db.query<{ id: string; type: string; role: string }>(
    "SELECT s.id,s.type,m.role FROM spaces s JOIN space_memberships m ON m.space_id=s.id AND m.user_id=$2 AND m.status='active' WHERE s.id=ANY($1::varchar[])",
    [spaces.map(s => s.id), userId],
  )).rows.map(r => [r.id, r]));
  const definition = contentResourceDefinition("source_connection")!;
  const sources: InformationSource[] = [];
  const unavailable: string[] = [];
  let truncated = false;
  let last: SourceCursor | null = null;
  for (const space of spaces) {
    const remaining = limit - sources.length;
    if (remaining <= 0) { truncated = true; break; }
    const after = cursor && cursor.s === space.id ? cursor : null;
    try {
      const rows = (await db.query<SourceRow>(
        `SELECT sc.id,sc.space_id,sc.name,sc.project_id,p.name AS project_name,sc.owner_user_id,u.display_name AS owner_name,sc.status,sc.repair_status,
                sc.credential_id IS NOT NULL AS has_credential,
                ${contentAccessLevelSql({ definition, alias: "sc", userExpr: "$2", includeOversight: false })} AS access_level,
                prov.display_name AS provider,
                (SELECT count(*)::int FROM source_channels ch WHERE ch.source_connection_id=sc.id AND ch.space_id=sc.space_id AND ch.status<>'archived') AS channels,
                (SELECT count(*)::int FROM source_items si WHERE si.connection_id=sc.id AND si.space_id=sc.space_id AND ${goalItemReadableSql("si", "$2")}) AS items,
                (SELECT max(si.first_seen_at) FROM source_items si WHERE si.connection_id=sc.id AND si.space_id=sc.space_id AND ${goalItemReadableSql("si", "$2")}) AS last_collected_at,
                ARRAY(SELECT DISTINCT COALESCE(NULLIF(ch.endpoint_url,''),ch.query_fingerprint) FROM source_channels ch
                       WHERE ch.source_connection_id=sc.id AND ch.space_id=sc.space_id AND ch.status<>'archived' AND COALESCE(NULLIF(ch.endpoint_url,''),ch.query_fingerprint) IS NOT NULL) AS addresses
           FROM source_connections sc
           LEFT JOIN projects p ON p.id=sc.project_id AND p.space_id=sc.space_id
           LEFT JOIN users u ON u.id=sc.owner_user_id
           LEFT JOIN source_provider_connectors pc ON pc.id=sc.provider_connector_id
           LEFT JOIN source_providers prov ON prov.id=pc.provider_id
          WHERE sc.space_id=$1 AND sc.deleted_at IS NULL
            AND COALESCE((sc.config_json->>'native_draft')::boolean,false)=false
            AND ($4::varchar IS NULL OR sc.project_id=$4::varchar)
            AND ($5::varchar IS NULL OR sc.id=$5::varchar)
            AND ($6::varchar IS NULL OR (sc.name,sc.id)>($6::varchar,$7::varchar))
            AND ${contentReadSql("source_connection", "sc", "$2", { includeOversight: false })}
          ORDER BY sc.name,sc.id LIMIT $3`,
        [space.id, userId, remaining + 1, query.project_id ?? null, query.source_connection_id ?? null, after?.n ?? null, after?.i ?? null],
      )).rows;
      if (rows.length > remaining) { truncated = true; rows.length = remaining; }
      if (!rows.length) continue;
      last = { s: space.id, n: rows[rows.length - 1]!.name, i: rows[rows.length - 1]!.id };
      const ids = rows.map(r => r.id);
      const bindings = (await db.query<BindingRow>(
        `SELECT b.source_connection_id,b.goal_id,g.status AS goal_status,g.owner_user_id,g.project_id,${goalPresentationTitleSql("g")} AS title,
                b.status,b.failures,b.last_success_at,
                COALESCE(b.fixture_json->>'collection_error',b.fixture_json->>'repair_block_reason',
                  CASE WHEN b.status<>'active' THEN (SELECT r.result_json->>'error' FROM source_goal_runs r WHERE r.binding_id=b.id AND r.space_id=b.space_id AND r.status='failed' AND NOT EXISTS(
                    SELECT 1 FROM source_goal_runs later WHERE later.binding_id=b.id AND later.space_id=b.space_id AND later.status IN ('succeeded','insufficient') AND later.started_at>r.started_at)
                    ORDER BY r.started_at DESC LIMIT 1) END) AS error,
                (SELECT t.next_run_at FROM scheduler_tasks t WHERE t.task_type='source_goal_tick' AND t.task_key=g.id AND t.status='active' AND g.status='running') AS next_run_at,
                (b.status='collecting' OR b.lease_until>now()) AS collecting,
                (g.active_version_id IS NULL OR EXISTS(SELECT 1 FROM source_goal_versions v CROSS JOIN LATERAL jsonb_array_elements(v.plan_json->'sources') s
                   WHERE v.id=g.active_version_id AND s->>'source_connection_id'=b.source_connection_id)) AS in_plan
           FROM source_goal_bindings b JOIN source_goals g ON g.id=b.goal_id AND g.space_id=b.space_id
          WHERE b.space_id=$1 AND b.source_connection_id=ANY($3::varchar[]) AND ${goalVisibleSql("g", "$2")}
          ORDER BY b.goal_id`,
        [space.id, userId, ids],
      )).rows;
      // Channel topics (a Source monitor collecting on its own rule) have no goal binding: their one Source is their
      // Channel's connection, its state read from the Channel's own scans and the topic's tick (as channelFollowState.ts).
      const channelTopics = (await db.query<BindingRow>(
        `SELECT ch.source_connection_id,g.id AS goal_id,g.status AS goal_status,g.owner_user_id,g.project_id,${goalPresentationTitleSql("g")} AS title,
                CASE WHEN g.status='paused' OR ch.status<>'active' THEN 'paused' WHEN blocked.reason IS NOT NULL OR latest.status='failed' THEN 'failed' ELSE 'active' END AS status,
                CASE WHEN latest.status='failed' THEN 1 ELSE 0 END AS failures,
                success.at AS last_success_at,
                COALESCE(blocked.reason,CASE WHEN latest.status='failed' THEN COALESCE(latest.error_code,'source_collection_failed') END) AS error,
                CASE WHEN g.status NOT IN ('paused','deleted') AND tick.status='active' THEN tick.next_run_at END AS next_run_at,
                EXISTS(SELECT 1 FROM extraction_jobs j WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status IN ('pending','running')) AS collecting,
                true AS in_plan,'channel' AS collector
           FROM source_goals g
           JOIN source_channels ch ON ch.id=g.legacy_channel_id AND ch.space_id=g.space_id
           LEFT JOIN scheduler_tasks tick ON tick.task_type='source_goal_tick' AND tick.task_key=g.id
           LEFT JOIN LATERAL (SELECT max(COALESCE(j.completed_at,j.created_at)) AS at FROM extraction_jobs j
                  WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status='succeeded') success ON true
           LEFT JOIN LATERAL (SELECT j.status,j.error_code FROM extraction_jobs j
                  WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status IN ('succeeded','failed')
                  ORDER BY COALESCE(j.completed_at,j.started_at,j.created_at) DESC,j.id DESC LIMIT 1) latest ON true
           -- A refused due slot is current until a later successful scan supersedes it.
           LEFT JOIN LATERAL (SELECT tick.metadata_json->>'blocked_reason' AS reason
                  WHERE tick.metadata_json->>'blocked_reason' IS NOT NULL AND NOT (success.at IS NOT NULL AND tick.last_run_at IS NOT NULL AND success.at>tick.last_run_at)) blocked ON true
          WHERE g.space_id=$1 AND ${channelTopicSql("g")} AND g.status<>'deleted' AND ch.source_connection_id=ANY($3::varchar[]) AND ${goalVisibleSql("g", "$2")}
          ORDER BY g.id`,
        [space.id, userId, ids],
      )).rows;
      bindings.push(...channelTopics);
      const changes = (await db.query<ChangeRow>(
        `SELECT c.id,c.goal_id,c.source_connection_id,c.preference,c.previous_preference,c.actor_kind,c.actor_user_id,c.reason,c.created_at,c.undone_at,c.undo_of_change_id,
                c.seq=(SELECT max(l.seq) FROM source_goal_source_changes l WHERE l.goal_id=c.goal_id AND l.source_connection_id=c.source_connection_id) AS latest,
                g.owner_user_id AS goal_owner,g.status AS goal_status,g.project_id,${goalPresentationTitleSql("g")} AS title
           FROM source_goal_source_changes c JOIN source_goals g ON g.id=c.goal_id AND g.space_id=c.space_id
          WHERE c.space_id=$1 AND c.source_connection_id=ANY($3::varchar[]) AND ${goalVisibleSql("g", "$2")}
          ORDER BY c.seq DESC`,
        [space.id, userId, ids],
      )).rows;
      const member = types.get(space.id);
      const admin = member?.role === "owner" || member?.role === "admin";
      const keyed = new Map<string, string[]>();
      for (const row of rows) for (const address of row.addresses ?? []) keyed.set(`${row.provider ?? ""}|${address}`, [...(keyed.get(`${row.provider ?? ""}|${address}`) ?? []), row.id]);
      for (const row of rows) sources.push(project(row, { id: space.id, name: space.name, type: member?.type ?? "personal" }, userId, admin,
        bindings.filter(b => b.source_connection_id === row.id), changes.filter(c => c.source_connection_id === row.id), keyed));
    } catch {
      unavailable.push(space.id);
    }
  }
  return {
    sources,
    counts: {
      total: sources.length,
      used: sources.filter(s => s.used).length,
      unused: sources.filter(s => !s.used).length,
      paused: sources.filter(s => s.state === "paused").length,
      attention: sources.filter(s => s.problem !== null).length,
    },
    truncated,
    next_cursor: truncated && last ? encodeSourceCursor(last) : null,
    unavailable_spaces: unavailable,
  };
}

function project(row: SourceRow, space: { id: string; name: string; type: string }, userId: string, admin: boolean, bindings: BindingRow[], changes: ChangeRow[], keyed: Map<string, string[]>): InformationSource {
  const mine = row.owner_user_id === userId;
  const managePath = mine || admin ? `/sources/${encodeURIComponent(row.id)}` : null;
  const latestBy = new Map<string, ChangeRow>();
  for (const change of changes) if (change.latest) latestBy.set(change.goal_id, change);
  // A follow that only chose this Source (no binding) is listed only within its own scope — the topic owner's Source in
  // the same Project or personal — so another Project's or person's follow never joins this Source's list.
  const chosenInScope = (c: ChangeRow) => c.preference !== "none" && c.goal_owner === row.owner_user_id && c.project_id === row.project_id;
  const goalIds = [...new Set([...bindings.filter(b => b.in_plan).map(b => b.goal_id), ...[...latestBy.values()].filter(chosenInScope).map(c => c.goal_id)])];
  const follows: InformationSourceFollow[] = goalIds.map(goalId => {
    const binding = bindings.find(b => b.goal_id === goalId && b.in_plan) ?? null;
    const choice = latestBy.get(goalId) ?? null;
    const meta = binding ?? changes.find(c => c.goal_id === goalId)!;
    const owner = "owner_user_id" in meta ? meta.owner_user_id : meta.goal_owner;
    const status = "goal_status" in meta ? meta.goal_status : "";
    return {
      goal_id: goalId,
      title: meta.title,
      project_id: meta.project_id,
      collector: binding?.collector ?? "plan",
      status,
      can_manage: owner === userId && status !== "deleted",
      binding_status: binding?.status ?? null,
      health: binding ? bindingHealth(binding) : null,
      error: binding?.error ?? null,
      preference: choice?.preference ?? "none",
      preference_by: choice && choice.preference !== "none" ? choice.actor_kind : null,
      latest_change_id: choice?.id ?? null,
    };
  });
  const included = follows.filter(f => f.binding_status !== null && f.preference !== "excluded" && f.status !== "deleted");
  const active = bindings.filter(b => b.in_plan && included.some(f => f.goal_id === b.goal_id));
  const used = included.length > 0;
  const problem = problemOf(row, mine, managePath, active, userId);
  const collecting = active.some(b => b.collecting && b.goal_status === "running");
  const state: InformationSource["state"] = row.status === "archived" ? "archived" : row.status === "paused" ? "paused"
    : collecting ? "collecting" : problem?.kind === "failing" ? "failing" : problem ? "attention" : used ? "healthy" : "unused";
  const successes = active.map(b => b.last_success_at).filter((v): v is string => !!v).map(v => Date.parse(v));
  const next = active.map(b => b.next_run_at).filter((v): v is string => !!v).map(v => Date.parse(v));
  const history: InformationSourceChange[] = changes.slice(0, CHANGES_PER_SOURCE).map(c => ({
    id: c.id, goal_id: c.goal_id, preference: c.preference, previous_preference: c.previous_preference,
    actor: c.actor_kind === "agent" ? "agent" : c.actor_user_id === userId ? "you" : "other",
    reason: c.reason, created_at: iso(c.created_at)!, undone: !!c.undone_at, undo_of_change_id: c.undo_of_change_id,
    can_undo: c.latest && !c.undone_at && c.goal_owner === userId && c.goal_status !== "deleted",
  }));
  const duplicates = new Set<string>();
  for (const address of row.addresses ?? []) for (const id of keyed.get(`${row.provider ?? ""}|${address}`) ?? []) if (id !== row.id) duplicates.add(id);
  return {
    source_connection_id: row.id,
    name: row.name,
    provider: row.provider,
    space,
    project: row.project_id ? { id: row.project_id, name: row.project_name ?? "" } : null,
    scope: row.project_id ? "project" : "personal",
    owner: mine ? { kind: "you", name: null } : { kind: "other", name: row.owner_name },
    status: row.status,
    repair_status: row.repair_status,
    access_level: row.access_level === "summary" ? "summary" : "full",
    account: mine ? (row.has_credential ? "connected" : "none") : null,
    used,
    state,
    problem,
    stats: {
      items: row.items,
      channels: row.channels,
      last_collected_at: iso(row.last_collected_at),
      last_success_at: successes.length ? new Date(Math.max(...successes)).toISOString() : null,
      failures: active.reduce((sum, b) => sum + b.failures, 0),
      next_check_at: next.length ? new Date(Math.min(...next)).toISOString() : null,
    },
    follows,
    changes: history,
    duplicates: [...duplicates],
    manage_path: managePath,
  };
}

function bindingHealth(b: BindingRow) {
  if (b.collecting) return "collecting";
  if (b.collector === "channel" && b.status === "paused") return "stopped";
  if (b.status === "active") return "ok";
  if (b.status === "cooldown") return "backoff";
  if (b.status === "repair_required" || b.status === "repairing") return "failing";
  return b.error ? "failing" : "stopped";
}

function problemOf(row: SourceRow, mine: boolean, managePath: string | null, active: BindingRow[], userId: string): InformationSource["problem"] {
  const byOwner = mine ? "you" as const : "source_owner" as const;
  if (row.status === "archived") return { kind: "archived", code: null, resolvable_by: byOwner, repair_path: managePath };
  if (row.status === "paused") return { kind: "paused", code: null, resolvable_by: byOwner, repair_path: managePath };
  if (row.repair_status === "repair_required" || row.repair_status === "disabled") return { kind: "repair", code: row.repair_status, resolvable_by: byOwner, repair_path: managePath };
  for (const b of active) {
    const ownTopic = b.owner_user_id === userId;
    if (b.error && CHANGED.has(b.error) && b.status === "paused") return { kind: "needs_confirmation", code: b.error, resolvable_by: ownTopic ? "you" : "topic_owner", repair_path: ownTopic ? topicPath(b.project_id, b.goal_id) : null };
    if (b.error && ACCESS.has(b.error)) {
      const credential = /credential/.test(b.error);
      return { kind: "access", code: b.error, resolvable_by: credential && ownTopic ? "you" : byOwner, repair_path: credential && mine ? "/sources/access" : managePath };
    }
  }
  const failing = active.find(b => bindingHealth(b) === "failing");
  if (failing) {
    const ownTopic = failing.owner_user_id === userId;
    return { kind: "failing", code: failing.error, resolvable_by: ownTopic ? "you" : "topic_owner", repair_path: ownTopic ? topicPath(failing.project_id, failing.goal_id) : managePath };
  }
  return null;
}
