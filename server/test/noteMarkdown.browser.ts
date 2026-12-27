import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { zipSync } from "fflate";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
let home: string | undefined;
beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "rainver-markdown-browser-"));
  fixture = await startNotesBrowser(db, { home });
});
afterAll(async () => {
  await fixture?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

it("imports and exports a Markdown note from the Notes menus", async () => {
  const { origin, globalNotes, ownerEmail, signIn, owner } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 390);
  const browse = origin + globalNotes;
  const output = process.env.NOTE_METADATA_SHOTS ?? "/tmp/rainver-note-markdown-browser";
  await mkdir(output, { recursive: true });
  try {
    await page.evaluate(() => {
      const storage = (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage;
      storage.setItem("rainver:locale", "en");
      storage.setItem("rainver:theme", "light");
    });
    await page.reload();
    await page.getByRole("button", { name: "All notes", exact: true }).click();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitem", { name: "Import Markdown" }).click();
    const dialog = page.getByRole("dialog", { name: "Import Markdown" });
    const count = 96;
    const entries = Object.fromEntries(Array.from({ length: count - 1 }, (_, i) => [
      `migration/Browser note ${i}.md`, Buffer.from(`# Migrated note ${i}\n\n- [ ] Review the imported text\n`),
    ]));
    entries["Browser round trip.md"] = Buffer.from("---\ntitle: Browser round trip\ntags: [browser-roundtrip]\n---\n\n# Import test\n\n- [ ] Check preview\n");
    await dialog.locator('input[type="file"]').setInputFiles({ name: "browser-migration.zip",
      mimeType: "application/zip", buffer: Buffer.from(zipSync(entries)) });
    const previewed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/markdown/preview"));
    await dialog.getByRole("button", { name: "Preview import" }).click();
    const preview = await previewed;
    expect(preview.ok(), (await preview.text()).slice(0, 500)).toBe(true);
    await dialog.getByText(/96 new notes/).waitFor();
    await page.screenshot({ animations: "disabled", path: output + "/markdown-import-en-light-390.png" });
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitem", { name: "Import Markdown" }).click();
    await dialog.getByText(/96 new notes/).waitFor();
    await dialog.getByRole("button", { name: "Import notes", exact: true }).click();
    await dialog.getByRole("progressbar", { name: "Import progress" }).waitFor();
    await page.screenshot({ animations: "disabled", path: output + "/markdown-progress-en-light-390.png" });
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await page.reload();
    await page.getByRole("button", { name: "All notes", exact: true }).click();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitem", { name: "Import Markdown" }).click();
    await dialog.getByText(/96 imported.*0 failed/).waitFor();
    await page.screenshot({ animations: "disabled", path: output + "/markdown-results-en-light-390.png" });
    const notes = (await db.pool.query<{ note_id: string; space_id: string }>(
      "SELECT note_id,space_id FROM note_markdown_imports WHERE user_id=$1 AND path=$2", [owner, "Browser round trip.md"])).rows;
    expect(notes).toHaveLength(1);
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    const note = notes[0]!;
    await page.goto(origin + `/spaces/${note.space_id}/knowledge/notes/${note.note_id}`);
    await page.getByText("Check preview", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Note actions" }).click();
    const [download] = await Promise.all([page.waitForEvent("download"),
      page.getByRole("menuitem", { name: "Export note as Markdown" }).click()]);
    expect(download.suggestedFilename()).toMatch(/\.md$/);
    const file = await download.path();
    expect(file).toBeTruthy();
    const { readFile } = await import("node:fs/promises");
    const exported = await readFile(file!, "utf8");
    expect(exported).toContain("# Import test");
    expect(exported).toContain("- [ ] Check preview");
    await page.getByRole("button", { name: "Browse", exact: true }).click();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitem", { name: "Import Markdown" }).click();
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "Reimported.md", mimeType: "text/markdown", buffer: Buffer.from(exported),
    });
    await dialog.getByRole("button", { name: "Preview import" }).click();
    await dialog.getByText(/1 new note/).waitFor();
    await dialog.getByRole("button", { name: "Import notes", exact: true }).click();
    await dialog.getByText(/1 imported.*0 failed/).waitFor();
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await page.evaluate(() => {
      const storage = (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage;
      storage.setItem("rainver:locale", "zh-CN");
      storage.setItem("rainver:theme", "dark");
    });
    await page.goto(browse);
    await page.getByRole("button", { name: "全部笔记", exact: true }).click();
    await page.getByRole("button", { name: "更多笔记操作" }).click();
    await page.getByRole("menuitem", { name: "导入 Markdown" }).click();
    await page.getByRole("dialog", { name: "导入 Markdown" }).waitFor();
    await page.screenshot({ animations: "disabled", path: output + "/markdown-import-zh-dark-390.png" });
  } finally { await page.close(); }
}, 120_000);
