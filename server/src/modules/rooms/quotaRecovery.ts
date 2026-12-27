import { conversationAutoContinueAllowed, conversationModelSwitchAllowed } from "../sessions/conversationQuotaPolicy.js";
import { RoomMutationError } from "./roomMutationError.js";
import { applyQuotaModelSwitch, quotaModelAlternative } from "./quotaModelSwitch.js";
import { QuotaRecoverySchema, type QuotaRecovery, type SubscriptionQuotaWindow } from "@rainver/protocol";
import { type Queryable } from "../routeUtils/common.js";
import { canWriteProject } from "../projects/access.js";
import { contentReadSql } from "../access/contentAccessSql.js";
import type { RunRecord } from "../runs/repository.js";
import { contractRecord } from "../runs/contractSnapshot.js";
import { otherAccountForRun } from "./accountRecovery.js";
import { hasSubscriptionQuotaAdmission } from "../hosts/capabilities.js";
import { accountLabel, accountMeasuredSince, cachedQuotaReading, nativeLoginOfRun, refusalEvidenceOfRun, subscriptionLoginOfRun, type QuotaReading } from "./subscriptionLogins.js";
import type { WaitingForQuota } from "./quotaGate.js";

const RECHECK_MS = 15 * 60_000;
/** Queued behind this conversation's current turn, not behind the limit: the minute pass looks each time. */
const TURN_QUEUE_RECHECK_MS = 60_000;
const MAX_WAIT_MS = 7 * 86400_000;

/** A task contract or an explicit task-scoped collaboration supplies sustained-work intent. */
async function recoveryTaskId(db: Queryable, run: RunRecord): Promise<string | null> {
  const source = contractRecord(run.contract_snapshot_json).source as { kind?: string; id?: string } | undefined;
  if (source?.kind === "task" && typeof source.id === "string") return source.id;
  if (!run.run_group_id) return null;
  const row = (await db.query<{ task_id: string | null }>(
    `SELECT COALESCE(parent.budget_json, grp.budget_json)->'collaboration'->>'task_id' AS task_id
       FROM agent_run_groups grp
       LEFT JOIN agent_run_groups parent ON parent.space_id = grp.space_id
         AND parent.id = grp.budget_json->>'container_group_id'
      WHERE grp.space_id = $1 AND grp.id = $2`, [run.space_id, run.run_group_id],
  )).rows[0];
  return row?.task_id ?? null;
}

export async function prepareQuotaRecovery(db: Queryable, run: RunRecord, nextAttempt: number, now = new Date()): Promise<WaitingForQuota | null> {
  const other = await otherAccountForRun(db, run, now);
  // A display-only runtime waits for nothing it can be read back from: its work is only ever taken elsewhere.
  const login = await subscriptionLoginOfRun(db, run.space_id, run.id) ?? await nativeLoginOfRun(db, run.space_id, run.id);
  const user = run.instructed_by_user_id ?? run.owner_user_id;
  if (!login || !user || run.execution_kind !== "agent") return null;
  const reading = await cachedQuotaReading(db, login);
  // What the refused attempt was told is the trusted reset. A measured window
  // adds its own only when it is itself exhausted: a week at 60 % says
  // nothing about the limit that was refused.
  const trusted = (await refusalEvidenceOfRun(db, run.space_id, run.id))?.resets_at ?? null;
  const measured = reading.window && reading.window.utilization >= 100 && isAhead(reading.window.resets_at, now) ? reading.window : null;
  const reset = later(trusted, measured?.resets_at ?? null);
  // First the same model on another account, then another model, then the wait.
  const moves = Boolean(other?.target);
  const alternative = await quotaModelAlternative(db, run);
  const settingsConsent = Boolean(run.session_id && run.agent_id && await conversationModelSwitchAllowed(db,
    run.space_id, run.session_id, run.agent_id, user, run.runtime_profile_id ?? null, run.runtime_key ?? null));
  const switchedModel = !moves && settingsConsent && alternative ? await applyQuotaModelSwitch(db, run, alternative) : null;
  if (!moves && !switchedModel && !hasSubscriptionQuotaAdmission(login.runtime_key)) return null;
  const accountConsent = moves || other?.automatic === true;
  const taskIntent = !settingsConsent && Boolean(await recoveryTaskId(db, run));
  const settingsContinue = !settingsConsent && !taskIntent && Boolean(run.session_id &&
    await conversationAutoContinueAllowed(db, run.space_id, run.session_id, user));
  const auto = accountConsent || settingsConsent || taskIntent || settingsContinue;
  const wait = earlier(reset, other?.earliest_reset ?? null) ?? new Date(now.getTime() + RECHECK_MS).toISOString();
  return {
    window: measured?.kind ?? "session", resets_at: reset, utilization: 100,
    account_label: accountLabel(login), login, held_at: now.toISOString(),
    job: { user_id: user, agent_id: run.agent_id, project_folder_id: run.project_folder_id,
      payload: { run_id: run.id, supervisor_attempt: nextAttempt } },
    recovery: {
      can_switch_model: !switchedModel && Boolean(alternative),
      ...(accountConsent ? { settings_account_switch: true } : {}),
      ...(settingsConsent ? { settings_model_switch: true } : {}),
      ...(settingsContinue ? { settings_auto_continue: true } : {}),
      ...(switchedModel ? { switched_model: switchedModel } : {}),
      auto_continue: auto, refused_at: now.toISOString(), intent_at: now.toISOString(),
      // The vendor's own reset is kept apart from the window's: it is the
      // floor on when this account may run again, and a later reading of
      // another window never moves it.
      ...(trusted ? { refusal_resets_at: trusted } : {}),
      next_check_at: moves || switchedModel ? now.toISOString() : wait,
      expires_at: new Date(now.getTime() + MAX_WAIT_MS).toISOString(),
      pause_reason: auto ? null : "user",
    },
  };
}

function isAhead(time: string | null | undefined, now: Date): boolean {
  return Boolean(time) && Date.parse(time!) > now.getTime();
}

/** The earlier of two known times. */
function earlier(a: string | null, b: string | null): string | null {
  return !a || !b ? a ?? b : Date.parse(a) <= Date.parse(b) ? a : b;
}

/** The later of two known times; an unknown one never moves the other. */
function later(a: string | null, b: string | null): string | null {
  return !a || !b ? a ?? b : Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * The window that holds this Run back, if one does. A switched model waits
 * for the account's own meter, never for the refusal it was switched away
 * from. Usage does not fall before its window resets, so a known reset still
 * ahead holds however old the number is. A window without a known reset holds
 * only as evidence newer than this Run's refusal — and an estimate never
 * outlasts a reset already known, unless the refusal came after that reset.
 */
function holdingWindow(marker: WaitingForQuota, reading: QuotaReading, now: Date, reservePct: number): SubscriptionQuotaWindow | null {
  const recovery = marker.recovery!;
  const window = recovery.switched_model && reading.refusal ? reading.measured ?? null : reading.window;
  if (!window || window.utilization < reservePct) return null;
  if (window.resets_at && !isAhead(window.resets_at, now)) return null;
  if (recovery.switched_model || (window.resets_at && !reading.reset_estimated)) return window;
  const since = reading.reset_estimated ? later(recovery.refused_at, marker.resets_at)! : recovery.refused_at;
  return Date.parse(reading.window_checked_at ?? reading.checked_at ?? "") > Date.parse(since) ? window : null;
}

/**
 * Whether the account can take this Run now. The reset the refusal named is a
 * floor no other window's reading lifts. After it, a reading of the whole
 * account below the reserve line since the refusal proves recovery; otherwise
 * a reset that has passed permits one bounded attempt even if the account
 * cannot be read, and a further refusal still consumes the attempt cap.
 */
export function quotaRecoveryReady(marker: WaitingForQuota, reading: QuotaReading, now: Date, reservePct = 100): boolean {
  const recovery = marker.recovery;
  if (!recovery?.auto_continue || holdingWindow(marker, reading, now, reservePct)) return false;
  if (recovery.switched_model || recovery.switched_account) return true;
  if (isAhead(recovery.refusal_resets_at, now)) return false;
  return (reading.window !== null && reading.window.utilization < reservePct && accountMeasuredSince(reading, recovery.refused_at, now))
    || (marker.resets_at !== null && !isAhead(marker.resets_at, now));
}

/** The cached reading a judgement used: a newer one judges the marker again, whatever its check time says. */
export function quotaReadingClock(reading: QuotaReading): string | null {
  return reading.cache_checked_at ?? reading.checked_at;
}

/** Record why the Run still waits, and when it looks again. */
export function deferQuotaRecovery(marker: WaitingForQuota, reading: QuotaReading, now: Date, reservePct: number, turnBusy: boolean): void {
  const recovery = marker.recovery!;
  recovery.turn_busy = turnBusy;
  delete recovery.account_busy;
  recovery.evaluated_at = quotaReadingClock(reading) ?? recovery.evaluated_at;
  if (turnBusy) {
    recovery.next_check_at = new Date(now.getTime() + TURN_QUEUE_RECHECK_MS).toISOString();
    return;
  }
  const holding = holdingWindow(marker, reading, now, reservePct);
  if (reading.refusal_resets_at) recovery.refusal_resets_at = reading.refusal_resets_at;
  const floor = !recovery.switched_model && isAhead(recovery.refusal_resets_at, now) ? recovery.refusal_resets_at! : null;
  // The window that holds the Run now replaces what was stored: an earlier
  // reset must not be outlasted by one kept from an older reading.
  if (holding) {
    marker.window = holding.kind;
    marker.resets_at = later(floor, holding.resets_at);
    recovery.resets_estimated = reading.reset_estimated === true && !floor;
  }
  const next = nextQuotaRecoveryCheck({ ...reading, window: holding }, now, reservePct, floor);
  recovery.next_check_at = isAhead(marker.resets_at, now) && Date.parse(marker.resets_at!) < Date.parse(next) ? marker.resets_at! : next;
}

/**
 * When a waiting marker looks again: at the refusal's own reset while that is
 * ahead, else when an exhausted window resets, else after a backoff. A window
 * that is not exhausted postpones nothing.
 */
export function nextQuotaRecoveryCheck(reading: QuotaReading, now: Date, reservePct = 100, floor: string | null = null): string {
  if (isAhead(floor, now)) return new Date(floor!).toISOString();
  const window = reading.window;
  const binding = window && window.utilization >= reservePct && window.resets_at ? Date.parse(window.resets_at) : 0;
  return new Date(Math.max(now.getTime() + RECHECK_MS, binding)).toISOString();
}

/** Reauthorize the task and reject stale conversation intent before taking the turn back. */
export async function quotaRecoveryPauseReason(db: Queryable, run: RunRecord, recovery: QuotaRecovery, now: Date): Promise<QuotaRecovery["pause_reason"]> {
  if (Date.parse(recovery.expires_at) <= now.getTime()) return "expired";
  const user = run.instructed_by_user_id ?? run.owner_user_id;
  if (!user) return "authority_changed";
  if (recovery.settings_account_switch && !recovery.switched_account && !await otherAccountForRun(db, run, now)) return "user";
  if (recovery.settings_model_switch && (!run.session_id || !run.agent_id || !await conversationModelSwitchAllowed(
    db, run.space_id, run.session_id, run.agent_id, user, run.runtime_profile_id ?? null, run.runtime_key ?? null))) return "user";
  if (recovery.settings_auto_continue && (!run.session_id || !await conversationAutoContinueAllowed(
    db, run.space_id, run.session_id, user))) return "user";
  const membership = await db.query(
    `SELECT 1 FROM space_memberships WHERE space_id = $1 AND user_id = $2 AND status = 'active'`, [run.space_id, user],
  );
  if (!membership.rows.length || (run.project_id && !await canWriteProject(db, run.space_id, run.project_id, user))) return "authority_changed";
  if (run.run_group_id) {
    const group = await db.query(
      `SELECT 1 FROM agent_run_groups grp LEFT JOIN agent_run_groups parent
         ON parent.space_id = grp.space_id AND parent.id = grp.budget_json->>'container_group_id'
        WHERE grp.space_id = $1 AND grp.id = $2
          AND grp.status NOT IN ('paused', 'cancelled', 'failed')
          AND (parent.id IS NULL OR parent.status NOT IN ('paused', 'cancelled', 'failed'))`, [run.space_id, run.run_group_id],
    );
    if (!group.rows.length) return "authority_changed";
  }
  const taskId = await recoveryTaskId(db, run);
  if (taskId) {
    const task = await db.query(
      `SELECT t.id FROM tasks t WHERE t.space_id = $1 AND t.id = $2 AND t.deleted_at IS NULL
        AND t.status NOT IN ('done', 'cancelled', 'blocked', 'waiting_for_review')
        AND t.updated_at <= $4::timestamptz
        AND ${contentReadSql("task", "t", "$3")}`, [run.space_id, taskId, user, recovery.intent_at],
    );
    if (!task.rows.length) return "authority_changed";
  }
  if (run.session_id) {
    const changed = await db.query(
      `SELECT 1 FROM messages WHERE space_id = $1 AND session_id = $2 AND role = 'user' AND created_at > $3::timestamptz LIMIT 1`,
      [run.space_id, run.session_id, recovery.intent_at],
    );
    if (changed.rows.length) return "conversation_changed";
  }
  return null;
}

/**
 * A person changed which account this Agent uses here: its held work looks
 * again at once, and goes on with that account when it differs. Called in the
 * settings transaction; the minute pass moves it (`quotaGate.ts`).
 */
export async function reconsiderHeldRuns(db: Queryable, target: { spaceId: string; sessionId: string; agentId: string }, now = new Date()): Promise<void> {
  const held = (await db.query<RunRecord & { marker: WaitingForQuota }>(
    `SELECT *, output_json->'waiting_for_quota' AS marker FROM runs
      WHERE space_id = $1 AND session_id = $2 AND agent_id = $3 AND status = 'queued' AND output_json ? 'waiting_for_quota' FOR UPDATE`,
    [target.spaceId, target.sessionId, target.agentId],
  )).rows;
  for (const { marker, ...run } of held) {
    if (!marker.recovery || !(await otherAccountForRun(db, run, now))?.target) continue;
    const recovery: QuotaRecovery = { ...marker.recovery, auto_continue: true, pause_reason: null, turn_busy: false, settings_account_switch: true,
      intent_at: now.toISOString(), next_check_at: now.toISOString(), expires_at: new Date(now.getTime() + MAX_WAIT_MS).toISOString() };
    await db.query(`UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota,recovery}', $3::jsonb), updated_at = now() WHERE space_id = $1 AND id = $2`,
      [run.space_id, run.id, JSON.stringify(recovery)]);
  }
}

/** Must run in the command's transaction; the row lock serializes with scheduler admission. */
export async function updateQuotaRecovery(db: Queryable, spaceId: string, runId: string, automatic: boolean, now = new Date(), switchModel = false): Promise<QuotaRecovery> {
  const row = (await db.query<{ status: string; marker: WaitingForQuota | null }>(
    `SELECT status, output_json->'waiting_for_quota' AS marker FROM runs WHERE space_id = $1 AND id = $2 FOR UPDATE`, [spaceId, runId],
  )).rows[0];
  const parsed = QuotaRecoverySchema.safeParse(row?.marker?.recovery);
  if (row?.status !== "queued" || !row.marker || !parsed.success) {
    throw new RoomMutationError(409, "The Run is no longer waiting for quota recovery. Refresh its status; stop it if it has already resumed.");
  }
  let switchedModel: string | undefined;
  if (switchModel) {
    if (!automatic) throw new RoomMutationError(422, "Model switching requires continuation consent");
    if (parsed.data.switched_model) throw new RoomMutationError(409, "A model switch is already selected for this retry");
    const run = (await db.query<RunRecord>(`SELECT * FROM runs WHERE space_id = $1 AND id = $2`, [spaceId, runId])).rows[0]!;
    // Revalidate the current catalog rather than trusting a stale UI flag.
    const alternative = await quotaModelAlternative(db, run);
    if (!alternative) throw new RoomMutationError(409, "No alternative model is currently available on this CLI");
    switchedModel = await applyQuotaModelSwitch(db, run, alternative);
  }
  const recovery: QuotaRecovery = {
    ...parsed.data, ...(automatic && parsed.data.settings_account_switch ? { settings_account_switch: false } : {}), ...(automatic && parsed.data.settings_model_switch ? { settings_model_switch: false } : {}),
    ...(automatic && parsed.data.settings_auto_continue ? { settings_auto_continue: false } : {}),
    ...(switchedModel ? { switched_model: switchedModel, can_switch_model: false } : {}), auto_continue: automatic, pause_reason: automatic ? null : "user",
    // A person decides here; the queue state is the next pass's to judge.
    turn_busy: false,
    ...(automatic ? { intent_at: now.toISOString(), expires_at: new Date(now.getTime() + MAX_WAIT_MS).toISOString() } : {}),
  };
  // A known reset remains the earliest scheduled retry. Unknown resets are
  // checked for fresh account telemetry, without inventing a physical retry.
  if (automatic) recovery.next_check_at = !recovery.switched_model && row.marker.resets_at && Date.parse(row.marker.resets_at) > now.getTime()
    ? row.marker.resets_at : now.toISOString();
  await db.query(
    `UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota,recovery}', $3::jsonb), updated_at = now()
      WHERE space_id = $1 AND id = $2`, [spaceId, runId, JSON.stringify(recovery)],
  );
  return recovery;
}
