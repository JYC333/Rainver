import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import {HttpError} from '../routeUtils/common.js';
import {requestDailyReport} from "./runOperation.js";
import {enforce} from "../policy/service.js";
import {loadActionRegistry} from "../policy/actionRegistry.js";
import { wakeJobWorkers } from "../jobs/wakeSignal.js";
import { addLocalDays, isValidTimezone, reportDateForSlot } from "../scheduler/localDay.js";
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { DAILY_REPORT_RULE_DAYS, PgDailyReportSettingsRepository, type DailyReportSettingRow } from "./repository.js";

export async function scanDailyReportsAndEnqueue(config: ServerConfig): Promise<number> {
  if (!config.databaseUrl) return 0;
  const db = getDbPool(config.databaseUrl);
  const repo = new PgDailyReportSettingsRepository(db);
  const nowIso = new Date().toISOString();
  const due = await repo.listDue(nowIso);
  let count = 0;
  for (const scanned of due) {
    const slotUtc = scanned.next_run_at;
    if (!slotUtc) continue;
    try {
      const queued=await withTransaction(db, async (tx) => {
        const lockedRepo = new PgDailyReportSettingsRepository(tx);
        await lockedRepo.lockSchedule(scanned.space_id, scanned.user_id);
        const setting = await lockedRepo.get(scanned.space_id, scanned.user_id);
        if (!setting?.enabled || setting.id !== scanned.id || setting.next_run_at !== slotUtc
          || setting.timezone !== scanned.timezone || setting.local_time !== scanned.local_time
          || canonical(setting.schedule) !== canonical(scanned.schedule)) return false;
        const payload = buildDailyReportJobPayload(setting, slotUtc);
        if (!payload) return false;
        // A rule's trigger after every complete local day is already reported (a frequent rule between midnights) has
        // nothing to report: the slot advances without requesting or recording a report admission.
        if (setting.schedule && setting.last_report_date && setting.last_report_date >= String(payload.local_date)) {
          await lockedRepo.advanceNextRun(setting, slotUtc, { status: 'skipped' });
          return false;
        }

        // Roll back only admission on a business refusal. Its safe outcome and
        // the slot advance must still commit; SQL/audit failures retry the slot.
        await tx.query('SAVEPOINT daily_schedule_admission');
        let outcome:{status:string;http_status?:number}={status:'admitted'};
        let queued=false;
        // Each day is admitted on its own (one report per local day; a day already reported is found completed): a
        // refused day leaves the others. Only when every day is refused is the slot's outcome a refusal.
        const days=reportDatesForTrigger(setting,String(payload.local_date));
        let refusedDays=0;
        for(const day of days){
          await tx.query('SAVEPOINT daily_schedule_day');
          try {
            const result=await requestDailyReport(tx,setting.space_id,setting.user_id,{local_date:day},'automation');
            queued=queued||result.status!=='completed';
          } catch(error) {
            if(!(error instanceof HttpError)||error.statusCode<400||error.statusCode>=500)throw error;
            await tx.query('ROLLBACK TO SAVEPOINT daily_schedule_day');
            refusedDays+=1;
            outcome={status:'refused',http_status:error.statusCode};
          }
          await tx.query('RELEASE SAVEPOINT daily_schedule_day');
        }
        if(refusedDays<days.length)outcome={status:'admitted'};
        const decision=await enforce({...config,auditTransaction:tx},await loadActionRegistry(config),{action:'daily_capture.run',force_record:true,actor_type:'user',actor_id:setting.user_id,space_id:setting.space_id,resource_space_id:setting.space_id,resource_type:'space',resource_id:setting.space_id});
        if(decision.status==='error'||!decision.policy_decision_record_id)throw new Error('Daily report schedule audit unavailable');
        if(decision.status!=='allow'){
          await tx.query('ROLLBACK TO SAVEPOINT daily_schedule_admission');
          // Re-record policy after rollback, before committing the refusal.
          const refused=await enforce({...config,auditTransaction:tx},await loadActionRegistry(config),{action:'daily_capture.run',force_record:true,actor_type:'user',actor_id:setting.user_id,space_id:setting.space_id,resource_space_id:setting.space_id,resource_type:'space',resource_id:setting.space_id});
          if(refused.status==='error'||!refused.policy_decision_record_id)throw new Error('Daily report refusal audit unavailable');
          outcome={status:'refused',http_status:403};queued=false;
        }
        await tx.query('RELEASE SAVEPOINT daily_schedule_admission');
        await lockedRepo.advanceNextRun(setting, slotUtc, outcome);
        // A slot every day of which was refused is a failure of the report (ADR 0040 run record and routing).
        if (outcome.status === 'refused') {
          const { workRunFinished } = await import('../access/workRuns.js');
          await workRunFinished(tx, { spaceId: setting.space_id, category: 'daily_capture_report', itemId: setting.id, trigger: 'scheduled',
            runKey: `daily_report_slot:${setting.id}:${slotUtc}`, outcome: 'failed', failureCode: 'daily_report_refused' });
        }
        return queued;
      });
      if(queued){wakeJobWorkers();count += 1;}
    } catch {
      // Infrastructure/audit failure rolled back everything; retry this slot.
    }
  }
  return count;
}

/**
 * The complete local days one trigger reports, oldest first: with a daily time, the day before its slot; with a time
 * rule, every day after the last reported one up to the day before the slot, at most `DAILY_REPORT_RULE_DAYS`, so a
 * weekly or weekday rule leaves no day unreported and a second trigger the same day adds nothing.
 */
export function reportDatesForTrigger(setting: Pick<DailyReportSettingRow, "schedule" | "last_report_date">, lastDay: string): string[] {
  if (!setting.schedule) return [lastDay];
  const parse = (day: string) => { const [year, month, date] = day.split("-").map(Number) as [number, number, number]; return { year, month, day: date, hour: 0, minute: 0 }; };
  const format = (p: { year: number; month: number; day: number }) => `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const days: string[] = [];
  for (let back = DAILY_REPORT_RULE_DAYS - 1; back >= 0; back -= 1) {
    const day = format(addLocalDays(parse(lastDay), -back));
    if (!setting.last_report_date || day > setting.last_report_date) days.push(day);
  }
  return days.length ? days : [lastDay];
}

export function buildDailyReportJobPayload(
  setting: DailyReportSettingRow,
  slotUtc: string,
): Record<string, unknown> | null {
  if (!isValidTimezone(setting.timezone || "UTC")) return null;
  return {
    space_id: setting.space_id,
    user_id: setting.user_id,
    setting_id: setting.id,
    // The slot reports on the day before its own: the last complete local
    // day. A slot that fires late still names the day it was scheduled for.
    local_date: reportDateForSlot(slotUtc, setting.timezone),
    timezone: setting.timezone,
    trigger_origin: "automation",
  };
}
