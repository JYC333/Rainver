import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { changeNoteMetadata } from "../src/modules/knowledge/noteMetadata.js";
import { saveNoteType } from "../src/modules/knowledge/noteTypes.js";
import { openOfflineSettings, startNotesBrowser } from "./support/notesBrowser.js";
import { focusAreasModule } from "../src/modules/focusAreas/index.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
beforeAll(async () => { if (db.available) fixture = await startNotesBrowser(db, { modules: [focusAreasModule] }); });
afterAll(async () => { await fixture?.close(); });

it("edits the properties card and visits the four views, tags and to-dos in both themes and locales", async () => {
  const { identity, repo, origin, globalNotes, ownerEmail, signIn } = fixture;
  const output = process.env.NOTE_METADATA_SHOTS ?? "/tmp/rainver-note-metadata";
  await mkdir(output, { recursive: true });
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "UTC" });
  const type = await saveNoteType(db.pool, identity, null, {
    name: "Reading", name_zh: "阅读", display_mode: "document", agent_private: false, active: true, templates: [],
    properties: [
      { id: "fixture-summary", label: "Summary line", label_zh: "摘要", kind: "text", show: "always" },
      { id: "fixture-stage", label: "Stage", label_zh: "阶段", kind: "select", show: "always", options: [{ id: "ready", label: "Ready", label_zh: "就绪" }] },
      { id: "fixture-date", label: "Read on", label_zh: "阅读日", kind: "date", show: "always" },
    ],
  });
  const note = await repo.createNote(identity, { title: "Metadata reading note", note_type_id: type.id, content_json: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "#reading/fixture" }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { blockId: "fixture-check", checked: false, dueOn: today },
      content: [{ type: "paragraph", content: [{ type: "text", text: "Check the quote" }] }] }] },
  ] } });
  const noteId = String(note.id);
  await changeNoteMetadata(db.pool, identity, noteId, { action: "property", property_id: "fixture-stage", value: "ready", expected: 0 });
  await changeNoteMetadata(db.pool, identity, noteId, { action: "property", property_id: "fixture-date", value: today, expected: 0 });
  const page = await signIn(ownerEmail, globalNotes + "/" + noteId, 1280);
  const cases = (["en", "zh-CN"] as const).flatMap(locale =>
    (["light", "dark"] as const).flatMap(theme => [1280, 900, 390].map(width => [locale, theme, width] as const)));
  for (const [locale, theme, width] of cases) {
    const zh = locale === "zh-CN";
    const suffix = `${locale}-${theme}-${width}`;
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(([language, appearance]) => {
      (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage.setItem("rainver:locale", language);
      (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage.setItem("rainver:theme", appearance);
    }, [locale, theme]);
    await page.goto(origin + globalNotes + "/" + noteId);
    const card = page.locator("[data-note-properties]");
    await page.getByText("Check the quote", { exact: true }).waitFor();
    expect(await page.getByText(zh ? "未保存" : "Unsaved", { exact: true }).count()).toBe(0);
    expect((await repo.getNote(identity, noteId))?.version).toBe(1);
    await card.getByRole("button", { name: zh ? "摘要" : "Summary line", exact: true }).click();
    const field = card.getByRole("textbox", { name: zh ? "摘要" : "Summary line", exact: true });
    await field.fill("Evidence checked " + locale);
    await field.press("Enter");
    await card.getByText("Evidence checked " + locale, { exact: true }).waitFor();
    await page.screenshot({ animations: "disabled", path: `${output}/card-${suffix}.png` });
    if (width === 390) {
      const title = zh ? "笔记属性设置" : "Note properties settings";
      await card.getByRole("button", { name: title }).click();
      await page.getByRole("dialog", { name: title }).waitFor();
      await page.screenshot({ animations: "disabled", path: `${output}/settings-${suffix}.png` });
      await page.keyboard.press("Escape");
    }
    await card.getByRole("button", { name: zh ? "收起属性" : "Collapse properties" }).click();
    await card.getByText(/Evidence checked/).waitFor();
    await page.screenshot({ animations: "disabled", path: `${output}/collapsed-${suffix}.png` });
    await page.reload();
    await card.getByRole("button", { name: zh ? "展开属性" : "Expand properties" }).click();
    await card.getByRole("link", { name: "#reading/fixture" }).click();
    await page.getByRole("link", { name: "Metadata reading note" }).waitFor();
    await page.screenshot({ animations: "disabled", path: `${output}/tags-${suffix}.png` });
    for (const [mode, group] of [["list", ""], ["table", ""], ["board", "fixture-stage"], ["calendar", "fixture-date"]] as const) {
      const query = new URLSearchParams({ surface: "views", mode, type_id: type.id, ...(group && { group_by: group }) });
      await page.goto(origin + globalNotes + "?" + query);
      const row = page.getByRole("link", { name: "Metadata reading note" });
      await row.waitFor();
      if (mode === "calendar") await row.scrollIntoViewIfNeeded();
      await page.screenshot({ animations: "disabled", path: `${output}/${mode}-${suffix}.png` });
      if (mode === "calendar") {
        await page.getByRole("button", { name: zh ? "下个月" : "Next month" }).click();
        await page.waitForURL(url => url.searchParams.has("month"));
        const link = page.url();
        await page.reload();
        expect(page.url()).toBe(link);
      }
    }
    await page.goto(origin + globalNotes + "?surface=todos");
    const todo = page.getByRole("link", { name: "Check the quote", exact: true });
    await todo.waitFor();
    expect(await todo.getAttribute("href")).toContain("#note-block-fixture-check");
    await page.screenshot({ animations: "disabled", path: `${output}/todos-${suffix}.png` });
    await todo.click();
    await page.locator(".note-block-highlight").filter({ hasText: "Check the quote" }).waitFor();
  }
  await page.close();
}, 300_000);

it("preserves an editing draft across refresh failure and never refreshes its expected property revision", async () => {
  const { identity, repo, origin, globalNotes, ownerEmail, signIn } = fixture;
  const type = await saveNoteType(db.pool, identity, null, { name: "Draft fixture", active: true, agent_private: false,
    display_mode: "document", templates: [], properties: [{ id: "draft", label: "Draft field", kind: "text", show: "always" }] });
  const note = await repo.createNote(identity, { title: "Concurrent editing", note_type_id: type.id });
  const id = String(note.id);
  const initial = await changeNoteMetadata(db.pool, identity, id, { action: "property", property_id: "draft", value: "Initial", expected: 0 });
  const page = await signIn(ownerEmail, globalNotes + "/" + id, 1280, "metadata-conflict-en");
  const card = page.locator("[data-note-properties]");
  const field = card.getByRole("textbox", { name: "Draft field" });
  const metadata = "**/api/v1/knowledge/notes/" + id + "/metadata";
  const notify = () => page.evaluate(noteId => {
    const BrowserChannel = (globalThis as unknown as { BroadcastChannel: new (name: string) => {
      postMessage(value: unknown): void; close(): void;
    } }).BroadcastChannel;
    const channel = new BrowserChannel("rainver:note-changed");
    channel.postMessage({ noteId, projectId: null, reason: "edit" });
    channel.close();
  }, id);
  try {
    await page.goto(origin + globalNotes + "/" + id);
    await card.getByRole("button", { name: "Draft field" }).click();
    await field.fill("Draft to keep");
    await page.route(metadata, route => route.fulfill({ status: 503, json: { detail: "Simulated refresh failure" } }), { times: 1 });
    await notify();
    await card.getByRole("alert").waitFor();
    expect(await field.inputValue()).toBe("Draft to keep");
    const another = await changeNoteMetadata(db.pool, identity, id, {
      action: "property", property_id: "draft", value: "Other writer", expected: initial.values.draft!.revision,
    });
    await notify();
    await card.getByText(/changed while you were editing/).waitFor();
    const request = page.waitForRequest(request => request.method() === "PATCH" && request.url().endsWith("/metadata"));
    await field.press("Enter");
    expect((await request).postDataJSON()).toMatchObject({ expected: initial.values.draft!.revision, value: "Draft to keep" });
    await card.getByRole("alert").waitFor();
    expect(await field.inputValue()).toBe("Draft to keep");
    const { readNoteMetadata } = await import("../src/modules/knowledge/noteMetadata.js");
    expect((await readNoteMetadata(db.pool, identity, id)).values.draft).toEqual(another.values.draft);
  } finally { await page.close(); }
});

it("keeps loaded Note view pages and applies current select option labels and filters", async () => {
  const { identity, origin, globalNotes, ownerEmail, signIn } = fixture;
  const field = { id: "fixture-filter", label: "Workflow stage", kind: "select", show: "always",
    options: [{ id: "internal-option", label: "Old display label" }] } as const;
  const type = await saveNoteType(db.pool, identity, null, { name: "Pagination fixture", active: true, agent_private: false,
    display_mode: "document", templates: [], properties: [{ ...field, options: [...field.options] }] });
  const ids = Array.from({ length: 42 }, () => randomUUID());
  await db.pool.query(`INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,created_at,updated_at)
    SELECT id,$2,'note','Page item '||lpad(ord::text,2,'0'),'private',$3,now(),now()
    FROM unnest($1::varchar[]) WITH ORDINALITY AS note(id,ord)`, [ids, identity.spaceId, identity.userId]);
  await db.pool.query(`INSERT INTO notes(object_id,space_id,status,content_format,content_schema_version,indexed_version,note_type_id,property_values)
    SELECT id,$2,'active','prosemirror_json',1,1,$3,CASE WHEN ord=42 THEN $4::jsonb ELSE '{}'::jsonb END
    FROM unnest($1::varchar[]) WITH ORDINALITY AS note(id,ord)`, [ids, identity.spaceId, type.id,
    JSON.stringify({ [field.id]: { definition: field, value: "internal-option", local: false, revision: 1 } })]);
  await saveNoteType(db.pool, identity, type.id, { ...type, expected_revision: type.revision,
    properties: [{ ...field, options: [{ id: "internal-option", label: "Current display label" }] }] });
  const view = globalNotes + "?surface=views&mode=list&sort=title&q=Page+item";
  const page = await signIn(ownerEmail, view, 1280, "note-view-paging-en");
  try {
    await page.goto(origin + view);
    const last = page.getByRole("link", { name: /Page item 42/ });
    // The next batch comes by itself as the end comes near.
    await page.getByRole("link", { name: /Page item 40/ }).scrollIntoViewIfNeeded();
    await last.getByText(/Current display label/).waitFor();
    const refreshed = page.waitForResponse(response => response.url().includes("/note-views/rows?") && response.url().includes("offset=0") && response.url().includes("limit=80"));
    await page.evaluate(() => {
      const BrowserChannel = (globalThis as unknown as { BroadcastChannel: new (name: string) => {
        postMessage(value: unknown): void; close(): void;
      } }).BroadcastChannel;
      const channel = new BrowserChannel("rainver:note-changed");
      channel.postMessage({ noteId: null, projectId: null, reason: "edit" });
      channel.close();
    });
    expect((await refreshed).ok()).toBe(true);
    await last.waitFor();
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Filter by property", exact: true }).click();
    await page.getByRole("option", { name: "Workflow stage", exact: true }).click();
    await page.getByRole("button", { name: "Property value", exact: true }).click();
    await page.getByRole("option", { name: "Current display label", exact: true }).click();
    await page.waitForURL(url => url.searchParams.get("property_value") === "internal-option");
    await last.waitFor();
    expect(await page.getByRole("link", { name: /Page item / }).count()).toBe(1);
  } finally { await page.close(); }
});

it("edits rich Note templates without flattening their heading or to-do", async () => {
  const { identity, repo, globalNotes, ownerEmail, signIn } = fixture;
  const rich = { type: "doc", content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Template heading" }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [
      { type: "paragraph", content: [{ type: "text", text: "Template check" }] },
    ] }] },
  ] };
  const type = await saveNoteType(db.pool, identity, null, { name: "Rich template fixture", active: true, agent_private: false,
    display_mode: "document", properties: [], templates: [{ id: "rich-fixture", label: "Rich fixture template", body: rich, values: {} }] });
  const note = await repo.createNote(identity, { title: "Rich template settings", note_type_id: type.id });
  const page = await signIn(ownerEmail, globalNotes + "/" + note.id, 1280, "note-template-en");
  try {
    await page.getByRole("button", { name: "Note properties settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Note properties settings" });
    await dialog.getByRole("button", { name: "Manage types", exact: true }).click();
    const heading = dialog.locator('[contenteditable=true] h2').filter({ hasText: "Template heading" });
    await heading.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" updated");
    const done = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/note-types/" + type.id));
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    expect((await done).ok()).toBe(true);
    const { findNoteType } = await import("../src/modules/knowledge/noteTypes.js");
    const body = JSON.stringify((await findNoteType(db.pool, identity.spaceId, type.id))?.templates[0]?.body);
    expect(body).toContain("Template heading updated");
    expect(body).toContain('"type":"taskList"');
    expect(body).toContain('"checked":true');
  } finally { await page.close(); }
});

it("loads a template immediately in the trusted-device editor and shows a read-only Domain offline", async () => {
  const { otherSpace, owner, ownerEmail, signIn, repo } = fixture;
  const identity = { userId: owner, spaceId: otherSpace };
  const type = await saveNoteType(db.pool, identity, null, { name: "Offline template fixture", active: true, agent_private: false,
    display_mode: "document", properties: [], templates: [{
      id: "offline-template", label: "Offline template body",
      body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ready to edit on this device" }] }] },
      values: {},
    }] });
  const note = await repo.createNote(identity, { title: "Template for the device", visibility: "private", note_type_id: type.id });
  const domain = randomUUID();
  await db.pool.query(`INSERT INTO focus_areas(id,space_id,owner_user_id,name,created_at,updated_at)
    VALUES ($1,$2,$3,'Offline Domain fixture',now(),now())`, [domain, otherSpace, owner]);
  await db.pool.query("UPDATE space_objects SET focus_area_id=$1 WHERE space_id=$2 AND id=$3", [domain, otherSpace, note.id]);
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes/${note.id}`, 390, "offline-template-en", "allow");
  try {
    await openOfflineSettings(page);
    const device = page.getByRole("dialog", { name: "Offline notes" });
    await device.getByRole("button", { name: "Trust this device" }).click();
    await device.getByText("Ready for offline use").waitFor({ timeout: 30_000 });
    await page.keyboard.press("Escape");
    await page.getByRole("region", { name: "Note search results" }).getByText("Template for the device").click();
    const editor = page.locator("[data-offline-note-editor]");
    await editor.getByRole("button", { name: "Note properties settings" }).click();
    const settings = page.getByRole("dialog", { name: "Note properties settings" });
    const template = settings.getByRole("button", { name: "Template", exact: true });
    await template.click();
    await settings.getByRole("option", { name: "Offline template body" }).click();
    await settings.getByRole("button", { name: "Apply to empty note" }).click();
    await editor.getByText("Ready to edit on this device", { exact: true }).waitFor({ state: "attached", timeout: 8_000 });
    await page.keyboard.press("Escape");
    // The device's copy of a Note has what the online one has: who may read it, its outline and how it is shown.
    const bar = page.locator("[data-note-bar]");
    await bar.getByRole("button", { name: "Only me" }).or(bar.getByText("Only me")).first().waitFor();
    await bar.getByRole("button", { name: "Side panel", exact: true }).click();
    await page.getByRole("complementary", { name: "Side panel" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("complementary", { name: "Side panel" }).waitFor({ state: "hidden" });
    await bar.getByRole("button", { name: "Note actions" }).click();
    await page.getByRole("menuitem", { name: "Display mode" }).waitFor();
    await page.keyboard.press("Escape");
    await page.context().setOffline(true);
    await page.evaluate("window.dispatchEvent(new Event('offline'))");
    const properties = editor.locator("details").filter({ hasText: "Domain" });
    await properties.locator("summary").click();
    await properties.getByText("Offline Domain fixture", { exact: true }).waitFor();
    expect(await properties.getByRole("button", { name: "Domain" }).count()).toBe(0);
    const output = process.env.NOTE_METADATA_SHOTS ?? "/tmp/rainver-note-metadata";
    await mkdir(output, { recursive: true });
    await page.screenshot({ animations: "disabled", path: `${output}/offline-template-en-light-390.png` });
  } finally {
    await page.context().setOffline(false);
    await page.close();
  }
}, 90_000);

it("creates in the Project one stands in, for its author alone, and leaves the side panel with Escape", async () => {
  const { origin, project, globalNotes, ownerEmail, signIn } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 1440, "note-create-en");
  try {
    await page.getByRole("button", { name: "Notes acceptance project", exact: true }).click();
    const created = page.waitForResponse(response => response.request().method() === "POST" && /knowledge\.note\.create|knowledge\/notes/.test(response.url() + response.request().postData()));
    await page.getByRole("button", { name: "New", exact: true }).click();
    const { data } = await (await created).json() as { data: { id: string } };
    await page.waitForURL(url => url.origin === origin && url.pathname.endsWith(data.id));
    expect((await db.pool.query("SELECT visibility,primary_project_id FROM space_objects WHERE id=$1", [data.id])).rows).toEqual([{ visibility: "private", primary_project_id: project }]);
    const bar = page.locator("[data-note-bar]"), panel = page.getByRole("complementary", { name: "Side panel" });
    await bar.getByRole("button", { name: "Only me" }).waitFor();
    await bar.getByRole("button", { name: "Side panel", exact: true }).click();
    await panel.waitFor();
    // Escape is the open menu's first.
    await bar.getByRole("button", { name: "Note actions" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("menu").waitFor({ state: "hidden" });
    expect(await panel.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
  } finally { await page.close(); }
});
