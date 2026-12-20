/** Quiet hours in the person's own time zone. A window may wrap midnight ("22:00"–"07:00"). */
export type QuietHours = { enabled: boolean; start: string; end: string; time_zone: string };

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Whether a time zone name is one this runtime knows (an unknown one is refused when saved). */
export function validTimeZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

function localMinutes(at: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find(p => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/**
 * When quiet hours end, if `at` falls inside them; otherwise null. Computed by minutes to the window's end in the
 * zone's current local time (a DST change inside the window may shift the end by its offset, never past a day).
 */
export function quietUntil(quiet: QuietHours, at: Date = new Date()): Date | null {
  if (!quiet.enabled || quiet.start === quiet.end) return null;
  const zone = validTimeZone(quiet.time_zone) ? quiet.time_zone : "UTC";
  const now = localMinutes(at, zone), start = minutesOf(quiet.start), end = minutesOf(quiet.end);
  const inside = start < end ? now >= start && now < end : now >= start || now < end;
  if (!inside) return null;
  const wait = (end - now + 1440) % 1440;
  const until = new Date(at.getTime() + wait * 60_000);
  until.setUTCSeconds(0, 0);
  return until;
}
