/**
 * Which Gmail task a card is about (ADR 0039 §3). A mailbox and Project may hold several independent digests or
 * application-update automations of one kind, also identical ones, so a drafting tool never takes "the" digest of a
 * kind: `create_new` drafts another one, `digest_id` changes exactly that one (or, for an ended rule that still owes
 * its owner a new card, sets it up again), and a request naming neither while one exists is answered with the
 * candidates to choose from — except that with nothing in force and exactly one ended rule owing a new card, asking
 * for the kind again sets that one up again. Nothing here picks the first of several rows.
 *
 * Candidates are content-free (kind, state, schedule, whether they deliver into this conversation, when they were set
 * up). Where others read the conversation only those delivering their results here are listed by id; the owner's
 * other ones are only counted, so their existence elsewhere is not described to the conversation. A task named by its
 * id (from the owner's own status list) is addressed wherever the owner drafts: the card is theirs alone.
 */
import type { GmailDigestKind, GmailTaskCandidate } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { applicationDailyCheck } from "./gmailApplicationCatchUp.js";
import { dailyCheckText } from "./gmailCardText.js";
import { summaryRuleText } from "./gmailDigestSchedule.js";
import type { DigestRow } from "./gmailDigests.js";
import { GMAIL_DIGEST_OWED_SQL } from "./gmailMonitoringHealth.js";
import { liveGmailConsentSql } from "./gmailAgentReadGrants.js";

/**
 * Digest `d` is in force or waiting for its owner, as its owner's list shows it (`gmailDigestStatus`): not ended, and its
 * consent live — or paused for re-confirmation, which keeps it. One whose consent ended reads as ended and is no candidate.
 */
const SHOWN_LIVE_SQL = `(d.status<>'ended' AND (d.last_error_code='gmail_digest_reconfirm_required' OR EXISTS (SELECT 1 FROM plugin_data_grants g
  JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
  WHERE ${liveGmailConsentSql("core:gmail_digest", "IN ('daily_digest','rule_digest','application_update')", "d.space_id", "d.owner_user_id")} AND g.id=d.grant_id)))`;

export interface GmailTaskTargetInput { digest_id?: string; create_new?: true }

export type GmailTaskTarget =
  | { mode: "new" }
  | { mode: "change"; row: DigestRow }
  | { mode: "rebuild"; row: DigestRow }
  | { mode: "choose"; code: "gmail_digest_target_ambiguous" | "gmail_digest_target_not_found" | "gmail_digest_target_conflict"; message: string;
      candidates: GmailTaskCandidate[]; elsewhere: number; live: DigestRow[] };

const KIND_LABEL: Record<GmailDigestKind, string> = { daily: "scheduled digest", rule: "monitor-match digest", application: "application-update automation" };

/** What tells one task apart from another of its kind: its schedule. */
export function gmailTaskScheduleText(row: Pick<DigestRow, "kind" | "local_time" | "time_zone" | "catch_up_schedule" | "delivery_schedule">): string {
  if (row.kind === "daily") return summaryRuleText(row as Parameters<typeof summaryRuleText>[0]).slice(0, 400);
  if (row.kind === "rule") return "when a new-mail monitor of the mailbox matches";
  return `new mail; missed mail looked for ${dailyCheckText(applicationDailyCheck(row))}`.slice(0, 400);
}

/**
 * Resolves the target of a card for `kind` on this mailbox and Project of `owner`. `here`: the session the card is drafted
 * in; `shared`: others read it. `delivery`: where a task of this kind delivers (`session_id` for summaries, the shared
 * results destination `notice_session_id` for automations).
 */
export async function resolveGmailTaskTarget(db: Queryable, scope: {
  spaceId: string; owner: string; connectionId: string; projectId: string; kind: GmailDigestKind; here: string; shared: boolean;
}, input: GmailTaskTargetInput): Promise<GmailTaskTarget> {
  const all = (await db.query<DigestRow & { owed: boolean; shown_live: boolean }>(
    `SELECT d.*,${GMAIL_DIGEST_OWED_SQL} AS owed,${SHOWN_LIVE_SQL} AS shown_live FROM gmail_digests d
      WHERE d.space_id=$1 AND d.owner_user_id=$2 AND d.gmail_connection_id=$3 AND d.project_id=$4 AND d.kind=$5
        -- The owner's card addresses their personal tasks only: a Project rule on their offer is the Project's (ADR 0040 §1).
        AND d.ownership='personal'
        AND (${SHOWN_LIVE_SQL} OR ${GMAIL_DIGEST_OWED_SQL} OR d.id=$6)
      ORDER BY d.created_at,d.id`,
    [scope.spaceId, scope.owner, scope.connectionId, scope.projectId, scope.kind, input.digest_id ?? ""])).rows;
  // The tasks there are to choose from: those in force or waiting for their owner, and ended ones that owe a new card.
  const rows = all.filter((row) => row.shown_live || row.owed);
  const deliversHere = (row: DigestRow) => (scope.kind === "application" ? row.notice_session_id : row.session_id) === scope.here;
  const listed = rows.filter((row) => !scope.shared || deliversHere(row));
  const candidates = listed.map((row): GmailTaskCandidate => ({
    digest_id: row.id, kind: row.kind, status: row.shown_live ? row.status : "ended", schedule_description: gmailTaskScheduleText(row), here: deliversHere(row),
    created_at: new Date(row.created_at).toISOString(), ...(!row.shown_live ? { needs_new_card: true } : {}),
  }));
  const live = rows.filter((row) => row.shown_live);
  const choose = (code: Extract<GmailTaskTarget, { mode: "choose" }>["code"], message: string): GmailTaskTarget =>
    ({ mode: "choose", code, message, candidates, elsewhere: rows.length - listed.length, live });
  if (input.digest_id && input.create_new)
    return choose("gmail_digest_target_conflict", "Pass either digest_id (change that one) or create_new (another one), not both.");
  if (input.create_new) return { mode: "new" };
  if (input.digest_id) {
    // Named by its id, the owner's own task is addressed also where others read: the card is the owner's alone.
    const row = all.find((candidate) => candidate.id === input.digest_id);
    if (!row)
      return choose("gmail_digest_target_not_found", `No ${KIND_LABEL[scope.kind]} with that id for this mailbox and Project can be addressed here. Copy an id from the candidates; never compose one.`);
    if (row.shown_live) return { mode: "change", row };
    if (row.owed) return { mode: "rebuild", row };
    return choose("gmail_digest_target_not_found", `That ${KIND_LABEL[scope.kind]} has ended and owes nothing; to set up another one, pass create_new.`);
  }
  if (!rows.length) return { mode: "new" };
  // Nothing in force and exactly one ended rule that owes a new card: asking for this kind again sets that one up again
  // (a new digest that replaces it). Several, or any in force, and the person says which.
  const owed = rows.filter((row) => !row.shown_live);
  if (!live.length && owed.length === 1 && (!scope.shared || deliversHere(owed[0]!))) return { mode: "rebuild", row: owed[0]! };
  return choose("gmail_digest_target_ambiguous", `This mailbox already has ${rows.length === 1 ? "a" : rows.length} ${KIND_LABEL[scope.kind]}${rows.length === 1 ? "" : "s"} in this Project. Ask the person whether to change one of them (pass its digest_id) or to add another one (pass create_new); never pick one yourself.`
    + (rows.length > listed.length ? ` ${rows.length - listed.length} of them deliver elsewhere and are not listed here; the owner addresses those in their private conversation of the Project.` : ""));
}

/** The tool refusal for a target the request did not settle: the candidates to choose from. */
export function gmailTaskChoice(target: Extract<GmailTaskTarget, { mode: "choose" }>) {
  return { error: target.code, message: target.message, candidates: target.candidates, ...(target.elsewhere ? { not_listed_elsewhere: target.elsewhere } : {}) };
}
