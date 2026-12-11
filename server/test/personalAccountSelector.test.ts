import { describe, expect, it } from "vitest";
import { NOTES_SEARCH_MAX_Q, PersonalAccountReadRequestSchema } from "@rainver/protocol";
import { displayAccountSelection, REDACTED_NOTES_SEARCH_MAX_Q, selectorRedacted, storedAccountSelection } from "../src/modules/agents/personalAccountSelector.js";
import { sanitizeEvidenceJson } from "../src/modules/runs/evidenceRedaction.js";

const MARKER = "[REDACTED_SECRET]";
/** A Notes search as a receipt stores it: through the evidence redaction (`sanitizeEvidenceJson`). */
const stored = (q: string) => (sanitizeEvidenceJson({ account_read: { kind: "notes_search", q, limit: 5 } }) as { account_read: { q: string } }).account_read;

describe("a stored Notes search selector shown on its card", () => {
  it("keeps a redacted query the redaction made longer than any accepted, for display alone, while the read's own check is unchanged", () => {
    // A valid 248-character query stored as 258 characters.
    const q = `${"v".repeat(240)} token=x`;
    expect(PersonalAccountReadRequestSchema.safeParse({ kind: "notes_search", q }).success).toBe(true);
    const kept = stored(q);
    expect(kept.q).toHaveLength(258);
    expect(storedAccountSelection(kept)).toBeNull();
    expect(displayAccountSelection(kept)).toEqual({ kind: "notes_search", q: `${"v".repeat(240)} ${MARKER}`, limit: 5 });
    expect(selectorRedacted(displayAccountSelection(kept))).toBe(true);
    // The model's call is still checked as before: the stored form is not a query any read accepts.
    expect(PersonalAccountReadRequestSchema.safeParse(kept).success).toBe(false);
    expect(PersonalAccountReadRequestSchema.safeParse({ kind: "notes_search", q: "v".repeat(NOTES_SEARCH_MAX_Q + 1) }).success).toBe(false);
  });

  it("covers the longest query a redaction can store, and no more", () => {
    // The densest accepted query: every few characters a match, each stored as a whole marker.
    const dense = `${"&key=a".repeat(Math.floor(NOTES_SEARCH_MAX_Q / 6))}Venu`;
    expect(dense).toHaveLength(NOTES_SEARCH_MAX_Q);
    expect(PersonalAccountReadRequestSchema.safeParse({ kind: "notes_search", q: dense }).success).toBe(true);
    const kept = stored(dense);
    expect(kept.q.length).toBeGreaterThan(2 * NOTES_SEARCH_MAX_Q);
    expect(displayAccountSelection(kept)).toMatchObject({ kind: "notes_search", q: kept.q });
    // The bound: an accepted query with every character a marker.
    const longest = MARKER.repeat(NOTES_SEARCH_MAX_Q);
    expect(longest).toHaveLength(REDACTED_NOTES_SEARCH_MAX_Q);
    expect(displayAccountSelection({ kind: "notes_search", q: longest })).toEqual({ kind: "notes_search", q: longest });
    expect(displayAccountSelection({ kind: "notes_search", q: `${longest}x` })).toBeNull();
  });

  it("widens nothing else: an unredacted over-long query, another kind, an unknown field or an invalid limit is not shown", () => {
    expect(displayAccountSelection({ kind: "notes_search", q: "v".repeat(NOTES_SEARCH_MAX_Q + 1) })).toBeNull();
    expect(displayAccountSelection({ kind: "tasks", query: `${"v".repeat(NOTES_SEARCH_MAX_Q)}${MARKER}` })).toBeNull();
    expect(displayAccountSelection({ kind: "notes_search", q: `${"v".repeat(NOTES_SEARCH_MAX_Q)}${MARKER}`, extra: 1 })).toBeNull();
    expect(displayAccountSelection({ kind: "notes_search", q: `${"v".repeat(NOTES_SEARCH_MAX_Q)}${MARKER}`, limit: 21 })).toBeNull();
    // A selector a read accepts is the same as stored.
    expect(displayAccountSelection({ kind: "notes_search", q: "Venue" })).toEqual({ kind: "notes_search", q: "Venue" });
  });
});
