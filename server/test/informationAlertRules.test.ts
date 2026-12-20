import { describe, expect, it } from "vitest";
import { InformationAlertRuleCreateSchema } from "@rainver/protocol";
import { assessUrgency, statedDates } from "../src/modules/informationCenter/alerts/urgency.js";
import { quietUntil } from "../src/modules/informationCenter/alerts/quiet.js";

// Proactive urgency and quiet hours are pure rules: no model, no clock but the one passed in.
const now = new Date("2026-12-20T09:30:00Z");
const base = { excerpt: null, selectionStatus: "unjudged", deliveryKind: "new_publication", agent: null, now };

describe("Information alert urgency", () => {
  it("reads stated dates in the common forms and refuses impossible ones", () => {
    expect(statedDates("Due 2026-12-24; 24 December 2026; December 24, 2026; 2026年12月24日; 2026-02-30").map(d => d.toISOString().slice(0, 10)))
      .toEqual(["2026-12-24", "2026-12-24", "2026-12-24", "2026-12-24"]);
  });

  it("is high for the Agent's urgency, a deadline within a week, or a change to an important result; otherwise normal", () => {
    expect(assessUrgency({ ...base, title: "Workshop", agent: { level: "high", reason: "Registration closes tomorrow" } })).toEqual({ priority: "high", reason: "agent_urgent" });
    expect(assessUrgency({ ...base, title: "Robotics workshop: submissions close 24 December 2026" })).toEqual({ priority: "high", reason: "deadline" });
    expect(assessUrgency({ ...base, title: "Call", excerpt: "报名截止 2026年12月21日" })).toEqual({ priority: "high", reason: "deadline" });
    expect(assessUrgency({ ...base, title: "Toolkit 2.0", selectionStatus: "important", deliveryKind: "evidenced_change" })).toEqual({ priority: "high", reason: "changed_important" });
    // A date without a deadline cue, a deadline beyond a week or already past, and an unimportant change stay normal.
    for (const title of ["Robotics meetup on 22 December 2026", "Deadline: 15 March 2027", "Deadline was 1 December 2026"]) {
      expect(assessUrgency({ ...base, title })).toEqual({ priority: "normal", reason: null });
    }
    expect(assessUrgency({ ...base, title: "Toolkit 2.0", deliveryKind: "evidenced_change" }).priority).toBe("normal");
    // A result the person or the Agent set aside is never urgent, whatever it says.
    expect(assessUrgency({ ...base, title: "Deadline 2026-12-21", selectionStatus: "not_selected", agent: { level: "high", reason: "x" } }).priority).toBe("normal");
  });
});

describe("Information alert quiet hours", () => {
  it("holds inside a window (also one wrapping midnight, in the person's zone) until its end", () => {
    expect(quietUntil({ enabled: true, start: "09:00", end: "10:00", time_zone: "UTC" }, now)?.toISOString()).toBe("2026-12-20T10:00:00.000Z");
    // 17:30 in Shanghai (UTC+8) is inside 17:00–08:00, which ends at 08:00 local = 00:00 UTC the next day.
    expect(quietUntil({ enabled: true, start: "17:00", end: "08:00", time_zone: "Asia/Shanghai" }, now)?.toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(quietUntil({ enabled: true, start: "22:00", end: "07:00", time_zone: "UTC" }, now)).toBeNull();
    expect(quietUntil({ enabled: false, start: "09:00", end: "10:00", time_zone: "UTC" }, now)).toBeNull();
  });

  it("accepts only complete rule targets", () => {
    const ok = (v: unknown) => InformationAlertRuleCreateSchema.safeParse(v).success;
    expect(ok({ kind: "topic", space_id: "s", goal_id: "g" })).toBe(true);
    expect(ok({ kind: "topic", goal_id: "g" })).toBe(false);
    expect(ok({ kind: "source", space_id: "s", source_connection_id: "c" })).toBe(true);
    expect(ok({ kind: "keyword", keyword: "grant" })).toBe(true);
    expect(ok({ kind: "keyword" })).toBe(false);
    expect(ok({ kind: "important_change" })).toBe(true);
    expect(ok({ kind: "important_change", keyword: "x" })).toBe(false);
  });
});
