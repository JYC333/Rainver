import { describe, expect, it } from "vitest";
import { gmailDigestRetryDelayMs, retryFloorAfterOwnerTiming } from "../src/modules/sources/gmail/gmailDigestSchedule.js";

const now = new Date("2026-12-17T12:00:00Z");
const MIN = 60_000;
const after = (failedMinutesAgo: number, failures: number) =>
  new Date(now.getTime() - failedMinutesAgo * MIN + gmailDigestRetryDelayMs(failures)).toISOString();

describe("a summary's retry floor after its owner's new time or request now", () => {
  it("keeps only the hard cooldown of an earlier failure's backoff", () => {
    // Third failure 20 minutes ago: a 60-minute backoff, of which only the first 15 minutes hold, already over.
    expect(retryFloorAfterOwnerTiming({ retry_not_before: after(20, 3), failure_count: 3, last_error_code: "gmail_digest_run_failed" }, now)).toBeNull();
    // Third failure 5 minutes ago: it waits 10 more minutes, not 55.
    expect(retryFloorAfterOwnerTiming({ retry_not_before: after(5, 3), failure_count: 3, last_error_code: "gmail_digest_run_failed" }, now))
      .toBe(new Date(now.getTime() + 10 * MIN).toISOString());
    // A first failure's backoff is the hard cooldown itself.
    expect(retryFloorAfterOwnerTiming({ retry_not_before: after(5, 1), failure_count: 1, last_error_code: "gmail_digest_run_failed" }, now))
      .toBe(new Date(now.getTime() + 10 * MIN).toISOString());
  });

  it("keeps a wait that is no failure, and forgets one already over", () => {
    const busy = new Date(now.getTime() + 4 * MIN).toISOString();
    expect(retryFloorAfterOwnerTiming({ retry_not_before: busy, failure_count: 0, last_error_code: null }, now)).toBe(busy);
    expect(retryFloorAfterOwnerTiming({ retry_not_before: busy, failure_count: 0, last_error_code: "gmail_application_mailbox_conflict" }, now)).toBe(busy);
    expect(retryFloorAfterOwnerTiming({ retry_not_before: new Date(now.getTime() - MIN), failure_count: 2, last_error_code: "x" }, now)).toBeNull();
    expect(retryFloorAfterOwnerTiming({ retry_not_before: null, failure_count: 2, last_error_code: "x" }, now)).toBeNull();
  });
});
