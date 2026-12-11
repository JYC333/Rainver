import { describe, expect, it } from "vitest";
import { notesSearchDelivery } from "../src/modules/agents/personalNotesSearch.js";
import type { Delivery, SourceGate } from "../src/modules/agents/personalAccountDelivery.js";

type Search = Parameters<typeof notesSearchDelivery>[0];
type Entry = Parameters<Parameters<typeof notesSearchDelivery>[2]>[0];

const search = (ids: string[], limit = 20): Search => ({
  kind: "notes_search", q: "Venue", limit,
  spaces: ids.map(id => ({ space_id: id, space_name: id, kind: "team" as const, result: null })),
});
const open: SourceGate = async ids => new Map(ids.map(id => [id, null]));
/** Each Space's batch as its own read would give it: `rows` Notes of `width` characters, or a withholding. */
const deliver = (batches: Record<string, { rows: number; width: number } | "unverifiable">) => async (entry: Entry): Promise<Delivery> => {
  const batch = batches[entry.space_id!]!;
  if (batch === "unverifiable") return { delivered: false, reason: "unverifiable_source" };
  const items = Array.from({ length: batch.rows }, (_, index) => ({ id: `${entry.space_id}-${index}`, title: "w".repeat(batch.width) }));
  return { delivered: true, result: { ...entry, result: { items } }, count: items.length, withheld: 0, sources: new Map(), consulted: [entry.space_id!] };
};
const size = (value: unknown) => JSON.stringify(value).length;

describe("Notes search size (whole batch)", () => {
  it("offers the largest limit at which every given Space's batch fits together, even when one Space alone does not fit", async () => {
    // One Space's 20 Notes alone are over the model's bound; the other's fit alone. The limit offered is judged on both.
    const batches = { a: { rows: 20, width: 1_400 }, b: { rows: 20, width: 600 } };
    const withheld = await notesSearchDelivery(search(["a", "b"]), open, deliver(batches));
    expect(withheld).toMatchObject({ delivered: false, reason: "too_large", retryLimit: expect.any(Number), notesSearch: { searched: ["a", "b"], notSearched: 0 } });
    const limit = (withheld as { retryLimit: number }).retryLimit;
    const cut = (rows: number) => ({ a: { ...batches.a, rows }, b: { ...batches.b, rows } });
    const fits = await notesSearchDelivery(search(["a", "b"], limit), open, deliver(cut(limit)));
    expect(fits.delivered).toBe(true);
    expect(size((fits as { result: unknown }).result)).toBeLessThanOrEqual(24_000);
    expect(await notesSearchDelivery(search(["a", "b"], limit + 1), open, deliver(cut(limit + 1)))).toMatchObject({ delivered: false, reason: "too_large" });
  });

  it("offers no limit when a searched Space was withheld, so a smaller batch could not be shown to fit", async () => {
    const withheld = await notesSearchDelivery(search(["a", "b", "c"]), open, deliver({ a: { rows: 20, width: 1_400 }, b: { rows: 20, width: 600 }, c: "unverifiable" }));
    // Whether a limit is offered depends on the withheld Space too: it is a dependency, with no Source dependency to state.
    expect(withheld).toEqual({ delivered: false, reason: "too_large", notesSearch: { searched: ["a", "b", "c"], notSearched: 0 },
      dependsOn: new Map([["a", []], ["b", []], ["c", null]]) });
  });

  it("names as the withholding's dependencies the Spaces it was measured on, each given one with its measured Notes, and never a refused one", async () => {
    const pointers = (space: string, rows: number) => Array.from({ length: rows }, (_, index) => ({ resource_type: "space_object", id: `${space}-${index}` }));
    const measured = (batches: Record<string, { rows: number; width: number } | "refused">) => async (entry: Entry): Promise<Delivery> => {
      const batch = batches[entry.space_id!]!;
      if (batch === "refused") return { delivered: true, result: { ...entry, error: { status: 404, detail: "gone" } }, count: 0, withheld: 0, sources: new Map(), refused: true, consulted: [entry.space_id!] };
      const delivery = await deliver({ [entry.space_id!]: batch })(entry) as Extract<Delivery, { delivered: true }>;
      return { ...delivery, sources: new Map(batch.rows ? [[entry.space_id!, pointers(entry.space_id!, batch.rows)]] : []) };
    };
    // Only the Team's batch is large; the Personal Space gave none; a refused Space adds nothing to the result.
    const withheld = await notesSearchDelivery(search(["home", "team", "gone"]), open, measured({ home: { rows: 0, width: 0 }, team: { rows: 20, width: 1_400 }, gone: "refused" }));
    expect(withheld).toMatchObject({ delivered: false, reason: "too_large", retryLimit: expect.any(Number) });
    expect((withheld as { dependsOn: Map<string, unknown> }).dependsOn).toEqual(new Map([["home", []], ["team", pointers("team", 20)]]));
    // Given whole, a search has no such dependencies: what it gives is its release.
    expect(await notesSearchDelivery(search(["home", "team"], 2), open, measured({ home: { rows: 0, width: 0 }, team: { rows: 2, width: 10 } })))
      .not.toHaveProperty("dependsOn");
  });

  it("gives the model the same result for the same open Spaces whatever closed ones were candidates, and tells it nothing of those past the bound", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `s${String(index).padStart(2, "0")}`);
    const batches = Object.fromEntries(ids.map(id => [id, { rows: 1, width: 10 }]));
    const gate = (closed: string[]): SourceGate => async spaces => new Map(spaces.map(id => [id, closed.includes(id) ? "model_egress_disabled" as const : null]));
    const judged: string[][] = [];
    const recording = (closed: string[]): SourceGate => async spaces => { judged.push([...spaces]); return gate(closed)(spaces); };
    const fenced = await notesSearchDelivery(search(["x1", ...ids.slice(0, 10), "x2"]), recording(["x1", "x2"]), deliver(batches));
    const plain = await notesSearchDelivery(search(ids.slice(0, 10)), open, deliver(batches));
    const crowded = await notesSearchDelivery(search(["x1", ...ids]), gate(["x1"]), deliver(batches));
    for (const delivery of [fenced, plain, crowded]) expect((delivery as { result: unknown }).result).toEqual((plain as { result: unknown }).result);
    expect((plain as { result: { spaces: unknown[] } }).result.spaces).toHaveLength(10);
    expect((crowded as { result: object }).result).not.toHaveProperty("not_searched");
    expect(crowded).toMatchObject({ notesSearch: { searched: ids.slice(0, 10), notSearched: 2 } });
    // Every candidate's gate is judged in one call before any Space takes a place.
    expect(judged[0]).toEqual(["x1", ...ids.slice(0, 10), "x2"]);
  });
});
