import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Locator } from "../../apps/web/node_modules/playwright-core/index.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { providersModule } from "../src/modules/providers/index.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { ensureStructure } from "../src/modules/projectWorkDocs/navigation.js";
import { readWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The Project notes tree in its real page, on isolated sample data: the divider (drag, keyboard, reset, remembered
 * width, room for the note), document numbers in a column of their own, whole names only for what is cut off, the Project's stages and folded documents, one Project name,
 * focus and return, and drag and drop. Screenshots under NOTES_TREE_SHOTS.
 */
const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
const shots = process.env.NOTES_TREE_SHOTS;
const projectName = "Retrieval quality and long-term memory research for the Rainver workspace";
const longFolder = "Reading notes about dense retrieval, re-ranking and evaluation sets";
const longNote = "Comparison of hybrid recall strategies across five evaluation corpora";
const groupTitle = "检索方案与排序策略的长期对比实验和结论整理";
const stageDoc = "排序：重排方案的取舍与依据";
/** Beyond the stage's lead: a name that starts with digits of its own, a dated piece without a number, and one of three digits. */
const more = [
  { title: "22. 12.5% 灰度的结论", slot: "22", group: 2, number: "22", name: "12.5% 灰度的结论" },
  { title: "261202-评审：方案评审记录", slot: "P", group: 2, number: "", name: "评审：方案评审记录 · 2026-12-02" },
  { title: "112. 评测：长期评测集与基线维护", slot: "112", group: 11, number: "112", name: "评测：长期评测集与基线维护" },
];
const personalNote = "12. 个人清单";
let folderId = "";

beforeAll(async () => {
  if (!db.available) return;
  fixture = await startNotesBrowser(db, { modules: [projectWorkDocsModule, providersModule] });
  const { space, project, owner, repo, identity, folder } = fixture;
  if (shots) await mkdir(shots, { recursive: true });
  await db.pool.query("UPDATE projects SET name=$2 WHERE id=$1", [project, projectName]);
  await db.pool.query("UPDATE note_collections SET name=$2 WHERE id=$1", [folder.id, projectName]);
  await withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => ensureStructure(scope, (await readWorkDocSettings(scope.db, space, project))!)));
  folderId = String((await repo.createNoteCollection(identity, { name: longFolder, parent_id: folder.id })).id);
  await fixture.createNote(longNote, { type: "paragraph", content: [{ type: "text", text: "Hybrid recall wins on four of the five corpora." }] }, folderId);
  const docsFolder = (await db.pool.query(`SELECT folder_id FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0].folder_id;
  for (const [index, { title, slot, group }] of [{ title: `21. ${stageDoc}`, slot: "21", group: 2 }, ...more].entries()) {
    const note = await fixture.createNote(title, { type: "paragraph", content: [{ type: "text", text: "Compared on five corpora." }] }, docsFolder);
    await db.pool.query(`UPDATE note_collection_items SET sort_order=$3 WHERE space_id=$1 AND note_id=$2`, [space, note.id, 99 + index]);
    await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at)
     SELECT space_id, $2, project_id, $3, $4, 'active', structure_version, now(), now() FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='00'`, [space, note.id, slot, group]);
  }
  await repo.createNote({ userId: owner, spaceId: fixture.otherSpace }, { title: personalNote, content_format: "prosemirror_json", content_json: { type: "doc", content: [] } });
  await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE space_id=$1`,
    [space, JSON.stringify([{ number: 1, title: "需求梳理", status: "closed" }, { number: 11, title: "长期维护", status: "closed" }, { number: 2, title: groupTitle, status: "open" }])]);
  const session = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at)
    SELECT $1::varchar,$2::varchar,$3::varchar,id,'Mainline','active',now(),now() FROM rooms WHERE space_id=$2 AND project_id=$3 AND is_mainline`, [session, space, project]);
  await db.pool.query(
    `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_occurred_at, audience, owner_user_id, status, review_reason, dedupe_key, created_at, updated_at)
     VALUES ($1,$2,$3,'decision','Roll out to 5% first.','backfill',$4,now(),'project',$5,'needs_review','low_confidence',$6,now(),now())`,
    [randomUUID(), space, project, session, owner, randomUUID().replaceAll("-", "")]);
});
afterAll(async () => { await fixture?.close(); });

const words = {
  en: { separator: "Resize the notes tree", assistant: "Notes assistant", folder: "Project docs", count: "Changes to confirm (1)", open: "In progress", review: "Looking back",
    actions: `Folder actions for ${longFolder}`, focus: "Focus on this folder", exit: `Exit focus on ${longFolder}`, collapse: `Collapse ${longFolder}`, expand: `Expand ${longFolder}` },
  "zh-CN": { separator: "调整笔记目录宽度", assistant: "笔记助手", folder: "项目文档", count: "待确认的修改（1）", open: "进行中", review: "复盘",
    actions: `${longFolder} 的文件夹操作`, focus: "聚焦此文件夹", exit: `退出对 ${longFolder} 的聚焦`, collapse: `收起 ${longFolder}`, expand: `展开 ${longFolder}` },
} as const;

async function open(locale: keyof typeof words, theme: string, width: number) {
  const page = await fixture.signIn(fixture.ownerEmail, fixture.projectNotes, width, `tree-${locale}`);
  await page.evaluate(([locale, theme]) => {
    localStorage.setItem("rainver:locale", locale!);
    localStorage.setItem("rainver:theme", theme!);
    localStorage.removeItem("rainver:notes-tree-width");
  }, [locale, theme]);
  await page.reload();
  const tree = page.locator('aside[aria-label="Notes organization"]');
  const size = async () => Math.round((await tree.boundingBox())!.width);
  const shoot = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}.png`, animations: "disabled" }); };
  return { page, tree, size, shoot, handle: page.getByRole("separator", { name: words[locale].separator }), tip: page.getByRole("tooltip") };
}

/** Every number once, whole, in one column, quieter than and never wider than its place, with the names starting on one line. */
async function expectNumbers(area: Locator, locale: keyof typeof words) {
  const required = locale === "en" ? ["Project summary", "Background", "Scope and boundaries", "Retrospective"] : ["项目总览", "项目背景", "范围与边界", "项目复盘"];
  const rows = await area.locator("[data-document-number]").evaluateAll(nodes => nodes.filter(node => node.getBoundingClientRect().width > 0).map(node => {
    const name = node.nextElementSibling!.querySelector("h2") ?? node.nextElementSibling!, range = node.ownerDocument.createRange();
    if (node.firstChild) { range.setStart(node.firstChild, 0); range.setEnd(node.firstChild, node.textContent!.trim().length); }
    const box = node.getBoundingClientRect();
    return { number: node.textContent!.trim(), name: name.textContent!, left: box.left, width: box.width, text: range.getBoundingClientRect().width, start: name.getBoundingClientRect().left };
  }));
  const expected = [["00", required[0]], ["01", required[1]], ["02", required[2]], ["90", required[3]], ["21", stageDoc], ...more.map(doc => [doc.number, doc.name])].sort();
  // Tree and list may both be in sight: each of them is one column.
  const columns = Map.groupBy(rows, row => row.left);
  expect(columns.size).toBeGreaterThan(0);
  for (const column of columns.values()) {
    expect(column.map(row => [row.number, row.name]).sort()).toEqual(expected);
    expect(new Set(column.map(row => row.width)).size).toBe(1);
    expect(new Set(column.map(row => row.start)).size).toBe(1);
    expect(Math.max(...column.map(row => row.text)), JSON.stringify(column)).toBeLessThanOrEqual(column[0]!.width);
    // Digits of one width: every two-digit number is as wide as the next.
    expect(new Set(column.filter(row => row.number.length === 2).map(row => Math.round(row.text * 10))).size).toBe(1);
  }
}

async function inspect(locale: keyof typeof words) {
  const text = words[locale];
  for (const theme of ["light", "dark"]) {
    const { page, tree, size, shoot, handle, tip } = await open(locale, theme, 1440);
    await tree.getByText(longNote).waitFor();
    // Documents under their stage, by number and name; the title as stored is not shown.
    const stage = tree.getByRole("button", { name: `${groupTitle} ${text.open}` });
    await tree.getByText(stageDoc, { exact: true }).waitFor();
    await tree.getByRole("button", { name: text.review, exact: true }).waitFor();
    expect(await tree.innerText()).not.toMatch(/\b(00|01|02|21|22|90|112)\. |261202/);
    await expectNumbers(tree, locale);
    // One Project name in the tree, no focus bar over it, and the default width.
    expect(await tree.getByText(projectName).count()).toBe(1);
    expect(await size()).toBe(280);
    await shoot("1440-default");

    // Drag, and the remembered width after a reload; the bounds hold.
    const drag = async (by: number) => {
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x, 500);
      await page.mouse.down();
      await page.mouse.move(box.x + by / 2, 500, { steps: 4 });
      await page.mouse.move(box.x + by, 500, { steps: 4 });
      await page.mouse.up();
    };
    await drag(120);
    expect(await size()).toBe(400);
    await page.reload();
    await tree.getByText(longNote).waitFor();
    expect(await size()).toBe(400);
    await drag(300);
    expect(await size()).toBe(480);
    await shoot("1440-widest");
    await handle.dblclick();
    expect(await size()).toBe(280);
    await handle.press("ArrowRight");
    expect(await size()).toBe(296);
    await handle.press("Enter");
    expect(await size()).toBe(280);
    await drag(-300);
    expect(await size()).toBe(200);

    // At the narrowest the AI mark, the count and the menus stay whole and usable.
    const docs = tree.getByRole("button", { name: `${text.folder} AI` });
    for (const control of [docs.getByText("AI", { exact: true }), tree.getByRole("button", { name: text.count, exact: true }), stage.getByText(text.open)]) {
      const box = (await control.boundingBox())!, edge = (await tree.boundingBox())!;
      expect(box.x >= edge.x && box.x + box.width <= edge.x + edge.width).toBe(true);
    }
    // The number keeps its column when the name is cut off, and the whole of both is there on hover and on keyboard focus.
    await expectNumbers(tree, locale);
    const numbered = tree.getByRole("button", { name: `21 ${stageDoc}`, exact: true });
    await numbered.hover();
    await expect.poll(() => tip.first().textContent()).toBe(`21 ${stageDoc}`);
    await shoot("1440-narrow-document-hover");
    await page.mouse.move(900, 600);
    await tip.first().waitFor({ state: "hidden" });
    await stage.focus();
    await page.keyboard.press("Tab");
    expect(await numbered.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await expect.poll(() => tip.first().textContent()).toBe(`21 ${stageDoc}`);
    await shoot("1440-narrow-document-focus");
    await page.keyboard.press("Escape");
    await tip.first().waitFor({ state: "hidden" });
    // Whole names on hover and on keyboard focus, for what is cut off only.
    await tree.getByText(longNote).hover();
    await expect.poll(() => tip.first().textContent()).toBe(longNote);
    await shoot("1440-narrow-note-hover");
    await page.mouse.move(900, 600);
    await tip.first().waitFor({ state: "hidden" });
    await tree.getByRole("button", { name: text.collapse, exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect.poll(() => tip.first().textContent()).toBe(longFolder);
    await shoot("1440-narrow-folder-focus");
    await page.keyboard.press("Escape");
    await tip.first().waitFor({ state: "hidden" });
    await stage.focus();
    await expect.poll(() => tip.first().textContent()).toBe(groupTitle);
    await shoot("1440-narrow-stage-focus");
    // A stage folds and opens from the keyboard, and keeps the focus.
    await page.keyboard.press("Enter");
    await tree.getByText(stageDoc, { exact: true }).waitFor({ state: "hidden" });
    expect(await stage.getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("Enter");
    await tree.getByText(stageDoc, { exact: true }).waitFor();
    expect(await stage.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await tree.getByRole("button", { name: text.count, exact: true }).click();
    await page.getByRole("dialog").getByText("Roll out to 5% first.").first().waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await handle.dblclick();
    await tree.getByText("12.5% 灰度的结论").hover();
    await page.waitForTimeout(700);
    expect(await tip.count()).toBe(0);
    await docs.hover();
    await page.waitForTimeout(700);
    expect(await tip.count()).toBe(0);

    // Collapse, focus on a folder and return.
    await tree.getByRole("button", { name: text.collapse, exact: true }).click();
    expect(await tree.getByText(longNote).count()).toBe(0);
    await tree.getByRole("button", { name: text.expand, exact: true }).click();
    await tree.getByRole("button", { name: text.actions, exact: true }).click();
    await page.getByRole("menuitem", { name: text.focus, exact: true }).click();
    await tree.getByRole("button", { name: text.exit, exact: true }).waitFor();
    expect(await tree.getByText(longFolder).count()).toBe(1);
    expect(await tree.getByText(projectName).count()).toBe(0);
    await shoot("1440-focused-folder");
    await tree.getByRole("button", { name: text.exit, exact: true }).click();
    await tree.getByText(projectName).waitFor();

    // Beside an open note the note keeps its room, also with the assistant; narrower, the folder strip takes over.
    await handle.press("End");
    await tree.getByText(longNote).click();
    await page.locator(".note-title").first().waitFor();
    await shoot("1440-editor");
    await page.setViewportSize({ width: 1230, height: 900 });
    await page.getByRole("button", { name: text.assistant, exact: true }).click();
    await expect.poll(size).toBeLessThan(400);
    expect(await page.evaluate("document.querySelector('.notes-columns').clientWidth - document.querySelector('#notes-tree').offsetWidth - document.querySelector('.notes-assistant').offsetWidth")).toBe(480);
    await shoot("1230-assistant");
    await page.getByRole("button", { name: text.assistant, exact: true }).click();
    await expect.poll(size).toBe(480);
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect.poll(async () => page.evaluate("document.querySelector('.notes-columns').clientWidth - (document.querySelector('#notes-tree')?.offsetWidth ?? 0) >= 480")).toBe(true);
    await shoot("1100-editor");
    await page.goto(fixture.origin + fixture.projectNotes);
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.getByRole("button", { name: `${text.folder} AI` }).filter({ visible: true }).click();
      await page.getByRole("heading", { name: new RegExp(`${groupTitle}\\s*${text.open}`) }).waitFor();
      expect(await handle.filter({ visible: true }).count()).toBe(await tree.filter({ visible: true }).count());
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      await expectNumbers(page.locator("[data-notes-workspace]"), locale);
      await shoot(`${width}-folder`);
      const last = page.getByRole("heading", { name: `112 ${more[2]!.name}` });
      await last.scrollIntoViewIfNeeded();
      await shoot(`${width}-list`);
    }
    // An open document's tab says both, and so does its row while it is the open one.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("heading", { name: `21 ${stageDoc}` }).click();
    await page.getByRole("tab", { name: `21 ${stageDoc}`, exact: true }).waitFor();
    await page.locator(".note-title").first().waitFor();
    await shoot("1440-open-document");
    // Global and personal Notes keep every title as it was written.
    await page.goto(fixture.origin + fixture.globalNotes);
    // The folders of a Project are in sight once it is entered.
    await page.getByRole("button", { name: projectName, exact: true }).click();
    await page.getByRole("button", { name: `${text.folder} AI` }).filter({ visible: true }).first().click();
    await page.getByText(`21. ${stageDoc}`, { exact: true }).first().waitFor();
    expect(await page.locator("[data-document-number]").count()).toBe(0);
    await shoot("1440-global");
    await page.goto(`${fixture.origin}/spaces/${fixture.otherSpace}/knowledge/notes`);
    await page.getByText(personalNote, { exact: true }).first().waitFor();
    expect(await page.locator("[data-document-number]").count()).toBe(0);
    await shoot("1440-personal");
    await page.close();
  }
}

it("resizes, names, groups and focuses the tree in both languages and themes", async () => {
  await Promise.all([inspect("zh-CN"), inspect("en")]);
});

it("still drops a note into another folder", async () => {
  const { page, tree } = await open("en", "light", 1440);
  await tree.getByText(longNote).waitFor();
  const from = (await tree.getByText("Project citing note").boundingBox())!, to = (await tree.getByText(longFolder).boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y - 10, { steps: 4 });
  await page.mouse.move(to.x + 40, to.y + to.height / 2, { steps: 8 });
  expect(await page.getByRole("tooltip").count()).toBe(0);
  if (shots) await page.screenshot({ path: `${shots}/1440-dragging-en-light.png` });
  await page.mouse.up();
  await expect.poll(async () => ((await fixture.repo.getNote(fixture.identity, String(fixture.inside.id)))?.placements as { collection_id: string }[]).map(row => row.collection_id)).toEqual([folderId]);
  await page.close();
});
