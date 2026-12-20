/**
 * Proactive urgency of one newly delivered result, judged without a model call. Explicit rules never go through here:
 * they alert whatever this says. Without a matching rule only `high` alerts; `normal` stays in Recommended.
 *
 * In order: the collecting Agent's own urgency signal (same Run and budget as its topic judgment); a cited release or
 * update of a result judged important (`changed_important`); a deadline cue ("deadline", "due", "closes", "截止"…)
 * together with a stated date from today to seven days ahead (`deadline`). Anything else is normal.
 */
export type UrgencyInput = {
  title: string;
  excerpt: string | null;
  selectionStatus: string;
  deliveryKind: string;
  agent: { level: "high" | "normal"; reason: string } | null | undefined;
  now?: Date;
};
export type Urgency = { priority: "high" | "normal"; reason: "agent_urgent" | "deadline" | "changed_important" | null };

const DEADLINE_DAYS = 7;
const CUE = /\b(deadline|due|closes?|closing|apply by|submissions? (?:close|due)|last day|expires?|registration ends)\b|截止|截至|报名|到期|最后一天/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Calendar dates stated in the text (ISO, "3 April 2027", "April 3, 2027", "2027年4月3日"), as UTC midnights. */
export function statedDates(text: string): Date[] {
  const out: Date[] = [];
  const push = (y: number, m: number, d: number) => {
    const date = new Date(Date.UTC(y, m - 1, d));
    if (y >= 1970 && y <= 9999 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d) out.push(date);
  };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) push(Number(m[1]), Number(m[2]), Number(m[3]));
  for (const m of text.matchAll(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) push(Number(m[1]), Number(m[2]), Number(m[3]));
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  for (const m of text.matchAll(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/g)) if (month(m[2]!) > 0) push(Number(m[3]), month(m[2]!), Number(m[1]));
  for (const m of text.matchAll(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/g)) if (month(m[1]!) > 0) push(Number(m[3]), month(m[1]!), Number(m[2]));
  return out;
}

export function assessUrgency(input: UrgencyInput): Urgency {
  if (input.selectionStatus === "not_selected") return { priority: "normal", reason: null };
  if (input.agent?.level === "high") return { priority: "high", reason: "agent_urgent" };
  if (input.deliveryKind === "evidenced_change" && input.selectionStatus === "important") return { priority: "high", reason: "changed_important" };
  const text = `${input.title}\n${input.excerpt ?? ""}`;
  if (CUE.test(text)) {
    const now = input.now ?? new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (statedDates(text).some(d => d.getTime() >= today && d.getTime() <= today + DEADLINE_DAYS * 86_400_000)) return { priority: "high", reason: "deadline" };
  }
  return { priority: "normal", reason: null };
}
