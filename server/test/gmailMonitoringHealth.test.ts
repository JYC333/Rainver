import { describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config.js";
import { gmailMailboxStatus, sharedGmailMonitoring, type GmailMailboxHealthRow } from "../src/modules/sources/gmail/gmailMonitoringHealth.js";
import { explainGmailMailbox, explainSharedMonitoring } from "../src/modules/sources/gmail/gmailMonitoringStatusTool.js";

// The mailbox status is judged from one row when it is read: these cases pin how a mailbox whose only rules check daily
// (ADR 0034 §1a) is judged, apart from its day-long schedule.
const NOW = Date.parse("2026-12-14T08:00:00.000Z");
const MIN = 60_000, HOUR = 60 * MIN;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const withPush = { gmailPush: { audience: "x" } } as unknown as ServerConfig;
const withoutPush = { gmailPush: null } as unknown as ServerConfig;

/** A daily-only mailbox, pushes proven, last checked 20 hours ago, its next scheduled check 4 hours away. */
function row(over: Partial<GmailMailboxHealthRow> = {}): GmailMailboxHealthRow {
  return {
    gmail_connection_id: "c1", space_id: "s", owner_user_id: "u", mailbox_email: "a@example.com", connection_status: "active",
    state: "ok", recovery_partial: false, record_history_id: null, lease_until: null, sync_requested_at: null,
    next_poll_at: at(4 * HOUR), retry_not_before: null, quota_hold: null, last_attempt_at: at(-20 * HOUR), last_success_at: at(-20 * HOUR),
    failure_count: 0, last_error_code: null, monitoring_since: at(-48 * HOUR), created_at: at(-48 * HOUR),
    wanted: true, poll_wanted: false, peers: 0, active_monitors: 0, paused_monitors: 0, active_application_updates: 1, reauth_ended: 0,
    watch_expires_at: at(5 * 24 * HOUR), watch_checked_at: at(-20 * HOUR), watch_error_code: null, push_unconfirmed_since: null, last_push_at: at(-2 * HOUR),
    now: at(0), ...over,
  };
}

describe("a daily-only mailbox's health", () => {
  it("is real time with nothing owed, also long after its last check", () => {
    expect(gmailMailboxStatus(withPush, row())).toMatchObject({ mode: "realtime", daily_only: true, check_interval_seconds: null, quota_paced: false, cooling_down: false });
  });

  it("forgets a short hold once its time passed and nothing is owed: never late from the leftover record", () => {
    for (const hold of ["day", "cooldown"] as const) {
      // The hold ended 40 minutes ago and the next check is the day-long schedule: nothing waits on it.
      const over = gmailMailboxStatus(withPush, row({ quota_hold: hold, retry_not_before: at(-40 * MIN), last_attempt_at: at(-60 * MIN), last_success_at: at(-60 * MIN) }));
      expect(over, hold).toMatchObject({ mode: "realtime", quota_paced: false, cooling_down: false });
      // While it holds, it is said; it is not late for that alone.
      const holding = gmailMailboxStatus(withPush, row({ quota_hold: hold, retry_not_before: at(10 * MIN) }));
      expect(holding, hold).toMatchObject({ mode: "scheduled", quota_paced: hold === "day", cooling_down: hold === "cooldown", check_interval_seconds: null });
    }
  });

  it("is late when a wait holds work it owes past the longest interval, and when what it owes is overdue", () => {
    // A push asked for a check 36 minutes ago and Google's wait still holds it.
    expect(gmailMailboxStatus(withPush, row({ quota_hold: "cooldown", retry_not_before: at(HOUR), sync_requested_at: at(-36 * MIN) })).mode).toBe("delayed");
    expect(gmailMailboxStatus(withPush, row({ quota_hold: "cooldown", retry_not_before: at(HOUR), sync_requested_at: at(-20 * MIN) })).mode).toBe("scheduled");
    // A hold that ended with a request still waiting: owed, then late five minutes after.
    expect(gmailMailboxStatus(withPush, row({ quota_hold: "day", retry_not_before: at(-MIN), sync_requested_at: at(-MIN) })).mode).toBe("scheduled");
    expect(gmailMailboxStatus(withPush, row({ quota_hold: "day", retry_not_before: at(-6 * MIN), sync_requested_at: at(-6 * MIN) })).mode).toBe("delayed");
  });

  it("judges failures by how long they lasted, never against the day-long schedule", () => {
    // One failure a minute ago: retried by itself, not late yet.
    expect(gmailMailboxStatus(withPush, row({ failure_count: 1, last_attempt_at: at(-MIN), retry_not_before: at(MIN), last_error_code: "gmail_upstream_error" })).mode).toBe("scheduled");
    // One failure not retried for ten minutes, or a run of failures that has lasted that long (1+2+4 min of backoff since the first).
    expect(gmailMailboxStatus(withPush, row({ failure_count: 1, last_attempt_at: at(-10 * MIN), last_error_code: "gmail_upstream_error" })).mode).toBe("delayed");
    expect(gmailMailboxStatus(withPush, row({ failure_count: 4, last_attempt_at: at(-3 * MIN), last_error_code: "gmail_upstream_error" })).mode).toBe("delayed");
    expect(gmailMailboxStatus(withPush, row({ failure_count: 2, last_attempt_at: at(-MIN), last_error_code: "gmail_upstream_error" })).mode).toBe("scheduled");
  });

  it("a frequently checked mailbox keeps its own interval rules", () => {
    const frequent = { poll_wanted: true, peers: 1, next_poll_at: at(3 * MIN), last_attempt_at: at(-2 * MIN), last_success_at: at(-2 * MIN) };
    expect(gmailMailboxStatus(withPush, row(frequent))).toMatchObject({ mode: "realtime", check_interval_seconds: 300 });
    // Failing: late only once no check succeeded for the interval plus ten minutes.
    expect(gmailMailboxStatus(withPush, row({ ...frequent, failure_count: 3, last_attempt_at: at(-MIN), last_success_at: at(-10 * MIN) })).mode).toBe("scheduled");
    expect(gmailMailboxStatus(withPush, row({ ...frequent, failure_count: 3, last_attempt_at: at(-MIN), last_success_at: at(-16 * MIN) })).mode).toBe("delayed");
  });
});

describe("what is said about a daily-only mailbox", () => {
  it("promises an hourly retry only while push is set up but not answering", () => {
    const failing = explainGmailMailbox(gmailMailboxStatus(withPush, row({ watch_error_code: "gmail_watch_failed" })));
    expect(failing).toContain("asked for again about every hour");
    const none = explainGmailMailbox(gmailMailboxStatus(withoutPush, row()));
    expect(none).toContain("Push is not set up on this instance, so it is not retried");
    expect(none).not.toMatch(/every hour/);
    // Push works and a hold is over: no push fault is named.
    const owed = explainGmailMailbox(gmailMailboxStatus(withPush, row({ quota_hold: "cooldown", retry_not_before: at(-MIN), sync_requested_at: at(-MIN) })));
    expect(owed).toContain("a check it owes is due");
    expect(owed).not.toMatch(/push|every hour/i);
  });

  it("names no cause where others read: another rule's limited checks look the same as a push fault", () => {
    const rule = { status: "active", last_error_code: null, local_time: "21:30", time_zone: "Asia/Shanghai" };
    // Another rule checks the mailbox frequently, and those checks are limited now: no interval, push fine.
    const limited = gmailMailboxStatus(withPush, row({ poll_wanted: true, peers: 1, quota_hold: "cooldown", retry_not_before: at(10 * MIN), next_poll_at: at(10 * MIN), last_attempt_at: at(-2 * MIN), last_success_at: at(-2 * MIN) }));
    const shared = sharedGmailMonitoring(limited, rule);
    expect(shared).toMatchObject({ mode: "scheduled", check_interval_seconds: null, daily_check: { local_time: "21:30" } });
    const text = explainSharedMonitoring(shared, rule);
    expect(text).toContain("no interval can be promised");
    expect(text).not.toMatch(/push|every hour/i);
  });
});
