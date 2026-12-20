import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localToolRequest, startLocalToolBridge, type LocalToolBridge } from "@rainver/agent-cli/local-bridge";
import { runToolImageFiles } from "../src/runToolImages.js";

// The smallest valid PNG header and IHDR, enough for the raster signature check.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const captured = (data = png.toString("base64"), tool = "browser.page.use", capture_id?: string) => JSON.stringify({
  ok: true, tool, status: "succeeded", http_status: 200,
  data: { status: "image", image: { mime_type: "image/png", data, width: 1, height: 1 }, masked: 2, capture_id },
});

let root: string;
let bridge: LocalToolBridge | undefined;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "rainver-run-images-")); });
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  await rm(root, { recursive: true, force: true });
});

it("saves a captured image as a private Run file and preserves its point-click handle without returning bytes", async () => {
  const capture_id = randomUUID();
  const responses = [captured(undefined, undefined, capture_id), ...Array.from({ length: 9 }, () => captured())];
  bridge = await startLocalToolBridge(root, async () => ({ status: 200, text: responses.shift()! }), { transform: runToolImageFiles() });
  const first = JSON.parse((await localToolRequest(bridge.endpoint, { id: randomUUID(), method: "POST", path: "tools/browser.page.use", body: { action: "capture" } })).text);
  expect(first.data).toEqual({ status: "image", masked: 2, capture_id,
    image_file: { path: expect.stringMatching(/\/browser-page-use-capture-[0-9a-f-]{36}\.png$/), mime_type: "image/png", width: 1, height: 1 } });
  expect(JSON.stringify(first)).not.toContain(png.toString("base64").slice(0, 24));
  const path = first.data.image_file.path as string;
  expect(path.startsWith(`${bridge.endpoint}/`)).toBe(true);
  expect(await readFile(path)).toEqual(png);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  // Older captures are removed so a long Run keeps at most eight.
  for (let index = 0; index < 9; index++) {
    await localToolRequest(bridge.endpoint, { id: randomUUID(), method: "POST", path: "tools/browser.page.use", body: { action: "capture" } });
  }
  const images = (await readdir(bridge.endpoint)).filter(name => name.endsWith(".png"));
  expect(images).toHaveLength(8);
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  // The Run's files go with its bridge.
  const endpoint = bridge.endpoint;
  await bridge.close();
  bridge = undefined;
  await expect(stat(endpoint)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses instead of printing bytes it cannot verify, and leaves other responses alone", async () => {
  const jpegLabelledPng = captured().replace('"image/png"', '"image/jpeg"');
  const responses = [captured("AAAA"), jpegLabelledPng, captured(png.toString("base64"), "task.list"), '{"ok":true,"data":{"status":"page"}}'];
  bridge = await startLocalToolBridge(root, async () => ({ status: 200, text: responses.shift()! }), { transform: runToolImageFiles() });
  const send = async () => (await localToolRequest(bridge!.endpoint, { id: randomUUID(), method: "POST", path: "tools/browser.page.use", body: { action: "capture" } })).text;
  expect(JSON.parse(await send()).data).toEqual({ status: "capture_refused", reason: "capture_failed" });
  expect(JSON.parse(await send()).data).toEqual({ status: "capture_refused", reason: "capture_failed" });
  // Only the browser action's image is rewritten.
  expect(await send()).toBe(captured(png.toString("base64"), "task.list"));
  expect(await send()).toBe('{"ok":true,"data":{"status":"page"}}');
  expect((await readdir(bridge.endpoint)).filter(name => /\.(png|jpg)$/.test(name))).toEqual([]);
});
