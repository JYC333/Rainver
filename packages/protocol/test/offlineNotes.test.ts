import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { OFFLINE_ATTACHMENT_MAX_BYTES, OfflineNoteRequest } from "../src/offlineNotes.js";

it("binds operations to a source and rejects permission changes or unbounded slots", () => {
  const request = {
    account: randomUUID(),
    space: randomUUID(),
    action: "push",
    note: randomUUID(),
    operation: randomUUID(),
  };
  const base = { generation: randomUUID(), version: 1, metadata: "a".repeat(64), stateHash: "b".repeat(64) };
  const change = { kind: "edit", base, length: 1, slots: { 0: { type: "paragraph" } } };
  expect(OfflineNoteRequest.parse({ ...request, change })).toEqual({ ...request, change });
  for (const invalid of [
    { ...change, visibility: "private" },
    { ...change, base: undefined },
    { ...change, slots: { "10000": { type: "paragraph" } } },
    { ...change, kind: "share" },
  ]) {
    expect(OfflineNoteRequest.safeParse({ ...request, change: invalid }).success).toBe(false);
  }
});

it("binds reviewed organizer and restore commands to the displayed base", () => {
  const input = {
    account: randomUUID(), space: randomUUID(), action: "push", note: randomUUID(), operation: randomUUID(),
  };
  const base = { version: 2, generation: randomUUID(), metadata: "a".repeat(64), bodyScope: "b".repeat(64), stateHash: "c".repeat(64) };
  for (const fields of [{ kind: "status", status: "active", folder: randomUUID() }, { kind: "rename", title: "new" }]) {
    const change = { ...fields, base, resolve: true };
    expect(OfflineNoteRequest.parse({ ...input, change })).toEqual({ ...input, change });
    expect(OfflineNoteRequest.safeParse({ ...input, change: { ...change, base: { ...base, bodyScope: "bad" } } }).success).toBe(false);
  }
});

it("allows exactly 6 MiB of attachment bytes before base64 encoding", () => {
  const data = Buffer.alloc(OFFLINE_ATTACHMENT_MAX_BYTES, 42).toString("base64");
  const input = {
    account: randomUUID(), space: randomUUID(), action: "push", note: randomUUID(), operation: randomUUID(),
    change: {
      kind: "upload", filename: "max.bin", data,
      base: { version: 1, generation: randomUUID(), metadata: "a".repeat(64), stateHash: "b".repeat(64) },
    },
  };
  expect(OfflineNoteRequest.safeParse(input).success).toBe(true);
  expect(OfflineNoteRequest.safeParse({ ...input, change: { ...input.change, data: data + "Kg==" } }).success).toBe(false);
});
