import { expect, it } from "vitest";
import { MyNoteGraphQuery, MyNotePreviewQuery, MyNotesQuerySchema, NotePointerSchema } from "../src/myNotes.js";

it("keeps personal pointers content free and scopes all-state lookups", () => {
  const pointer = { noteId: "note", spaceId: "team", sourceBlockId: null, version: 9 };
  expect(NotePointerSchema.parse({ ...pointer, title: "private", preview: "private" })).toEqual(pointer);
  expect(MyNotePreviewQuery.safeParse(pointer).success).toBe(false);
  expect(MyNotePreviewQuery.parse({ ...pointer, host: "parent", hostSpace: "personal", version: "9" }).version).toBe(9);
  expect(MyNotesQuerySchema.safeParse({ lookup: "all_states" }).success).toBe(false);
  expect(MyNotesQuerySchema.parse({ lookup: "all_states", starred: "a,b" }).starred).toEqual(["a", "b"]);
  for (const depth of ["0", "1.5", "4"]) expect(MyNoteGraphQuery.safeParse({ depth }).success).toBe(false);
  expect(MyNoteGraphQuery.safeParse({ depth: 2, userId: "other" }).success).toBe(false);
});

it("requires one unfiltered root for the editor citation list", () => {
  expect(MyNoteGraphQuery.parse({ root: "n", citations: "only" }).root).toBe("n");
  for (const query of [{}, { root: "n", folder: "f" }, { root: "n", source: "s" }])
    expect(MyNoteGraphQuery.safeParse({ ...query, citations: "only" }).success).toBe(false);
});
