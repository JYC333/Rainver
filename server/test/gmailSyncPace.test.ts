import { describe, expect, it } from "vitest";
import { gmailCheckIntervalMs, gmailMessageAllowance, gmailNextCheck, gmailPushState, gmailSyncDeferral, gmailWatchDue, type GmailSyncAllowance } from "../src/modules/sources/gmail/gmailSyncPace.js";

const NOW = Date.parse("2026-12-14T08:00:00.000Z");
const MIN = 60_000, HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW - ms);
const row = { watch_expires_at: ago(-6 * 24 * HOUR), watch_checked_at: ago(HOUR), watch_error_code: null, push_unconfirmed_since: null, last_push_at: ago(HOUR), watch_retry_at: null };
const allowance: GmailSyncAllowance = { minuteLeft: 50, minuteResetMs: NOW + 30_000, dayLeft: 1500, dayLimit: 1500, dayResetMs: NOW + 12 * HOUR, cooldownUntilMs: null };

describe("Gmail push evidence", () => {
  it("is confirmed only by a push that arrived, never by a live watch alone", () => {
    expect(gmailPushState(false, row, NOW)).toBe("not_configured");
    expect(gmailPushState(true, row, NOW)).toBe("confirmed");
    expect(gmailPushState(true, { ...row, last_push_at: null }, NOW)).toBe("starting");
    // A watch asks for a push at once: for ten minutes the earlier proof stands, then it no longer does.
    expect(gmailPushState(true, { ...row, push_unconfirmed_since: ago(9 * MIN) }, NOW)).toBe("confirmed");
    expect(gmailPushState(true, { ...row, push_unconfirmed_since: ago(10 * MIN) }, NOW)).toBe("unconfirmed");
    expect(gmailPushState(true, { ...row, watch_error_code: "gmail_watch_failed" }, NOW)).toBe("renewal_failed");
    expect(gmailPushState(true, { ...row, watch_expires_at: ago(1) }, NOW)).toBe("expired");
  });

  it("renews daily, near expiry and after a failure, and asks again hourly while unanswered", () => {
    expect(gmailWatchDue(false, row, NOW)).toBe(false);
    expect(gmailWatchDue(true, row, NOW)).toBe(false);
    expect(gmailWatchDue(true, { ...row, watch_checked_at: ago(24 * HOUR) }, NOW)).toBe(true);
    expect(gmailWatchDue(true, { ...row, watch_expires_at: ago(-23 * HOUR) }, NOW)).toBe(true);
    expect(gmailWatchDue(true, { ...row, watch_error_code: "gmail_watch_failed" }, NOW)).toBe(true);
    expect(gmailWatchDue(true, { ...row, watch_error_code: "gmail_watch_failed", watch_retry_at: ago(-MIN) }, NOW)).toBe(false);
    const silent = { ...row, push_unconfirmed_since: ago(2 * HOUR) };
    expect(gmailWatchDue(true, { ...silent, watch_checked_at: ago(59 * MIN) }, NOW)).toBe(false);
    expect(gmailWatchDue(true, { ...silent, watch_checked_at: ago(HOUR) }, NOW)).toBe(true);
  });
});

describe("Gmail check pace", () => {
  it("checks within minutes, shared between the connections of one Google account", () => {
    expect(gmailCheckIntervalMs(false, 1)).toBe(3 * MIN);
    expect(gmailCheckIntervalMs(true, 1)).toBe(5 * MIN);
    expect(gmailCheckIntervalMs(true, 0)).toBe(5 * MIN);
    expect(gmailCheckIntervalMs(false, 3)).toBe(9 * MIN);
    expect(gmailCheckIntervalMs(true, 50)).toBe(30 * MIN);
  });

  const check = (over: Partial<GmailSyncAllowance>, more = false, peers = 1, intervalMs = 3 * MIN) =>
    gmailNextCheck({ intervalMs, peers, allowance: { ...allowance, ...over }, more, nowMs: NOW });

  it("never spends a day's quota on checks: from two thirds used, they spread over the rest of the day", () => {
    expect(check({}, true)).toEqual({ nextPollMs: NOW + 3 * MIN, floorMs: null, hold: null });
    expect(check({ dayLeft: 501 }).floorMs).toBeNull();
    // 12 hours for 250 of the 500 sends left is a check every 2.88 min: the normal interval is already slower.
    expect(check({ dayLeft: 500 })).toEqual({ nextPollMs: NOW + 3 * MIN, floorMs: NOW + 3 * MIN, hold: "day" });
    expect(check({ dayLeft: 100 }, true)).toEqual({ nextPollMs: NOW + 12 * HOUR / 50, floorMs: NOW + 12 * HOUR / 50, hold: "day" });
    expect(check({ dayLeft: 0 }, true).nextPollMs).toBe(NOW + 30 * MIN);
    // Two mailboxes of one account spend the same rest, so each is checked half as often.
    expect(check({ dayLeft: 200 }, true, 2, 6 * MIN).nextPollMs).toBe(NOW + 2 * (12 * HOUR / 100));
    // A new quota day ends the spacing.
    expect(check({ dayLeft: 0, dayResetMs: NOW + MIN }, true).nextPollMs).toBe(NOW + MIN);
  });

  it("keeps an idle mailbox's long wait a schedule, never a floor past the quota's pace or reset", () => {
    const DAY = 24 * HOUR;
    // Daily-only rules: the next scheduled check stays a day (or an hour) away, but pushes and follow-ups are held only for
    // the day's spacing, capped by the longest interval and by the quota's reset.
    expect(check({ dayLeft: 100 }, true, 1, DAY)).toEqual({ nextPollMs: NOW + DAY, floorMs: NOW + 12 * HOUR / 50, hold: "day" });
    expect(check({ dayLeft: 0 }, false, 1, HOUR)).toEqual({ nextPollMs: NOW + HOUR, floorMs: NOW + 30 * MIN, hold: "day" });
    expect(check({ dayLeft: 0, dayResetMs: NOW + MIN }, false, 1, DAY)).toEqual({ nextPollMs: NOW + DAY, floorMs: NOW + MIN, hold: "day" });
    // Enough quota: no floor at all, only the schedule.
    expect(check({}, true, 1, DAY)).toEqual({ nextPollMs: NOW + DAY, floorMs: null, hold: null });
    // A wait Google asked for is still kept whole, also when it is longer than the pace.
    expect(check({ dayLeft: 100, cooldownUntilMs: NOW + 2 * HOUR }, false, 1, DAY)).toEqual({ nextPollMs: NOW + DAY, floorMs: NOW + 2 * HOUR, hold: "cooldown" });
  });

  it("holds a follow-up for the next minute, and everything for a wait Google asked for", () => {
    expect(check({ minuteLeft: 9 }, true)).toEqual({ nextPollMs: NOW + 3 * MIN, floorMs: NOW + 30_000, hold: null });
    expect(check({ minuteLeft: 9 }).floorMs).toBeNull();
    expect(check({ cooldownUntilMs: NOW + HOUR })).toEqual({ nextPollMs: NOW + HOUR, floorMs: NOW + HOUR, hold: "cooldown" });
    // A short wait moves no scheduled check, and the day's longer spacing stands over it.
    expect(check({ cooldownUntilMs: NOW + MIN }, true)).toEqual({ nextPollMs: NOW + 3 * MIN, floorMs: NOW + MIN, hold: "cooldown" });
    expect(check({ dayLeft: 100, cooldownUntilMs: NOW + MIN }).hold).toBe("day");
  });

  it("puts a sync off that could make no progress, and otherwise bounds its message reads to what is left", () => {
    expect(gmailSyncDeferral(allowance, 3)).toBeNull();
    expect(gmailSyncDeferral({ ...allowance, minuteLeft: 3 }, 3)).toBeNull();
    expect(gmailSyncDeferral({ ...allowance, minuteLeft: 2 }, 3)).toEqual({ untilMs: NOW + 30_000, hold: null });
    expect(gmailSyncDeferral({ ...allowance, minuteLeft: 0, dayLeft: 0 }, 2)).toEqual({ untilMs: NOW + 12 * HOUR, hold: "day" });
    expect(gmailSyncDeferral({ ...allowance, cooldownUntilMs: NOW + HOUR }, 2)).toEqual({ untilMs: NOW + HOUR, hold: "cooldown" });
    expect(gmailMessageAllowance(allowance, 6)).toBe(40);
    expect(gmailMessageAllowance({ ...allowance, minuteLeft: 20 }, 3)).toBe(17);
    expect(gmailMessageAllowance({ ...allowance, dayLeft: 5 }, 3)).toBe(2);
    expect(gmailMessageAllowance({ ...allowance, minuteLeft: 1 }, 0)).toBe(1);
  });
});
