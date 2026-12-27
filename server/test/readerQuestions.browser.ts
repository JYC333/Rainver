import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "../../apps/web/node_modules/playwright-core/index.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { filesModule } from "../src/modules/files/index.js";
import { INGEST_VERIFY_JOB, verifyIngest } from "../src/modules/files/verification.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { sessionsModule } from "../src/modules/sessions/index.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { streamingModule } from "../src/modules/streaming/index.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { seedReaderAssistant } from "./support/readerAssistant.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The reader's question panel in the real page over the real API, jobs and Run chain: a PDF is uploaded, a passage and an area of
 * it are asked about, and the answers are saved. Only the Host is a stand-in, behind which no model runs. Screenshots under
 * READER_QUESTIONS_SHOTS.
 */
const db = useTestDatabase(import.meta.filename);
const shots = process.env.READER_QUESTIONS_SHOTS, title = "Tidal pools as natural laboratories";
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>, home = "", assistant: Awaited<ReturnType<typeof seedReaderAssistant>>, working = true, jobs: Promise<void>;

const call = async (page: Page, path: string, body: unknown) => {
  const answer = await page.evaluate(async ({ path, body, space, key }) => {
    const response = await fetch(`/api/v1${path}`, { method: "POST", headers: { "content-type": "application/json", "x-rainver-space-id": space, "idempotency-key": key }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  }, { path, body, space: fixture.space, key: randomUUID() });
  if (answer.status >= 300) throw new Error(`${path}: ${JSON.stringify(answer)}`);
  return answer.body.data;
};
async function upload(page: Page, bytes: Buffer) {
  const target = { kind: "reading", project_id: null }, { upload_id: id } = await call(page, "/actions/file.upload.begin", { file_name: `${title}.pdf`, byte_size: bytes.length, target });
  expect(await page.evaluate(async ({ id, data, space }) => (await fetch(`/api/v1/files/uploads/${id}`, {
    method: "PATCH", body: Uint8Array.from(atob(data), letter => letter.charCodeAt(0)),
    headers: { "tus-resumable": "1.0.0", "upload-offset": "0", "content-type": "application/offset+octet-stream", "x-rainver-space-id": space },
  })).status, { id, data: bytes.toString("base64"), space: fixture.space })).toBe(204);
  const { rows: [job] } = await db.pool.query<{ id: string }>("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2", [INGEST_VERIFY_JOB, id]);
  await verifyIngest(fixture.config, await claimJobForHandler(db.pool, job!.id));
  return call(page, "/actions/file.upload.commit", { upload_id: id, target, resolution: { kind: "new_file" } });
}

beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "rainver-reader-questions-"));
  if (shots) await mkdir(shots, { recursive: true });
  fixture = await startNotesBrowser(db, { modules: [filesModule, artifactsModule, sourcesModule, sessionsModule, runsModule, streamingModule], home });
  await db.pool.query("UPDATE spaces SET created_by_user_id = $2 WHERE id = $1", [fixture.otherSpace, fixture.owner]);
  assistant = await seedReaderAssistant(db.pool, fixture.config, { person: fixture.owner, home: fixture.otherSpace, spaces: [{ id: fixture.space, owner: fixture.owner }] });
  // As the worker process does, for as long as the test runs.
  jobs = (async () => { while (working) if ((await assistant.worker.processOne()).status === "idle") await new Promise(done => setTimeout(done, 50)); })();
}, 60_000);
afterAll(async () => { working = false; await jobs; assistant?.host.disconnect(); await fixture?.close(); if (home) await rm(home, { recursive: true, force: true }); });

it("asks about a passage and an area, shows the answer with its pages, saves it, and keeps nothing else", async () => {
  const { ownerEmail, globalNotes, signIn, origin, space, otherSpace } = fixture, { host } = assistant;
  const { paper } = await import(pathToFileURL(resolve("../apps/web/src/__tests__/pdf-annotations.fixture.mjs")).href);
  const page = await signIn(ownerEmail, globalNotes, 1440), file = await upload(page, paper.bytes());
  const shoot = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
  await page.goto(`${origin}/spaces/${space}/library/items/${file.use.id}`);
  const sheet = page.locator('.rainver-pdf .page[data-page-number="1"]');
  await sheet.locator(".endOfContent").waitFor({ state: "attached", timeout: 30_000 });
  const box = (await sheet.boundingBox())!, scale = box.width / 612, at = (x: number, y: number) => [box.x + x * scale, box.y + (792 - y) * scale] as const;
  const [first, last] = [paper.pages[0].lines[2], paper.pages[0].lines[3]];
  await page.mouse.move(...at(first.x + 1, first.y + 3)); await page.mouse.down(); await page.mouse.move(...at(last.to - 1, last.y + 3), { steps: 8 }); await page.mouse.up();
  await page.getByRole("button", { name: "Ask your Assistant about the selected text" }).click();
  const panel = page.getByRole("complementary", { name: "Questions about this PDF" });
  // The words are those that the server took from the file and proved.
  await panel.getByText("Nothing else: no annotations").waitFor();
  const shown = await panel.getByRole("group", { name: "What is sent" }).locator("blockquote").first().innerText();
  expect(shown.replace(/\s+/g, " ")).toContain(last.text.slice(0, 20));
  expect(host.prompts).toEqual([]);
  await shoot("preview");

  let read!: () => void;
  const streamed = new Promise<void>(done => { read = done; });
  await page.route(/\/reader\/questions\/[0-9a-f-]+$/, async route => { await streamed; await route.continue(); });
  let finish!: () => void;
  const held = new Promise<void>(done => { finish = done; });
  host.answer = async () => { await held; return { text: "The pools **recover** within a season [[p:1]], unlike the others [[p:7]]." }; };
  await panel.getByRole("button", { name: "Send" }).click();
  await panel.getByRole("button", { name: "Stop" }).waitFor();
  await expect.poll(() => host.prompts.length, { timeout: 15_000 }).toBe(1);
  finish();
  // It comes as the live text of the Run in the person's own Space, before the finished answer is read.
  await panel.getByText("recover").waitFor();
  expect(await panel.getByRole("button", { name: "Save as annotation" }).count()).toBe(0);
  await shoot("live");
  read();
  await panel.getByRole("button", { name: "Save as annotation" }).waitFor({ timeout: 20_000 });
  expect(await panel.locator(".pdf-citation").allInnerTexts()).toEqual(["p. 1"]);
  await shoot("answer");
  const sent = host.prompts[0]!.prompt.map(block => String(block.text ?? "")).join("\n");
  expect(sent.replace(/\\n|\s+/g, " ")).toContain(shown.replace(/\s+/g, " ").trim());
  // Here it stays; on the server it is gone.
  const question = host.prompts[0]!.runId;
  await expect.poll(async () => (await db.pool.query("SELECT prompt, output_json::text AS output FROM runs WHERE id = $1", [question])).rows[0], { timeout: 15_000 }).toMatchObject({ prompt: expect.not.stringContaining("Tidal") });
  expect(JSON.stringify((await db.pool.query("SELECT * FROM runs WHERE id = $1", [question])).rows[0])).not.toContain("within a season");

  await panel.getByRole("button", { name: "Save as annotation" }).click();
  await panel.getByRole("button", { name: "Saved as annotation" }).waitFor();
  await panel.getByRole("button", { name: "Add to note" }).click();
  await panel.getByRole("button", { name: "Added to note" }).waitFor();
  expect((await db.pool.query("SELECT anchor_state, annotation_type FROM reader_annotations WHERE document_id = $1", [file.version_id])).rows).toEqual([{ anchor_state: "verified", annotation_type: "highlight" }]);
  expect((await db.pool.query("SELECT body, origin FROM reader_comments")).rows).toEqual([{ body: "The pools **recover** within a season (p. 1), unlike the others.", origin: "agent" }]);

  // An area, whose picture goes to a model that takes one.
  await panel.getByRole("button", { name: "Choose something else" }).click();
  await panel.getByRole("button", { name: "An area of a page" }).click();
  await page.mouse.move(...at(first.x - 4, first.y + 14)); await page.mouse.down(); await page.mouse.move(...at(first.to, first.y - 60), { steps: 6 }); await page.mouse.up();
  await panel.getByRole("img", { name: "The picture of the area" }).waitFor({ timeout: 15_000 });
  await shoot("area");
  host.answer = () => ({ text: "Four rows of words [[p:1]]." });
  await panel.getByRole("button", { name: "Explain" }).click();
  await panel.getByRole("button", { name: "Send" }).click();
  await panel.getByText("Four rows of words").waitFor({ timeout: 20_000 });
  const picture = host.prompts[1]!.prompt.find(block => block.type === "image") as { mimeType: string; data: string };
  expect(picture.mimeType).toBe("image/png");
  const width = Buffer.from(picture.data, "base64").readUInt32BE(16);
  expect(width).toBeGreaterThan(900);
  await expect.poll(async () => (await db.pool.query("SELECT count(*)::int AS kept FROM conversation_input_media WHERE space_id = $1", [otherSpace])).rows[0].kept, { timeout: 15_000 }).toBe(0);

  // In the note, marked as what a model wrote.
  await page.getByRole("button", { name: "Open note" }).last().click({ timeout: 2000 }).catch(async () => {
    const { rows: [note] } = await db.pool.query("SELECT note_id FROM reader_note_excerpts LIMIT 1");
    await page.goto(`${origin}/spaces/${otherSpace}/knowledge/notes/${note.note_id}`);
  });
  const block = page.locator("[data-reading-excerpt]").first();
  await block.getByText("within a season").waitFor({ timeout: 15_000 });
  await block.getByText("AI-generated").waitFor();
  await shoot("note");

  // The switch of the Space stops the next question before anything is sent.
  await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: false });
  await page.goto(`${origin}/spaces/${space}/library/items/${file.use.id}`);
  await sheet.locator(".endOfContent").waitFor({ state: "attached", timeout: 30_000 });
  await page.getByRole("button", { name: "Ask your Assistant about this PDF" }).first().click();
  await panel.getByRole("button", { name: "The whole PDF" }).click();
  await panel.getByText("The settings of this Space do not let its content go to a model. Nothing was sent.").waitFor();
  expect(host.prompts).toHaveLength(2);
  await shoot("refused");
  await page.close();
}, 170_000);
