import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import {
  ScopedSettingsStore,
  SETTINGS_KEYS,
  defineScopedSetting,
  parseSpaceUserSettingsScopeId,
  settingsRecord,
  spaceUserSettingsScopeId,
  type ScopedSettingsRead,
} from "../settings/index.js";
import { PgSchedulerTaskStore, type SchedulerTaskRow } from "../scheduler/taskStore.js";
import { addLocalDays, isValidTimezone, zonedLocalToUtc, zonedParts } from "../scheduler/localDay.js";
import { InvalidScheduleError, nextScheduleSlot, normalizeScheduleSpec, parseScheduleSpec } from "../scheduler/scheduleSpec.js";
import type { ScheduleSpec } from "@rainver/protocol";

/** How many complete local days one trigger of a time rule reports at most (oldest first; one report per day). */
export const DAILY_REPORT_RULE_DAYS = 7;


export interface DailyReportSettingRow {
  id: string;
  space_id: string;
  user_id: string;
  enabled: boolean;
  local_time: string;
  timezone: string;
  /**
   * When set, the reports are triggered by this recurring time rule instead of daily at `local_time` (`timezone` is the
   * rule's zone). The data window stays the complete local day: each trigger reports the complete local days not yet
   * reported, at most `DAILY_REPORT_RULE_DAYS` back, one report per day.
   */
  schedule: ScheduleSpec | null;
  include_source_types_json: unknown;
  create_experience_proposals: boolean;
  create_memory_proposals: boolean;
  experience_confidence_threshold: number;
  memory_confidence_threshold: number;
  max_experience_proposals_per_day: number;
  max_memory_proposals_per_day: number;
  last_report_date: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DailyReportSettingsValue {
  enabled: boolean;
  local_time: string;
  timezone: string;
  schedule: ScheduleSpec | null;
  include_source_types: string[];
  create_experience_proposals: boolean;
  create_memory_proposals: boolean;
  experience_confidence_threshold: number;
  memory_confidence_threshold: number;
  max_experience_proposals_per_day: number;
  max_memory_proposals_per_day: number;
}

const VALID_SOURCE_TYPES = new Set(["user_capture"]);
const DAILY_CAPTURE_REPORT_SETTINGS_KEY = SETTINGS_KEYS.dailyCaptureReport;
const DAILY_REPORT_SCHEDULER_TASK_TYPE = "daily_capture_report";

const DEFAULT_DAILY_REPORT_SETTINGS: DailyReportSettingsValue = {
  enabled: false,
  local_time: "09:00",
  timezone: "UTC",
  schedule: null,
  include_source_types: ["user_capture"],
  create_experience_proposals: true,
  create_memory_proposals: true,
  experience_confidence_threshold: 0.6,
  memory_confidence_threshold: 0.7,
  max_experience_proposals_per_day: 5,
  max_memory_proposals_per_day: 3,
};

const DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION = defineScopedSetting<DailyReportSettingsValue>({
  key: DAILY_CAPTURE_REPORT_SETTINGS_KEY,
  scopeType: "space_user",
  defaults: DEFAULT_DAILY_REPORT_SETTINGS,
  parse: parseDailyReportSettings,
  serialize: dailyReportSettingsJson,
});

export class PgDailyReportSettingsRepository {
  private readonly settingsStore: ScopedSettingsStore;
  private readonly schedulerTaskStore: PgSchedulerTaskStore;

  constructor(private readonly db: Queryable) {
    this.settingsStore = new ScopedSettingsStore(db);
    this.schedulerTaskStore = new PgSchedulerTaskStore(db);
  }

  async getOrCreate(spaceId: string, userId: string): Promise<DailyReportSettingRow> {
    const read = await this.settingsStore.getOrCreate(
      DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION,
      dailyReportSettingsScopeId(spaceId, userId),
    );
    return settingRowFromRead(spaceId, userId, read, await this.getSchedulerTask(spaceId, userId));
  }

  async get(spaceId: string, userId: string): Promise<DailyReportSettingRow | null> {
    const read = await this.settingsStore.get(
      DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION,
      dailyReportSettingsScopeId(spaceId, userId),
    );
    if (!read.row) return null;
    return settingRowFromRead(spaceId, userId, read, await this.getSchedulerTask(spaceId, userId));
  }

  async getById(spaceId: string, settingId: string): Promise<DailyReportSettingRow | null> {
    const read = await this.settingsStore.getById(
      DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION,
      settingId,
    );
    if (!read?.row) return null;
    const parsed = parseSpaceUserSettingsScopeId(read.row.scope_id);
    if (!parsed || parsed.spaceId !== spaceId) return null;
    return settingRowFromRead(
      parsed.spaceId,
      parsed.userId,
      read,
      await this.getSchedulerTask(parsed.spaceId, parsed.userId),
    );
  }

  async update(
    spaceId: string,
    userId: string,
    body: Record<string, unknown>,
  ): Promise<DailyReportSettingRow> {
    return withQueryableTransaction(this.db,tx=>new PgDailyReportSettingsRepository(tx).updateLocked(spaceId,userId,body));
  }

  // The caller must hold a transaction through admission and slot advance.
  async lockSchedule(spaceId: string, userId: string): Promise<void> {
    await this.db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`daily_capture_report_settings:${spaceId}:${userId}`]);
  }

  private async updateLocked(spaceId:string,userId:string,body:Record<string,unknown>):Promise<DailyReportSettingRow>{
    await this.lockSchedule(spaceId, userId);
    const row = await this.getOrCreate(spaceId, userId);
    const now = new Date().toISOString();
    const enabled =
      body.enabled !== undefined ? requiredBoolean(body.enabled, "enabled") : row.enabled;
    const localTime =
      body.local_time !== undefined ? requiredLocalTime(body.local_time) : row.local_time;
    // A time rule replaces the daily time; a daily time (or zone) given again replaces the rule.
    const asked = body.schedule !== undefined ? requiredReportRule(body.schedule)
      : body.local_time !== undefined || body.timezone !== undefined ? null : row.schedule;
    const plainZone = body.timezone !== undefined ? requiredTimezone(body.timezone) : row.timezone;
    // An elapsed interval given without a zone keeps the report's zone (its slots do not depend on one).
    const schedule = asked?.kind === "interval" && !asked.timezone ? { ...asked, timezone: plainZone || "UTC" } : asked;
    const timezone = schedule ? ruleZone(schedule) : plainZone;
    const includeSourceTypes =
      body.include_source_types !== undefined
        ? requiredSourceTypes(body.include_source_types)
        : sourceTypesFromSettingRow(row);
    const createExperienceProposals =
      body.create_experience_proposals !== undefined
        ? requiredBoolean(body.create_experience_proposals, "create_experience_proposals")
        : row.create_experience_proposals;
    const createMemoryProposals =
      body.create_memory_proposals !== undefined
        ? requiredBoolean(body.create_memory_proposals, "create_memory_proposals")
        : row.create_memory_proposals;
    const experienceConfidenceThreshold =
      body.experience_confidence_threshold !== undefined
        ? requiredThreshold(
            body.experience_confidence_threshold,
            "experience_confidence_threshold",
          )
        : row.experience_confidence_threshold;
    const memoryConfidenceThreshold =
      body.memory_confidence_threshold !== undefined
        ? requiredThreshold(body.memory_confidence_threshold, "memory_confidence_threshold")
        : row.memory_confidence_threshold;
    const maxExperienceProposalsPerDay =
      body.max_experience_proposals_per_day !== undefined
        ? requiredIntegerRange(
            body.max_experience_proposals_per_day,
            "max_experience_proposals_per_day",
            0,
            20,
          )
        : row.max_experience_proposals_per_day;
    const maxMemoryProposalsPerDay =
      body.max_memory_proposals_per_day !== undefined
        ? requiredIntegerRange(
            body.max_memory_proposals_per_day,
            "max_memory_proposals_per_day",
            0,
            10,
          )
        : row.max_memory_proposals_per_day;
    const scheduleChanged =
      body.enabled !== undefined || body.local_time !== undefined || body.timezone !== undefined || body.schedule !== undefined;
    if (scheduleChanged) {
      requiredLocalTime(localTime);
      requiredTimezone(timezone);
    }

    const nextValue: DailyReportSettingsValue = {
      enabled,
      local_time: localTime,
      timezone,
      schedule,
      include_source_types: includeSourceTypes,
      create_experience_proposals: createExperienceProposals,
      create_memory_proposals: createMemoryProposals,
      experience_confidence_threshold: experienceConfidenceThreshold,
      memory_confidence_threshold: memoryConfidenceThreshold,
      max_experience_proposals_per_day: maxExperienceProposalsPerDay,
      max_memory_proposals_per_day: maxMemoryProposalsPerDay,
    };
    const updated = await this.settingsStore.upsert(
      DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION,
      dailyReportSettingsScopeId(spaceId, userId),
      nextValue,
      { updatedByUserId: userId },
    );
    const state = scheduleChanged
      ? await this.setNextRunAt(
          spaceId,
          userId,
          computeInitialNextRunAt({ enabled, local_time: localTime, timezone, schedule }),
          now,
        )
      : await this.getSchedulerTask(spaceId, userId);
    return settingRowFromRead(spaceId, userId, updated, state);
  }

  async listDue(nowIso: string): Promise<DailyReportSettingRow[]> {
    const tasks = await this.schedulerTaskStore.listDue(DAILY_REPORT_SCHEDULER_TASK_TYPE, nowIso);
    const due: DailyReportSettingRow[] = [];
    for (const task of tasks) {
      const parsed = parseSpaceUserSettingsScopeId(task.scope_id);
      const spaceId = task.space_id ?? parsed?.spaceId;
      const userId = task.user_id ?? parsed?.userId;
      if (!spaceId || !userId) continue;
      const read = await this.settingsStore.get(
        DAILY_CAPTURE_REPORT_SETTINGS_DEFINITION,
        dailyReportSettingsScopeId(spaceId, userId),
      );
      if (!read.row) continue;
      const setting = settingRowFromRead(spaceId, userId, read, task);
      if (setting.enabled) due.push(setting);
    }
    return due;
  }

  async advanceNextRun(setting: DailyReportSettingRow, slotUtcIso: string, outcome?: {status:string;http_status?:number}): Promise<void> {
    await this.setNextRunAt(
      setting.space_id,
      setting.user_id,
      computeNextRunAfterSlot(setting, slotUtcIso),
    );
    if(outcome)await this.db.query(`UPDATE scheduler_tasks SET state_json=state_json||jsonb_build_object('last_slot',$3::text,'last_slot_outcome',$4::jsonb) WHERE task_type=$1 AND task_key=$2`,[DAILY_REPORT_SCHEDULER_TASK_TYPE,dailyReportSchedulerTaskKey(setting.space_id,setting.user_id),slotUtcIso,JSON.stringify(outcome)]);
  }

  /**
   * Records a finished report without touching the schedule cursor: only the
   * scheduler's slot advance and a settings change move `next_run_at`. A
   * report finishing after either must not write back the schedule it began
   * with (a manual run would disable a schedule enabled meanwhile, and a
   * catch-up run would skip the slots still owed).
   */
  async recordReportCompleted(
    spaceId: string,
    userId: string,
    localDate: string,
    completedAt: string = new Date().toISOString(),
  ): Promise<void> {
    const existing = await this.getSchedulerTask(spaceId, userId);
    await this.schedulerTaskStore.upsert({
      taskType: DAILY_REPORT_SCHEDULER_TASK_TYPE,
      taskKey: dailyReportSchedulerTaskKey(spaceId, userId),
      scopeType: "space_user",
      scopeId: dailyReportSettingsScopeId(spaceId, userId),
      spaceId,
      userId,
      keepNextRunAt: true,
      lastRunAt: completedAt,
      stateJson: {
        ...(existing?.state_json ?? {}),
        last_report_date: localDate,
      },
      updatedAt: completedAt,
    });
  }

  toOut(row: DailyReportSettingRow): Record<string, unknown> {
    return {
      id: row.id,
      space_id: row.space_id,
      user_id: row.user_id,
      enabled: row.enabled,
      local_time: row.local_time,
      timezone: row.timezone,
      schedule: row.schedule,
      include_source_types: row.include_source_types_json,
      create_experience_proposals: row.create_experience_proposals,
      create_memory_proposals: row.create_memory_proposals,
      experience_confidence_threshold: row.experience_confidence_threshold,
      memory_confidence_threshold: row.memory_confidence_threshold,
      max_experience_proposals_per_day: row.max_experience_proposals_per_day,
      max_memory_proposals_per_day: row.max_memory_proposals_per_day,
      last_report_date: row.last_report_date,
      next_run_at: row.next_run_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async getSchedulerTask(
    spaceId: string,
    userId: string,
  ): Promise<SchedulerTaskRow | null> {
    return this.schedulerTaskStore.get(
      DAILY_REPORT_SCHEDULER_TASK_TYPE,
      dailyReportSchedulerTaskKey(spaceId, userId),
    );
  }

  private async setNextRunAt(
    spaceId: string,
    userId: string,
    nextRunAt: string | null,
    updatedAt: string = new Date().toISOString(),
  ): Promise<SchedulerTaskRow> {
    const existing = await this.getSchedulerTask(spaceId, userId);
    return this.schedulerTaskStore.upsert({
      taskType: DAILY_REPORT_SCHEDULER_TASK_TYPE,
      taskKey: dailyReportSchedulerTaskKey(spaceId, userId),
      scopeType: "space_user",
      scopeId: dailyReportSettingsScopeId(spaceId, userId),
      spaceId,
      userId,
      nextRunAt,
      stateJson: existing?.state_json ?? {},
      updatedAt,
    });
  }
}

function dailyReportSettingsScopeId(spaceId: string, userId: string): string {
  return spaceUserSettingsScopeId(spaceId, userId);
}

function dailyReportSchedulerTaskKey(spaceId: string, userId: string): string {
  return dailyReportSettingsScopeId(spaceId, userId);
}

function settingRowFromRead(
  spaceId: string,
  userId: string,
  read: ScopedSettingsRead<DailyReportSettingsValue>,
  task: SchedulerTaskRow | null,
): DailyReportSettingRow {
  if (!read.row) {
    throw new Error("daily capture report settings row was not created");
  }
  const value = read.value;
  return {
    id: read.row.id,
    space_id: spaceId,
    user_id: userId,
    enabled: value.enabled,
    local_time: value.local_time,
    timezone: value.timezone,
    schedule: value.schedule,
    include_source_types_json: value.include_source_types,
    create_experience_proposals: value.create_experience_proposals,
    create_memory_proposals: value.create_memory_proposals,
    experience_confidence_threshold: value.experience_confidence_threshold,
    memory_confidence_threshold: value.memory_confidence_threshold,
    max_experience_proposals_per_day: value.max_experience_proposals_per_day,
    max_memory_proposals_per_day: value.max_memory_proposals_per_day,
    last_report_date: stringValue(task?.state_json.last_report_date),
    next_run_at: nullableTimestampString(task?.next_run_at),
    created_at: timestampString(read.row.created_at),
    updated_at: timestampString(read.row.updated_at),
  };
}

function parseDailyReportSettings(value: unknown): DailyReportSettingsValue {
  const record = settingsRecord(value);
  return {
    enabled: booleanValue(record.enabled, DEFAULT_DAILY_REPORT_SETTINGS.enabled),
    local_time:
      typeof record.local_time === "string" && record.local_time.trim()
        ? record.local_time
        : DEFAULT_DAILY_REPORT_SETTINGS.local_time,
    timezone:
      typeof record.timezone === "string" && record.timezone.trim()
        ? record.timezone
        : DEFAULT_DAILY_REPORT_SETTINGS.timezone,
    schedule: storedRule(record.schedule),
    include_source_types: sourceTypesFromStored(
      record.include_source_types ?? record.include_source_types_json,
    ),
    create_experience_proposals: booleanValue(
      record.create_experience_proposals,
      DEFAULT_DAILY_REPORT_SETTINGS.create_experience_proposals,
    ),
    create_memory_proposals: booleanValue(
      record.create_memory_proposals,
      DEFAULT_DAILY_REPORT_SETTINGS.create_memory_proposals,
    ),
    experience_confidence_threshold: numberInRange(
      record.experience_confidence_threshold,
      0,
      1,
      DEFAULT_DAILY_REPORT_SETTINGS.experience_confidence_threshold,
    ),
    memory_confidence_threshold: numberInRange(
      record.memory_confidence_threshold,
      0,
      1,
      DEFAULT_DAILY_REPORT_SETTINGS.memory_confidence_threshold,
    ),
    max_experience_proposals_per_day: integerInRange(
      record.max_experience_proposals_per_day,
      0,
      20,
      DEFAULT_DAILY_REPORT_SETTINGS.max_experience_proposals_per_day,
    ),
    max_memory_proposals_per_day: integerInRange(
      record.max_memory_proposals_per_day,
      0,
      10,
      DEFAULT_DAILY_REPORT_SETTINGS.max_memory_proposals_per_day,
    ),
  };
}

function dailyReportSettingsJson(value: DailyReportSettingsValue): Record<string, unknown> {
  return {
    enabled: value.enabled,
    local_time: value.local_time,
    timezone: value.timezone,
    ...(value.schedule ? { schedule: value.schedule } : {}),
    include_source_types: value.include_source_types,
    create_experience_proposals: value.create_experience_proposals,
    create_memory_proposals: value.create_memory_proposals,
    experience_confidence_threshold: value.experience_confidence_threshold,
    memory_confidence_threshold: value.memory_confidence_threshold,
    max_experience_proposals_per_day: value.max_experience_proposals_per_day,
    max_memory_proposals_per_day: value.max_memory_proposals_per_day,
  };
}

function sourceTypesFromSettingRow(row: DailyReportSettingRow): string[] {
  return sourceTypesFromStored(row.include_source_types_json);
}

function sourceTypesFromStored(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    return [...DEFAULT_DAILY_REPORT_SETTINGS.include_source_types];
  }
  const valid = value.filter((item) => VALID_SOURCE_TYPES.has(item));
  return valid.length > 0 || value.length === 0
    ? valid
    : [...DEFAULT_DAILY_REPORT_SETTINGS.include_source_types];
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function numberInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback;
}

function integerInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function timestampString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

function nullableTimestampString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return timestampString(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function storedRule(value: unknown): ScheduleSpec | null {
  if (value === undefined || value === null) return null;
  try { return parseScheduleSpec(value); } catch { return null; }
}

function ruleZone(spec: ScheduleSpec): string {
  return ("timezone" in spec && spec.timezone) || "UTC";
}

/**
 * A report trigger rule as stored, normalized (an interval anchored, a local time resolved), with a slot still ahead. Any
 * gap is accepted (every 17 minutes as well as monthly) and so is a single trigger at a later time: the data stays whole
 * local days, so a trigger that finds every complete day already reported requests nothing new (the day before it is
 * found completed), and one after the local midnight reports the day that just ended. `null` clears it (back to the
 * daily time).
 */
export function requiredReportRule(value: unknown): ScheduleSpec | null {
  if (value === null) return null;
  try { return normalizeScheduleSpec(value); } catch (error) {
    throw new HttpError(422, error instanceof InvalidScheduleError ? error.message : "schedule is invalid");
  }
}

function computeNextRunAfterSlot(setting: DailyReportSettingRow, slotUtcIso: string): string | null {
  if (!setting.enabled) return null;
  // A rule's next slot after this one, never one already past (missed slots are not replayed one by one: the next
  // trigger reports every complete day not yet reported).
  if (setting.schedule) {
    const after = new Date(Math.max(Date.parse(slotUtcIso), Date.now()));
    try { return nextScheduleSlot(setting.schedule, after)?.toISOString() ?? null; } catch { return null; }
  }
  const localTime = parseLocalTime(setting.local_time);
  if (!localTime) return null;
  try {
    const tz = setting.timezone || "UTC";
    const slotLocal = zonedParts(new Date(slotUtcIso), tz);
    const nextLocal = addLocalDays(
      {
        year: slotLocal.year,
        month: slotLocal.month,
        day: slotLocal.day,
        hour: localTime.hour,
        minute: localTime.minute,
      },
      1,
    );
    return zonedLocalToUtc(nextLocal, tz).toISOString();
  } catch {
    return null;
  }
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${field} must be a boolean`);
  }
  return value;
}

function requiredLocalTime(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(422, "local_time must be HH:MM (e.g. 08:30)");
  }
  const parsed = parseLocalTime(value);
  if (!parsed) {
    throw new HttpError(422, "local_time hour must be 00-23 and minute must be 00-59");
  }
  return value;
}

function requiredTimezone(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(422, "timezone must be a valid IANA timezone");
  }
  assertValidTimezone(value);
  return value;
}

function requiredSourceTypes(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    throw new HttpError(422, "include_source_types must be a list of strings");
  }
  const invalid = value.filter((item) => !VALID_SOURCE_TYPES.has(item));
  if (invalid.length > 0) {
    throw new HttpError(
      422,
      `include_source_types contains unsupported values: ${JSON.stringify(invalid)}`,
    );
  }
  return value;
}

function requiredThreshold(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new HttpError(422, `${field} must be between 0.0 and 1.0`);
  }
  return value;
}

function requiredIntegerRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${field} must be between ${min} and ${max}`);
  }
  return value;
}

export function assertValidTimezone(timezone: string): void {
  if (isValidTimezone(timezone)) return;
  throw new HttpError(422, `timezone ${JSON.stringify(timezone)} is not a valid IANA timezone`);
}

export function assertValidLocalDate(localDate: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    throw new HttpError(422, "local_date must be YYYY-MM-DD");
  }
}

function computeInitialNextRunAt(
  setting: Pick<DailyReportSettingRow, "enabled" | "local_time" | "timezone" | "schedule">,
  after: Date = new Date(),
): string | null {
  if (!setting.enabled) return null;
  if (setting.schedule) {
    try { return nextScheduleSlot(setting.schedule, after)?.toISOString() ?? null; } catch { return null; }
  }
  const localTime = parseLocalTime(setting.local_time);
  if (!localTime) return null;
  try {
    const tz = setting.timezone || "UTC";
    const afterLocal = zonedParts(after, tz);
    let candidateLocal = {
      year: afterLocal.year,
      month: afterLocal.month,
      day: afterLocal.day,
      hour: localTime.hour,
      minute: localTime.minute,
    };
    let candidate = zonedLocalToUtc(candidateLocal, tz);
    if (candidate.getTime() <= after.getTime()) {
      candidateLocal = addLocalDays(candidateLocal, 1);
      candidate = zonedLocalToUtc(candidateLocal, tz);
    }
    return candidate.toISOString();
  } catch {
    return null;
  }
}

function parseLocalTime(value: string): { hour: number; minute: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}
