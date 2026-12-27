import { describe, expect, it } from "vitest";
import { noteAnchorId, noteAnchors, withLegacyNoteItemIds } from "@rainver/reader-document";
import { blockIds, withBlockIds } from "../src/modules/knowledge/noteBlockIds.js";
import { referencedBlock } from "../src/modules/knowledge/noteBlockReferences.js";
import { initialState, mergeBody, validateBody } from "../src/modules/knowledge/offlineBody.js";

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
type Block = { type: string; attrs?: Record<string, unknown>; content?: Block[]; text?: string };
const source = (): { type: string; content: Block[] } => ({
  type: "doc",
  content: [
    { type: "bulletList", attrs: { blockId: "list" }, content: [
      { type: "listItem", content: [paragraph("First")] },
      { type: "listItem", content: [paragraph("Second")] },
    ] },
    { ...paragraph("Third"), attrs: { blockId: "third" } },
  ],
});
const base = { version: 1, stateHash: "", metadata: "", generation: "" };

describe("Note list item addresses", () => {
  it("stamps nested references while preserving the existing top-level sequence", () => {
    const original = source();
    const doc = withBlockIds(original);
    const [list, first, second, third] = [...noteAnchors(doc)].map(noteAnchorId);
    expect(blockIds(doc)).toEqual(["list", "third"]);
    expect([list, third]).toEqual(["list", "third"]);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[a-f0-9-]{36}$/);
    expect(first).not.toBe([...noteAnchors(withLegacyNoteItemIds(original))].map(noteAnchorId)[1]);
    expect(noteAnchorId([...noteAnchors(withBlockIds(source()))][1]!)).not.toBe(first);
    expect(referencedBlock(doc, first!)).toMatchObject({ type: "bulletList", content: [
      { type: "listItem", attrs: { blockId: first }, content: [paragraph("First")] },
    ] });
    expect(referencedBlock(doc, "list")).toMatchObject({ type: "bulletList", content: [{}, {}] });
    expect(noteAnchorId(original.content[0]!.content![0]!)).toBeNull();
  });

  it("merges independent legacy-ID backfills and edits inside the same existing list", () => {
    const legacy = source();
    const prepared = withLegacyNoteItemIds(legacy);
    const first = structuredClone(prepared.content[0]!);
    const second = structuredClone(prepared.content[0]!);
    first.content![0]!.content = [paragraph("Updated first")];
    second.content![1]!.content = [paragraph("Updated second")];
    const state = initialState(legacy);
    const edit = (block: typeof first) => ({ kind: "edit" as const, schemaVersion: 2 as const, base, length: 2, slots: { "0": block } });
    const remote = mergeBody(state, state, edit(first), false)!;
    const merged = mergeBody(state, remote.state, edit(second), true)!;
    expect(merged.body.content).toEqual([{ ...first, content: [first.content![0], second.content![1]] }, prepared.content[1]]);
  });

  it("sends concurrent text edits and formatting changes in the same paragraph to review", () => {
    const body = withLegacyNoteItemIds(source());
    const state = initialState(body);
    const local = structuredClone(body.content[0]!);
    const remote = structuredClone(local);
    local.content![0]!.content = [paragraph("New words")];
    remote.content![0]!.content![0]!.content = [{ type: "text", text: "First", marks: [{ type: "bold" }] } as Block];
    const edit = (item: Block) => ({ kind: "edit" as const, schemaVersion: 2 as const, base, length: 2, slots: { "0": item } });
    expect(mergeBody(state, mergeBody(state, state, edit(remote), false)!.state, edit(local), true)).toBeNull();
  });

  it("retains review for different edits to the same item and rejects an older client's replacement", () => {
    const legacy = source();
    const draft = (text: string) => {
      const prepared = withLegacyNoteItemIds(source());
      prepared.content[0]!.content![0]!.content = [paragraph(text)];
      return { kind: "edit" as const, schemaVersion: 2 as const, base, length: 2, slots: { "0": prepared.content[0]! } };
    };
    const state = initialState(legacy);
    const remote = mergeBody(state, state, draft("Remote"), false)!;
    expect(mergeBody(state, remote.state, draft("Local"), true)).toBeNull();
    expect(() => mergeBody(state, remote.state, { ...draft("Local"), schemaVersion: undefined }, true)).toThrow(/Reload Rainver/);
  });
});

it("admits rich Note structures and rejects dangerous bookmarks, malformed layouts and duplicate addresses", () => {
  const doc = { type: "doc", content: [
    { type: "noteCallout", attrs: { tone: "warning" }, content: [paragraph("Important")] },
    { type: "details", attrs: { open: true }, content: [
      { type: "detailsSummary", content: [{ type: "text", text: "More" }] },
      { type: "detailsContent", content: [paragraph("Visible when expanded")] },
    ] },
    { type: "table", content: [{ type: "tableRow", content: [
      { type: "tableHeader", attrs: { colspan: 1, rowspan: 1, colwidth: [200] }, content: [paragraph("Price")] },
    ] }] },
    { type: "taskList", attrs: { blockId: "taskList" }, content: [
      { type: "taskItem", attrs: { blockId: "todo", checked: false, dueOn: "2026-12-26" }, content: [paragraph("Pay")] },
    ] },
    { type: "noteBookmark", attrs: { href: "https://example.test/", description: "Source" } },
  ] };
  expect(validateBody(doc)).toEqual(doc);
  expect(() => validateBody({ ...doc, content: [{ type: "noteBookmark", attrs: { href: "javascript:alert(1)" } }] })).toThrow();
  expect(() => validateBody({ ...doc, content: [{ type: "table", content: [paragraph("Invalid")] }] })).toThrow();
  expect(() => validateBody({ ...doc, content: [doc.content[3], { ...paragraph("Clash"), attrs: { blockId: "todo" } }] })).toThrow();
});


it("admits an empty table row covered by a cell spanning two rows", () => {
  const doc = { type: "doc", content: [{ type: "table", content: [
    { type: "tableRow", content: [{ type: "tableHeader", attrs: { rowspan: 2, colspan: 3 }, content: [paragraph("Merged")] }] },
    { type: "tableRow" },
  ] }] };
  expect(validateBody(doc)).toEqual(doc);
});


it("validates a legacy slot against the same backfilled item IDs even when that slot is unchanged", () => {
  const legacy = source();
  legacy.content[0]!.content![0]!.content = [{ type: "legacyUnsupportedBlock" }];
  const state = initialState(legacy);
  const edit = { kind: "edit" as const, schemaVersion: 2 as const, base, length: 2,
    slots: { "1": { ...paragraph("Edited"), attrs: { blockId: "third" } } } };
  expect(mergeBody(state, state, edit, false)?.body.content).toEqual([
    withLegacyNoteItemIds(legacy).content[0], edit.slots["1"],
  ]);
});

it("normalizes a doc without content to an empty document and rejects other roots", () => {
  expect(validateBody({ type: "doc" })).toEqual({ type: "doc", content: [] });
  expect(() => validateBody({ type: "paragraph" })).toThrow(/Invalid note document/);
});
