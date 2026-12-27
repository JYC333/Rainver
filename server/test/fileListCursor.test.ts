import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { openPlace, sealPlace } from "../src/modules/files/listCursor.js";

let home: string, config: ServerConfig;
beforeAll(async () => { home = await mkdtemp(join(tmpdir(), "list-cursor-")); config = { ...loadConfig({}), rainverHome: home }; });
afterAll(() => rm(home, { recursive: true, force: true }));

const at = "2026-12-25 11:20:50.123456", list = ["list", "space", "person"];

it("has one length for every place that a list ends at, within what a request may carry", async () => {
  const lengths = new Set<number>();
  for (const id of ["1", "file:0b6f3c5e-6d0f-4a52-9c58-0f6d0a9b7a11", `research_notebook:${"n".repeat(64)}`]) {
    const cursor = await sealPlace(config, list, { at, id });
    lengths.add(cursor.length);
    expect(await openPlace(config, list, cursor)).toEqual({ at, id });
  }
  expect(lengths.size).toBe(1);
  expect([...lengths][0]).toBeLessThanOrEqual(200);
});

it("gives an id back whole, whatever it has in it", async () => {
  for (const id of ["source_item:a|b", "|", "a||b|"]) expect(await openPlace(config, list, await sealPlace(config, list, { at, id }))).toEqual({ at, id });
});
