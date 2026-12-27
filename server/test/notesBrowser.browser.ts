import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import { readerContentFromFetchedText } from "../src/modules/sources/contentParsing.js";
import { openOfflineSettings, startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
beforeAll(async () => { if (db.available) fixture = await startNotesBrowser(db); });
afterAll(async () => { await fixture?.close(); });

it("switches Notes accounts within the same signed-in browser", async () => {
  const { projectNotes, ownerEmail, viewerEmail, password, signIn, target, repo, identity } = fixture;
  const privateNote = await repo.createNote(identity, { title: "Only visible to owner", visibility: "private" });
  const page = await signIn(ownerEmail, projectNotes + "/" + target.id, 1440);
  const openPrivate = () => page.goto(fixture.origin + fixture.globalNotes + "/" + privateNote.id);
  await openPrivate();
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect.poll(() => title.inputValue()).toBe("Only visible to owner");
  await page.getByTitle("notes-owner", { exact: true }).click();
  await page.getByRole("menuitem", { name: "Add another account" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email").fill(viewerEmail);
  await dialog.getByLabel("Password").fill(password);
  await dialog.getByRole("button", { name: "Sign in and switch" }).click();
  await page.getByTitle("notes-viewer", { exact: true }).waitFor();
  const denied = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/api/v1/knowledge/notes/" + privateNote.id));
  await openPrivate();
  expect((await denied).status()).toBe(404);
  await page.getByText("Note not found.", { exact: true }).waitFor();
  expect(await title.count()).toBe(0);
  await page.getByTitle("notes-viewer", { exact: true }).click();
  await page.getByRole("menuitem", { name: /notes-owner/ }).click();
  await page.getByTitle("notes-owner", { exact: true }).waitFor();
  await openPrivate();
  await expect.poll(() => title.inputValue()).toBe("Only visible to owner");
  await page.close();
});

it("follows authorized project and global links", async () => {
  const { origin, projectNotes, globalNotes, ownerEmail, viewerEmail, signIn, target, inside, outside,
    repo, identity, cite, otherSpace, space } = fixture;
  for (const [email, width] of [[ownerEmail, 1440], [viewerEmail, 390]] as const) {
    const page = await signIn(email, projectNotes, width);
    await page.getByRole("button", { name: /^Reference target\b/ }).first().click();
    const title = page.getByRole("textbox", { name: "Note title" });
    if (email === ownerEmail) await title.waitFor();
    else {
      await page.getByRole("heading", { name: "Reference target" }).waitFor();
      expect(await title.count()).toBe(0);
    }
    await page.getByRole("button", { name: /^Backlinks\b/ }).click();
    const projectBacklink = page.getByRole("link", { name: "Project citing note", exact: true });
    await projectBacklink.waitFor();
    expect(await projectBacklink.getAttribute("href")).toBe(`${projectNotes}/${inside.id}#note-block-project-cite`);
    expect(await page.getByRole("link", { name: "Global citing note", exact: true }).getAttribute("href"))
      .toBe(`${globalNotes}/${outside.id}#note-block-global-cite`);
    await projectBacklink.click();
    await page.waitForURL(`${origin}${projectNotes}/${inside.id}#note-block-project-cite`);
    await page.locator("p.note-block-highlight").filter({ hasText: "Project citing paragraph" }).waitFor();
    await page.goBack();
    await page.waitForURL(origin + projectNotes + "/" + target.id);
    await page.getByRole("button", { name: "Relations", exact: true }).click();
    const panel = page.getByRole("region", { name: "Relations", exact: true });
    const graphLink = panel.getByRole("link", { name: "Project citing note", exact: true });
    await graphLink.waitFor();
    // Backlink rows can be ready while the lazy graph renderer is still loading.
    await panel.getByRole("button", { name: "Zoom in", disabled: false }).waitFor();
    if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/project-" + width + ".png" });
    expect(await graphLink.getAttribute("href")).toBe(`${projectNotes}/${inside.id}#note-block-project-cite`);
    if (email === ownerEmail) {
      const intro = { type: "paragraph", content: [{ type: "text", text: "Paragraph moved above the citation" }] };
      await repo.updateNote(identity, String(inside.id), {
        content_json: { type: "doc", content: [intro, cite("Project citing paragraph", "project-cite")] },
      });
      await graphLink.press("Enter");
      await page.waitForURL(`${origin}${projectNotes}/${inside.id}#note-block-project-cite`);
      const paragraphs = page.locator(".rich-text-editor-surface > p");
      await paragraphs.filter({ hasText: "Paragraph moved above the citation" }).waitFor();
      expect(await paragraphs.nth(0).evaluate(element => element.classList.contains("note-block-highlight"))).toBe(false);
      await paragraphs.nth(1).and(page.locator(".note-block-highlight")).waitFor();

      await page.goto(`${origin}${globalNotes}/${target.id}`);
      await page.locator("[data-note-bar]").getByRole("button", { name: "Note actions" }).click();
      await page.getByRole("menuitem", { name: /^Backlinks\b/ }).click();
      await page.getByRole("link", { name: "Global citing note", exact: true }).click();
      await page.waitForURL(`${origin}${globalNotes}/${outside.id}#note-block-global-cite`);
      await page.locator("p.note-block-highlight").filter({ hasText: "Global citing paragraph" }).waitFor();

      const otherSpaceRead = await page.request.get(`${origin}/api/v1/knowledge/notes/${target.id}`, {
        headers: { "x-rainver-space-id": otherSpace },
      });
      expect(otherSpaceRead.status()).toBe(404);
    } else {
      await page.keyboard.press("Escape");
      await graphLink.waitFor({ state: "detached" });
      await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1 AND space_id=$2", [inside.id, space]);
      await page.getByRole("button", { name: "Relations", exact: true }).click();
      const globalLink = panel.getByRole("link", { name: "Global citing note", exact: true });
      await globalLink.waitFor();
      expect(await graphLink.count()).toBe(0);
      await globalLink.press("Enter");
      await page.waitForURL(`${origin}${globalNotes}/${outside.id}#note-block-global-cite`);
      await page.locator("p.note-block-highlight").filter({ hasText: "Global citing paragraph" }).waitFor();
    }
    await page.close();
  }
});

it("opens a sibling folder's block and entity backlinks while focused on one project folder", async () => {
  const { origin, repo, identity, folder, createNote, signIn, ownerEmail, projectNotes, globalNotes } = fixture;
  const a = await repo.createNoteCollection(identity, { name: "Folder A", parent_id: folder.id });
  const b = await repo.createNoteCollection(identity, { name: "Folder B", parent_id: folder.id });
  const target = await createNote("Focused target", { type: "paragraph" }, a.id);
  const sibling = await createNote("Sibling source", {
    type: "paragraph", attrs: { blockId: "sibling-block" }, content: [{ type: "text", text: "Sibling citation",
      marks: [{ type: "link", attrs: { href: globalNotes + "/" + target.id } }] }],
  }, b.id);
  await repo.createNoteLink(identity, String(sibling.id), { target_type: "note", target_id: target.id });
  const page = await signIn(ownerEmail, projectNotes + "/" + target.id, 1440);
  const actions = page.getByRole("button", { name: "Folder actions for Folder A" });
  await page.getByRole("button", { name: "Folder actions for Folder B" }).waitFor();
  await actions.click();
  await page.getByRole("menuitem", { name: "Focus on this folder" }).click();
  await page.getByRole("button", { name: "Exit focus on Folder A" }).waitFor();
  expect(await page.getByRole("button", { name: "Folder actions for Folder B" }).count()).toBe(0);
  const destination = projectNotes + "/" + sibling.id;
  await page.getByRole("button", { name: /^Backlinks\b/ }).click();
  const links = page.getByRole("link", { name: "Sibling source", exact: true });
  await links.and(page.locator(`[href="${destination}"]`)).waitFor();
  await links.and(page.locator(`[href="${destination}#note-block-sibling-block"]`)).click();
  await page.waitForURL(origin + destination + "#note-block-sibling-block");
  await page.locator("p.note-block-highlight").filter({ hasText: "Sibling citation" }).waitFor();
  await page.getByRole("button", { name: /^Links\b/ }).click();
  const outgoing = page.getByRole("region", { name: "Links", exact: true }).getByRole("link", { name: "Focused target", exact: true });
  expect(await outgoing.getAttribute("href")).toBe(projectNotes + "/" + target.id);
  await outgoing.click();
  await page.waitForURL(origin + projectNotes + "/" + target.id);
  await page.getByRole("button", { name: /^Backlinks\b/ }).click();
  await links.and(page.locator(`[href="${destination}"]`)).click();
  await page.waitForURL(origin + destination);
  await page.close();
});

it("resolves a stale save from a second signed-in browser session", async () => {
  const { origin, globalNotes, createNote, signIn, ownerEmail } = fixture;
  const note = await createNote("Concurrent edit", { type: "paragraph" });
  const path = globalNotes + "/" + note.id;
  const first = await signIn(ownerEmail, path, 1440);
  const second = await signIn(ownerEmail, path, 1440, "second editor");
  const editor = ".rich-text-editor-surface[contenteditable=true]";
  await second.locator(editor).waitFor();
  await first.locator(editor).fill("First committed text");
  await first.getByText("Saved", { exact: true }).waitFor();
  const conflict = second.waitForResponse(r => r.url() === origin + "/api/v1/actions/knowledge.note.update" && r.status() === 409);
  await second.locator(editor).fill("Second session draft");
  await conflict;
  const latest = second.waitForResponse(r => r.url().includes(`/knowledge/notes/${note.id}?`) && r.ok());
  await second.getByRole("button", { name: "View latest version" }).click();
  // The body came without a second copy of its text: the preview is made from it.
  expect(await (await latest).json()).not.toHaveProperty("plain_text");
  await second.getByText("First committed text", { exact: true }).waitFor();
  expect(await second.locator(editor).innerText()).toBe("Second session draft");
  await second.locator(editor).fill("Merged session text");
  await second.getByRole("button", { name: "Save merged draft" }).click();
  await second.getByText("Saved", { exact: true }).waitFor();
  await first.reload();
  await first.locator(editor).filter({ hasText: "Merged session text" }).waitFor();
  await first.close();
  await second.close();
});

it("captures a Reader selection, opens its Project Note and follows the citation back to its block", async () => {
  const { origin, space, project, owner, projectNotes, globalNotes, ownerEmail, signIn } = fixture;
  const item = randomUUID();
  const text = "The reader retained this passage.";
  const uri = "https://example.test/reader";
  await db.pool.query(
    `INSERT INTO source_items(id,space_id,project_id,owner_user_id,visibility,access_level,item_type,title,
      source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
     VALUES($1,$2,$3,$4,'private','full','external_url','Reader fixture',$5,$5,now(),now(),'metadata_only',
       'metadata_only','{"created_by":"manual_url"}',now(),now())`, [item, space, project, owner, uri],
  );
  await saveSourceReadingDocument(db.pool, { spaceId: space, itemId: item,
    document: readerContentFromFetchedText(text, "text/plain", uri) });
  const path = `/spaces/${space}/library/items/${item}?projectId=${project}`;
  const page = await signIn(ownerEmail, path, 1440);
  await page.locator(".reader-surface p").filter({ hasText: text }).evaluate(p => {
    const range = p.ownerDocument.createRange();
    range.selectNodeContents(p);
    const selection = p.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "Save selection to Project Notes" }).click();
  await page.getByRole("button", { name: "Open note", exact: true }).click();
  await page.waitForURL(url => url.pathname.startsWith(projectNotes + "/"));
  const noteId = new URL(page.url()).pathname.split("/").at(-1);
  await page.locator(".rich-text-editor-surface p").filter({ hasText: text }).waitFor();
  await page.getByRole("button", { name: "Read", exact: true }).click();
  const source = page.getByRole("link", { name: "Source", exact: true });
  expect(await source.getAttribute("href")).toBe(path);
  const opened = page.waitForEvent("popup");
  await source.click();
  const reader = await opened;
  await reader.waitForURL(origin + path);
  await reader.getByRole("button", { name: "Citing notes" }).click();
  await reader.getByRole("link", { name: "Reader excerpt", exact: true }).click();
  await reader.waitForURL(url => url.pathname === globalNotes + "/" + noteId && url.hash.startsWith("#note-block-"));
  await reader.locator("p.note-block-highlight").filter({ hasText: text }).waitFor();
  await reader.close();
  await page.close();
});

it("files a private Today capture through the Project Pulse weekly review", async () => {
  const { origin, space, project, ownerEmail, projectNotes, signIn } = fixture;
  const page = await signIn(ownerEmail, `/spaces/${space}/today`, 1440);
  const text = "A private thought for the weekly review";
  await page.getByRole("textbox", { name: "Quick note" }).fill(text);
  await page.getByRole("button", { name: "Save privately" }).click();
  const saved = page.getByRole("link", { name: "Open saved note" });
  const activity = (await saved.getAttribute("href"))!.split("/").at(-1);
  expect((await db.pool.query("SELECT space_id, visibility FROM activity_records WHERE id=$1", [activity])).rows)
    .toEqual([{ space_id: fixture.otherSpace, visibility: "private" }]);
  const filings = () => db.pool.query(
    `SELECT n.object_id, o.primary_project_id, o.visibility FROM notes n JOIN space_objects o ON o.id=n.object_id
      WHERE n.created_from_activity_id=$1`, [activity],
  );
  await page.goto(origin + `/spaces/${space}/projects/${project}`);
  await page.getByRole("button", { name: "This week’s review" }).click();
  const review = page.getByRole("dialog", { name: "This week’s review" });
  await review.getByRole("button", { name: "Choose a personal capture" }).click();
  await review.getByRole("listitem").filter({ hasText: text }).getByRole("button", { name: "Include in shared review" }).click();
  const confirm = page.getByRole("dialog", { name: "Include in shared review" });
  await confirm.getByText(text, { exact: true }).waitFor();
  expect((await filings()).rows).toEqual([]);
  await confirm.getByRole("button", { name: "Share capture" }).click();
  await review.getByRole("link", { name: "Open shared note" }).click();
  const { rows } = await filings();
  expect(rows).toEqual([{ object_id: expect.any(String), primary_project_id: project, visibility: "space_shared" }]);
  await page.waitForURL(origin + projectNotes + "/" + rows[0].object_id);
  await page.locator(".rich-text-editor-surface").filter({ hasText: text }).waitFor();
  await page.close();
});

it("inserts personal pointers across Spaces and navigates both graph scopes on desktop and mobile", async () => {
  const { globalNotes, repo, identity, ownerEmail, signIn, otherSpace, createNote } = fixture;
  const source = await repo.createNote({ ...identity, spaceId: otherSpace }, {
    title: "Field journal", content_format: "prosemirror_json", content_json: { type: "doc", content: [
      { type: "paragraph", attrs: { blockId: "field" }, content: [{ type: "text", text: "Coastal bird counts" }] },
    ] },
  });
  for (const width of [1440, 390]) {
    const host = await createNote("Survey " + width, { type: "paragraph" });
    const page = await signIn(ownerEmail, globalNotes + "/" + host.id, width);
    const shot = async (name: string) => {
      if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/" + name + "-" + width + ".png" });
    };
    try {
      const editor = page.locator(".rich-text-editor-surface[contenteditable=true]");
      await editor.waitFor();
      await editor.click();
      await page.keyboard.type("[[Field");
      const results = page.locator("[data-inline-note-results]");
      await results.getByText(/Field journal/).waitFor();
      await shot("picker");
      await results.getByText(/Field journal/).click();
      await editor.getByRole("link", { name: /Field journal/ }).waitFor();
      await page.keyboard.press("End");
      await page.keyboard.type(" ((Coastal");
      await results.getByText(/Field journal/).click();
      await results.getByText(/Coastal bird counts/).waitFor();
      await page.getByRole("button", { name: "Live", exact: true }).click();
      await results.getByText(/Coastal bird counts/).click();
      const pinned = editor.getByRole("link", { name: /Coastal bird counts/ });
      await pinned.waitFor();
      expect(await pinned.getAttribute("href")).toContain(source.id + "#note-version-1-block-field");
      await expect.poll(async () => {
        const saved = await repo.getNote(identity, String(host.id));
        return JSON.stringify(saved?.content_json).split("notePointer").length - 1;
      }, { timeout: 15_000 }).toBe(2);
      await page.getByRole("button", { name: "Side panel", exact: true }).click();
      await page.getByRole("button", { name: /Links\s*2/ }).waitFor();
      await page.getByRole("button", { name: "Side panel", exact: true }).click();
      await shot("entry");
      if (width === 1440) {
        await pinned.hover();
        await page.locator("[data-note-link-preview]").filter({ hasText: "Coastal bird counts" }).waitFor();
        await shot("hover");
        await page.keyboard.press("Escape");
      }
      await page.locator("[data-note-bar]").getByRole("button", { name: "Note actions" }).click();
      await page.getByRole("menuitem", { name: "Relations", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "3", exact: true }).click();
      await dialog.getByRole("link", { name: /Field journal/ }).waitFor();
      await dialog.getByRole("button", { name: "Zoom in", disabled: false }).waitFor();
      await shot("local");
      await page.keyboard.press("Escape");
      if (width === 390) await page.getByRole("button", { name: "Browse", exact: true }).click();
      await page.getByRole("button", { name: "More note actions" }).click();
      await page.getByRole("menuitem", { name: "Notes graph" }).click();
      await dialog.getByRole("link", { name: /Field journal/ }).waitFor();
      await dialog.getByRole("button", { name: "Zoom in", disabled: false }).waitFor();
      await shot("global");
      await dialog.getByRole("link", { name: /Field journal/ }).click();
      await page.waitForURL("**/spaces/" + otherSpace + "/knowledge/notes/" + source.id);
      const back = page.getByRole("link", { name: "Survey " + width, exact: true }).first();
      await back.click();
      await page.locator("p.note-block-highlight").filter({ hasText: "Field journal" }).waitFor();
      await pinned.click();
      await page.locator("section[data-note-block-preview]").filter({ hasText: "Coastal bird counts" }).waitFor();
      await shot("version");
    } catch (error) { await shot("failure"); throw error; }
    finally { await page.close(); }
  }
}, 90000);

it("opens a summary from the Project list without the body or write controls", async () => {
  const { space, owner, viewer, viewerEmail, projectNotes, signIn, repo, identity, folder } = fixture;
  const note = await repo.createNote(identity, { title: "Review minutes", collection_id: folder.id, plain_text: "Confidential paragraph" });
  await db.pool.query("UPDATE space_objects SET visibility='selected_users',owner_user_id=$2,summary='Approved excerpt' WHERE id=$1", [note.id, owner]);
  await db.pool.query(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,access_level,granted_by_user_id,created_at,updated_at)
    VALUES ($1,$2,'space_object',$3,$4,'summary',$5,now(),now())`, [randomUUID(), space, note.id, viewer, owner]);
  for (const width of [1280, 390]) {
    const page = await signIn(viewerEmail, projectNotes, width);
    try {
      await page.evaluate(phone => {
        localStorage.setItem("rainver:locale", phone ? "zh-CN" : "en");
        localStorage.setItem("rainver:theme", phone ? "light" : "dark");
      }, width === 390);
      await page.reload();
      const entry = page.getByRole("button", { name: /^Review minutes/ }).first();
      await entry.waitFor();
      if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/list-" + width + ".png" });
      await entry.press("Enter");
      await page.getByRole("heading", { name: "Review minutes" }).waitFor();
      await page.locator("article").getByText("Approved excerpt").waitFor();
      await page.getByText(width === 390 ? /仅有摘要查看权限/ : /Summary only/).waitFor();
      expect(await page.getByText("Confidential paragraph").count()).toBe(0);
      expect(await page.locator(".rich-text-editor-surface, .note-title").count()).toBe(0);
      if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/summary-" + width + ".png" });
    } finally {
      await page.close();
    }
  }
});

type ServiceWorkerPage = {
  navigator: { serviceWorker: { ready: Promise<unknown>; getRegistration(): Promise<{ active: unknown } | undefined> } };
  caches: { open(name: string): Promise<{ keys(): Promise<{ url: string }[]> }> };
};

it("uses the real Notes route after offline cold start and reconciles a conflicting edit on reconnect", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, createNote, signIn, target, projectNotes, viewerEmail, setApiAvailable } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const paragraph = (text: string) => ({
    type: "doc", content: [{ type: "paragraph", attrs: { blockId: "offline-test-paragraph" }, content: [{ type: "text", text }] }],
  });
  const note = await repo.createNote(person, {
    title: "Device test note", visibility: "private", content_json: paragraph("Initial device text"),
  });
  await createNote("Team text must stay online", { type: "paragraph", content: [{ type: "text", text: "TEAM ONLY" }] });
  const base = `/spaces/${otherSpace}/knowledge/notes`;
  const path = base + "/" + note.id;
  const removedFolder = await repo.createNoteCollection(person, { name: "Removed on another device" });
  const start = await signIn(ownerEmail, path, 1280, "offline-notes", "allow");
  const context = start.context();
  const editor = "[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]";
  const capture = async (page: typeof start, name: string) => {
    if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/" + name + ".png", animations: "disabled" });
  };
  async function deviceSettings(page: typeof start) {
    await openOfflineSettings(page);
    return page.getByRole("dialog", { name: "Offline notes" });
  }
  try {
    await start.getByRole("textbox", { name: "Note title" }).waitFor();
    await start.evaluate(async () => {
      localStorage.setItem("rainver:theme", "light");
      await (globalThis as unknown as ServiceWorkerPage).navigator.serviceWorker.ready;
    });
    await start.reload();
    await start.getByRole("textbox", { name: "Note title" }).waitFor();
    await capture(start, "offline-desktop-light-entry");
    let settings = await deviceSettings(start);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 }).catch(async error => {
      console.error("Notes device:", await settings.innerText(), await start.evaluate(async () => {
        const browser = globalThis as unknown as ServiceWorkerPage;
        return {
          trust: Boolean(localStorage.getItem("rainver:personal-notes-active")),
          worker: Boolean((await browser.navigator.serviceWorker.getRegistration())?.active),
          cached: (await (await browser.caches.open("rainver-notes-static-v1")).keys()).length,
        };
      }));
      throw error;
    });
    await capture(start, "offline-desktop-light-ready");
    await settings.press("Escape");
    await start.locator(editor).waitFor();
    await start.locator("[data-offline-note-editor] [data-note-properties]").waitFor();
    const projectPage = await context.newPage();
    await projectPage.goto(origin + projectNotes + "/" + target.id);
    const projectTitle = projectPage.getByRole("textbox", { name: "Note title" });
    await projectTitle.waitFor();
    await projectTitle.evaluate(input => { input.dataset.connectionCheck = "mounted"; });
    expect(await start.evaluate(async () => {
      const cache = await (globalThis as unknown as ServiceWorkerPage).caches.open("rainver-notes-static-v1");
      return (await cache.keys()).some(request => request.url.endsWith(".wasm"));
    })).toBe(true);
    setApiAvailable(false);
    await context.setOffline(true);
    await projectPage.evaluate("window.dispatchEvent(new Event('offline'))");
    await expect.poll(() => projectTitle.getAttribute("data-connection-check")).toBe("mounted");
    expect(new URL(projectPage.url()).pathname).toBe(projectNotes + "/" + target.id);
    await projectPage.close();
    await start.close();
    const mobile = await context.newPage();
    await mobile.setViewportSize({ width: 390, height: 844 });
    mobile.setDefaultTimeout(15_000);
    await mobile.goto(origin + path);
    await mobile.locator(editor).filter({ hasText: "Initial device text" }).waitFor();
    expect(await mobile.getByTitle("notes-owner", { exact: true }).count()).toBe(0);
    await mobile.locator(editor).fill("Local edit after cold start");
    await mobile.getByText("Saved on this device · waiting to sync").waitFor();
    await capture(mobile, "offline-mobile-light-note");

    const secondTab = await context.newPage();
    secondTab.setDefaultTimeout(15_000);
    await secondTab.goto(origin + path);
    await secondTab.locator(editor).filter({ hasText: "Local edit after cold start" }).waitFor();
    await secondTab.goto(origin + path + "#note-version-1");
    await secondTab.getByText("This fixed version is unavailable offline.").waitFor();
    expect(await secondTab.locator(editor).count()).toBe(0);

    await secondTab.goto(origin + base + "/" + target.id);
    await secondTab.getByText("This note is unavailable on this device.").waitFor();
    expect(await secondTab.getByText("TEAM ONLY", { exact: true }).count()).toBe(0);
    await secondTab.goto(origin + base);
    await secondTab.getByRole("button", { name: "Folder actions for Removed on another device" }).click();
    await secondTab.getByRole("menuitem", { name: "New subfolder" }).click();
    await secondTab.getByRole("textbox", { name: "Folder name" }).fill("Folder requiring review");
    await secondTab.getByRole("button", { name: "Save", exact: true }).click();
    await secondTab.getByRole("button", { name: "Folder requiring review", exact: true }).waitFor();
    await repo.deleteNoteCollection(person, String(removedFolder.id));
    await secondTab.getByRole("button", { name: "New personal folder", exact: true }).click();
    await secondTab.getByRole("textbox", { name: "Folder name" }).fill("Offline folder");
    await secondTab.getByRole("button", { name: "Save", exact: true }).click();
    await secondTab.getByRole("button", { name: "Offline folder", exact: true }).waitFor();
    await secondTab.getByRole("button", { name: "New", exact: true }).click();
    await secondTab.locator(editor).fill("Created quietly #offline");
    await secondTab.getByText("Saved on this device · waiting to sync").waitFor();
    await secondTab.locator(editor).filter({ hasText: "Created quietly #offline" }).waitFor();
    const created = new URL(secondTab.url()).pathname.split("/").at(-1)!;
    await secondTab.locator('input[type="file"]').setInputFiles({ name: "offline-test.txt", mimeType: "text/plain", buffer: Buffer.from("fixture attachment") });
    const attached = secondTab.getByRole("button", { name: "offline-test.txt", exact: true });
    await attached.waitFor();
    const download = secondTab.waitForEvent("download");
    await attached.click();
    expect((await download).suggestedFilename()).toBe("offline-test.txt");

    await repo.updateNote(person, String(note.id), { expect_version: 1, content_json: paragraph("Concurrent cloud edit") });
    const mobileTitle = mobile.getByRole("textbox", { name: "Note title" });
    await mobileTitle.fill("Title entered across reconnect");
    setApiAvailable(true);
    await context.setOffline(false);
    await mobile.getByRole("button", { name: "Review sync conflict" }).waitFor({ timeout: 45_000 });
    // An offline cold start can regain its session and mount the signed-in
    // workbench. The focused title must still be available for review.
    await mobile.getByRole("button", { name: "Review sync conflict" }).click();
    const review = mobile.getByRole("dialog", { name: "Review sync conflict" });
    await review.getByText("Concurrent cloud edit", { exact: true }).waitFor();
    await review.getByText("Local edit after cold start", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Use local change", exact: true }).click();
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 30_000 })
      .toBe("Local edit after cold start");
    await expect.poll(async () => (await repo.getNote(person, created))?.plain_text, { timeout: 30_000 })
      .toBe("Created quietly #offline");
    await expect.poll(async () => (await db.pool.query("SELECT filename FROM note_offline_receipts WHERE note_id=$1 AND filename IS NOT NULL", [created])).rows)
      .toEqual([{ filename: "offline-test.txt" }]);

    expect((await repo.listNoteCollections(person)).map(folder => folder.name)).toContain("Offline folder");
    const folderSettings = await deviceSettings(secondTab);
    await folderSettings.getByText("The server refused a folder change. Review the folder before retrying.").waitFor();
    expect(await folderSettings.getByRole("textbox", { name: "Folder name" }).inputValue()).toBe("Folder requiring review");
    await capture(secondTab, "offline-folder-review-light");
    await folderSettings.getByRole("button", { name: "Parent folder" }).click();
    await secondTab.getByRole("option", { name: "Root folder", exact: true }).click();
    await folderSettings.getByRole("button", { name: "Apply to this folder version" }).click();
    await expect.poll(async () => (await repo.listNoteCollections(person)).map(folder => folder.name), { timeout: 20_000 })
      .toContain("Folder requiring review");
    await folderSettings.press("Escape");

    if (await mobileTitle.inputValue() === "Title entered across reconnect") {
      await mobileTitle.blur();
    } else {
      await mobile.getByRole("button", { name: "Review recovered draft" }).click();
      const draft = mobile.getByRole("dialog", { name: "Review recovered draft" });
      await draft.getByText("Title entered across reconnect", { exact: true }).waitFor();
      mobile.once("dialog", dialog => void dialog.accept());
      await draft.getByRole("button", { name: "Use recovered draft", exact: true }).click();
    }
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.title, { timeout: 45_000 })
      .toBe("Title entered across reconnect");

    await mobile.evaluate(() => localStorage.setItem("rainver:theme", "dark"));
    await mobile.reload();
    await mobile.locator(editor).waitFor();
    await capture(mobile, "offline-mobile-dark-note");
    await secondTab.setViewportSize({ width: 1280, height: 900 });
    await secondTab.reload();
    await secondTab.locator(editor).waitFor();
    settings = await deviceSettings(secondTab);
    await capture(secondTab, "offline-desktop-dark-settings");
    await settings.press("Escape");

    if (process.env.NOTES_SHOTS) {
      const visual = await context.newPage();
      await visual.bringToFront();
      for (const locale of ["en", "zh-CN"]) {
        const button = locale === "en" ? "Offline notes" : "离线笔记";
        for (const theme of ["light", "dark"]) {
          for (const width of locale === "en" && theme === "light" ? [390, 900, 1280] : [390, 1280]) {
            await visual.setViewportSize({ width, height: width === 390 ? 844 : 900 });
            await visual.goto(origin + base);
            await visual.evaluate(({ locale, theme }) => {
              localStorage.setItem("rainver:locale", locale);
              localStorage.setItem("rainver:theme", theme);
            }, { locale, theme });
            await visual.reload();
            await visual.getByText("Title entered across reconnect", { exact: true }).first().waitFor();
            await capture(visual, `entry-${locale}-${theme}-${width}`);
            await openOfflineSettings(visual);
            await visual.getByRole("dialog", { name: button }).getByText(locale === "en" ? "Ready for offline use" : "离线已就绪").waitFor();
            await capture(visual, `device-${locale}-${theme}-${width}`);
          }
        }
      }
      await visual.close();
      await secondTab.evaluate(() => localStorage.setItem("rainver:locale", "en"));
      await secondTab.reload();
    }

    // An access change in the isolated server removes the workbench body,
    // attachment and tab label, while the device settings show only counts.
    await db.pool.query("UPDATE space_objects SET owner_user_id=$2 WHERE id=$1", [created, fixture.viewer]);
    await secondTab.reload();
    await secondTab.getByText("This note is unavailable on this device.", { exact: true }).waitFor();
    expect(await secondTab.getByText("Created quietly #offline", { exact: true }).count()).toBe(0);
    expect(await secondTab.getByRole("button", { name: "offline-test.txt", exact: true }).count()).toBe(0);
    const isolated = await deviceSettings(secondTab);
    await isolated.getByRole("heading", { name: "Removed from local Notes" }).waitFor();
    await isolated.getByText(/1 attachments and 0 queued operations/).waitFor();
    expect(await isolated.getByText("Created quietly #offline").count()).toBe(0);
    secondTab.once("dialog", dialog => void dialog.accept());
    await isolated.getByRole("button", { name: "Discard removal record" }).click();
    await isolated.getByRole("heading", { name: "Removed from local Notes" }).waitFor({ state: "detached" });
    await isolated.press("Escape");

    await secondTab.getByTitle("notes-owner", { exact: true }).click();
    await secondTab.getByRole("menuitem", { name: "Add another account" }).click();
    await secondTab.getByRole("dialog").getByLabel("Email").fill(viewerEmail);
    await secondTab.getByRole("dialog").getByLabel("Password").fill(fixture.password);
    const confirmSwitch = async (dialog: import("../../apps/web/node_modules/playwright-core/index.js").Dialog) => {
      if (dialog.type() === "confirm" && dialog.message().includes("unsynced notes")) await dialog.accept();
      else await dialog.dismiss();
    };
    secondTab.on("dialog", confirmSwitch);
    const signedIn = secondTab.waitForResponse(response => response.url().endsWith("/api/v1/auth/sign-in/email"));
    await secondTab.getByRole("button", { name: "Sign in and switch" }).click();
    expect((await signedIn).status()).toBe(200);
    await secondTab.getByTitle("notes-viewer", { exact: true }).waitFor();
    secondTab.off("dialog", confirmSwitch);
    expect(await secondTab.evaluate(() => localStorage.getItem("rainver:personal-notes-active"))).toBeNull();
    await secondTab.close();
    setApiAvailable(false);
    await context.setOffline(true);
    const viewerCold = await context.newPage();
    await viewerCold.goto(origin + path);
    // Whoever was last signed in cannot be confirmed offline, and this account never trusted the device: the page waits
    // for the check and shows neither the editor nor anything the other account kept here.
    await viewerCold.getByRole("dialog", { name: "Can’t check your sign-in right now" }).getByRole("button", { name: "Retry now", exact: true }).waitFor();
    expect(await viewerCold.locator(editor).count()).toBe(0);
    expect(await viewerCold.getByText("Created quietly #offline").count()).toBe(0);
    expect(await viewerCold.getByText("Title entered across reconnect").count()).toBe(0);
  } finally {
    setApiAvailable(true);
    await context.close();
  }
}, 150_000);

it("keeps a focused draft through application lock, session expiry, sign-out and trust removal", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn, submitSignIn, setApiAvailable } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "Lock and session fixture", plain_text: "Before editing" });
  const base = `/spaces/${otherSpace}/knowledge/notes`;
  const path = base + "/" + note.id;
  const page = await signIn(ownerEmail, path, 1280, "locked-notes", "allow");
  const context = page.context();
  const session = await (await page.request.get(origin + "/api/v1/me")).json() as { account_handle: string };
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  const editor = page.locator("[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]");
  const title = page.getByRole("textbox", { name: "Note title" });
  const passphrase = "fixture application lock";
  async function unlock() {
    await page.getByLabel("Application passphrase").fill(passphrase).catch(async error => {
      console.error("Lock state:", new URL(page.url()).pathname, await page.locator("body").innerText(),
        await page.evaluate(() => ({
          selected: Boolean(localStorage.getItem("rainver:personal-notes-active")),
          trusted: Boolean(localStorage.getItem("rainver:personal-notes-devices")),
        })));
      throw error;
    });
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await editor.waitFor();
  }
  async function signInAgain() {
    await submitSignIn(page, ownerEmail);
    await page.getByTitle("notes-owner", { exact: true }).waitFor();
  }
  try {
    await page.evaluate(async () => { await (globalThis as unknown as ServiceWorkerPage).navigator.serviceWorker.ready; });
    await openOfflineSettings(page);
    await settings.getByLabel(/Optional passphrase/).fill(passphrase);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 35_000 });
    await settings.press("Escape");
    await editor.waitFor();
    await context.setOffline(true);
    setApiAvailable(false);
    await editor.fill("Body saved on the device before locking");
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    await title.fill("Focused title before locking");
    await page.clock.setFixedTime(Date.now() + 6 * 60_000);
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await page.getByText("Offline notes are locked", { exact: true }).waitFor();
    expect(await editor.count()).toBe(0);
    await page.clock.setFixedTime(Date.now());
    await unlock();
    await editor.filter({ hasText: "Body saved on the device before locking" }).waitFor();
    if (await title.inputValue() !== "Focused title before locking") {
      await page.getByRole("button", { name: "Review recovered draft" }).click();
      const review = page.getByRole("dialog", { name: "Review recovered draft" });
      await review.getByText("Focused title before locking", { exact: true }).waitFor();
      page.once("dialog", dialog => void dialog.accept());
      await review.getByRole("button", { name: "Use recovered draft", exact: true }).click();
    }
    await expect.poll(() => title.inputValue()).toBe("Focused title before locking");
    const expired = await db.pool.query(
      "UPDATE user_sessions SET expires_at=now()-interval '1 minute' WHERE user_id=$1 AND id=$2",
      [owner, session.account_handle],
    );
    expect(expired.rowCount).toBe(1);
    setApiAvailable(true);
    await context.setOffline(false);
    await page.reload();
    await unlock();
    await editor.fill("Still editable with an expired session");
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    expect((await repo.getNote(person, String(note.id)))?.plain_text).toBe("Before editing");
    await page.getByRole("link", { name: "Sign in to resume syncing" }).click();
    await signInAgain();
    await page.waitForURL(origin + path);
    await editor.waitFor();
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 30_000 })
      .toBe("Still editable with an expired session");

    await context.setOffline(true);
    setApiAvailable(false);
    await editor.fill("Keep this after sign-out");
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    await page.getByTitle("notes-owner", { exact: true }).click();
    const warning = page.waitForEvent("dialog");
    const signOut = page.getByRole("menuitem", { name: /^Sign out/ }).click();
    const confirmation = await warning;
    expect(confirmation.message()).toContain("unsynced notes");
    await confirmation.accept();
    await signOut;
    await page.waitForURL("**/login");
    await page.goto(origin + path);
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    expect(await editor.count()).toBe(0);

    setApiAvailable(true);
    await context.setOffline(false);
    await signInAgain();
    await page.waitForURL(origin + path);
    await unlock();
    await editor.filter({ hasText: "Keep this after sign-out" }).waitFor();
    await openOfflineSettings(page);
    page.once("dialog", dialog => void dialog.accept());
    await settings.getByRole("button", { name: "Remove offline data", exact: true }).click();
    await settings.getByRole("button", { name: "Trust this device", exact: true }).waitFor();
    await expect.poll(() => page.evaluate("caches.has('rainver-notes-static-v1')")).toBe(false);
  } finally {
    setApiAvailable(true);
    await context.close();
  }
});

it("keeps syncing real continuous input across a create receipt and an existing Note edit", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const base = `/spaces/${otherSpace}/knowledge/notes`;
  const page = await signIn(ownerEmail, base, 1280, "typing-notes", "allow");
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(page);
    const settings = page.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");
    const createAck = page.waitForResponse(response => response.url().endsWith("/knowledge/notes/offline") &&
      response.request().postDataJSON()?.change?.kind === "create" && response.ok(), { timeout: 15_000 });
    await page.getByRole("button", { name: "New", exact: true }).click();
    const editor = page.locator("[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]");
    await page.waitForURL(new RegExp(base + "/[^/]+$"));
    const id = new URL(page.url()).pathname.split("/").at(-1)!;
    const first = "first upload " + "abcdefghij".repeat(36);
    const second = " existing edit " + "klmnopqrst".repeat(36);
    await editor.pressSequentially(first, { delay: 8 });
    const receipt = await createAck;
    expect(await editor.innerText()).toBe(first);
    await expect.poll(async () => (await repo.getNote(person, id))?.plain_text, { timeout: 12_000 }).toBe(first).catch(async error => {
      const sent = receipt.request().postDataJSON().change.body;
      const saved = (await receipt.json()).note.detail.content_json;
      console.error("First receipt comparison:", JSON.stringify({ sent, saved }));
      console.error("Editor status:", await page.locator("[data-offline-note-editor] [role=status]").allTextContents());
      throw error;
    });
    const secondTab = await page.context().newPage();
    await secondTab.goto(origin + base + "/" + id);
    await secondTab.locator("[data-offline-note-editor]").getByText(first, { exact: true }).waitFor();
    await editor.press("End");
    await editor.pressSequentially(second, { delay: 8 });
    await expect.poll(async () => (await repo.getNote(person, id))?.plain_text, { timeout: 20_000 }).toBe(first + second);
    await secondTab.locator("[data-offline-note-editor]").getByText(first + second, { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "Review recovered draft" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Review sync conflict" }).count()).toBe(0);
    await secondTab.close();
  } finally {
    await page.close();
  }
}, 90_000);

it.skipIf(!process.env.PWA_PREVIOUS_BUILD_DIR)("validates an upgraded Notes shell before activating and cold-edits with an expired session", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const path = `/spaces/${otherSpace}/knowledge/notes/`;
  const note = await repo.createNote(person, { title: "Upgrade note", content_json: { type: "doc", content: [
    { type: "paragraph", attrs: { blockId: "upgrade-paragraph" }, content: [{ type: "text", text: "Before upgrade" }] },
  ] } });
  const current = JSON.parse(await readFile("../apps/web/dist/version.json", "utf8")).id;
  const assets = JSON.parse(await readFile("../apps/web/dist/notes-offline-assets.json", "utf8")).assets as { path: string }[];
  const blocked = assets.find(asset => /sqlite\.worker/.test(asset.path))!.path;
  fixture.servePrevious(process.env.PWA_PREVIOUS_BUILD_DIR);
  const page = await signIn(ownerEmail, path + note.id, 1280, "upgrade-notes", "allow");
  const context = page.context();
  const session = await (await page.request.get(origin + "/api/v1/me")).json() as { account_handle: string };
  const editor = "[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]";
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    const old = await page.locator('meta[name="rainver-build-id"]').getAttribute("content");
    expect(old).not.toBe(current);
    await openOfflineSettings(page);
    const settings = page.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");

    fixture.servePrevious();
    fixture.blockAsset(blocked);
    const install = (tab: typeof page) => tab.evaluate(`(async () => {
      const registration = await navigator.serviceWorker.ready;
      if (registration.waiting) return 'installed';
      const state = new Promise(resolve => registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant' || worker.state === 'installed') resolve(worker.state);
        });
      }, { once: true }));
      await registration.update();
      return registration.waiting ? 'installed' : state;
    })()`);
    expect(await install(page)).toBe("redundant");
    fixture.setApiAvailable(false);
    await context.setOffline(true);
    await page.close();
    const oldCold = await context.newPage();
    await oldCold.goto(origin + path + note.id);
    expect(await oldCold.locator('meta[name="rainver-build-id"]').getAttribute("content")).toBe(old);
    await oldCold.locator(editor).filter({ hasText: "Before upgrade" }).waitFor().catch(async error => {
      console.error("Previous cold workbench:", await oldCold.locator("body").innerText());
      throw error;
    });
    fixture.blockAsset();
    fixture.setApiAvailable(true);
    await context.setOffline(false);
    expect(await install(oldCold)).toBe("installed");

    expect((await db.pool.query("UPDATE user_sessions SET expires_at=now()-interval '1 minute' WHERE user_id=$1 AND id=$2",
      [owner, session.account_handle])).rowCount).toBe(1);
    await context.setOffline(true);
    await oldCold.close();
    const cold = await context.newPage();
    await cold.setViewportSize({ width: 390, height: 844 });
    await cold.goto(origin + path + note.id);
    expect(await cold.locator('meta[name="rainver-build-id"]').getAttribute("content")).toBe(current);
    await cold.locator(editor).fill("Edited offline on upgraded build");
    await cold.getByText("Saved on this device · waiting to sync").waitFor();
    await context.setOffline(false);
    await cold.reload();
    await cold.locator(editor).getByText("Edited offline on upgraded build", { exact: true }).waitFor();
    await cold.getByRole("link", { name: "Sign in to resume syncing" }).waitFor();
    expect(await cold.evaluate(`(async () => {
      for (const key of await caches.keys()) for (const request of await (await caches.open(key)).keys()) {
        if (new URL(request.url).pathname.startsWith('/api/')) return false;
      }
      return true;
    })()`)).toBe(true);
    await cold.close();
  } finally {
    fixture.servePrevious();
    fixture.blockAsset();
    fixture.setApiAvailable(true);
    await context.setOffline(false);
    await page.close();
  }
}, 90_000);

it("reviews concurrent offline body and title drafts against the actual queued version after restart", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn, setApiAvailable } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "Original review title", content_json: { type: "doc", content: [
    { type: "paragraph", attrs: { blockId: "cross-tab-review" }, content: [{ type: "text", text: "Original body" }] },
  ] } });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const a = await signIn(ownerEmail, path, 1280, "cross-tab-review", "allow");
  const context = a.context();
  const editor = "[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]";
  const saved = "Saved on this device · waiting to sync";
  const reviewName = "Review recovered draft";
  try {
    await a.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(a);
    const settings = a.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");
    setApiAvailable(false);
    await context.setOffline(true);
    await a.getByText("Personal notes on this device").waitFor();
    const b = await context.newPage();
    await b.goto(origin + path);
    await b.locator(editor).focus();
    await a.locator(editor).fill("A queued body");
    await a.getByText(saved).waitFor();
    await b.locator(editor).press("End");
    await b.locator(editor).pressSequentially(" B recovered", { delay: 15 });
    await b.getByRole("button", { name: reviewName }).waitFor();
    await a.getByRole("button", { name: reviewName }).click();
    const stale = a.getByRole("dialog", { name: reviewName });
    await stale.getByText("A queued body", { exact: true }).waitFor();
    await stale.getByText("Original body B recovered", { exact: true }).waitFor();

    // The queue row is unchanged while the other editor advances its draft.
    await b.locator(editor).pressSequentially(" again", { delay: 15 });
    await b.getByText(/Your draft is saved separately/).waitFor();
    a.once("dialog", dialog => void dialog.accept());
    await stale.getByRole("button", { name: "Use recovered draft" }).click();
    await stale.getByRole("alert").getByText(/The note changed/).waitFor();
    await stale.press("Escape");
    expect(await a.locator(editor).innerText()).toBe("A queued body");

    await b.getByRole("button", { name: reviewName }).click();
    const staleRow = b.getByRole("dialog", { name: reviewName });
    await staleRow.getByText("Original body B recovered again", { exact: true }).waitFor();
    await a.locator(editor).fill("A queued body revised");
    await a.getByText(saved).waitFor();
    b.once("dialog", dialog => void dialog.accept());
    await staleRow.getByRole("button", { name: "Use recovered draft" }).click();
    await staleRow.getByRole("alert").getByText(/The note changed/).waitFor();
    await staleRow.press("Escape");

    const bTitle = b.getByRole("textbox", { name: "Note title" });
    await bTitle.focus();
    const aTitle = a.getByRole("textbox", { name: "Note title" });
    await aTitle.fill("A queued title");
    await aTitle.blur();
    await a.getByText(saved).waitFor();
    await bTitle.fill("B recovered title");
    await bTitle.blur();
    await expect.poll(() => b.getByText(/Your draft is saved separately/).count()).toBe(1);
    await b.close();
    await a.close();

    const cold = await context.newPage();
    cold.setDefaultTimeout(15_000);
    await cold.goto(origin + path);
    await cold.locator(editor).filter({ hasText: "A queued body revised" }).waitFor();
    const capture = async (name: string) => {
      if (process.env.NOTES_SHOTS) await cold.screenshot({ path: process.env.NOTES_SHOTS + "/" + name + ".png", animations: "disabled" });
    };
    if (process.env.NOTES_SHOTS) {
      for (const locale of ["en", "zh-CN"]) for (const theme of ["light", "dark"]) {
        for (const width of locale === "en" && theme === "light" ? [390, 900, 1280] : [390, 1280]) {
          await cold.setViewportSize({ width, height: 844 });
          await cold.evaluate(({ locale, theme }) => {
            localStorage.setItem("rainver:locale", locale);
            localStorage.setItem("rainver:theme", theme);
          }, { locale, theme });
          await cold.reload();
          await cold.getByRole("button", { name: locale === "en" ? reviewName : "检查恢复的草稿" }).waitFor();
          await capture(`recovery-entry-${locale}-${theme}-${width}`);
          await cold.getByRole("button", { name: locale === "en" ? reviewName : "检查恢复的草稿" }).click();
          await cold.getByRole("dialog").getByText("Original body B recovered again", { exact: true }).waitFor();
          await capture(`recovery-dialog-${locale}-${theme}-${width}`);
        }
      }
      await cold.evaluate(() => localStorage.setItem("rainver:locale", "en"));
      await cold.reload();
    }
    await cold.getByRole("button", { name: reviewName }).click();
    const review = cold.getByRole("dialog", { name: reviewName });
    await review.getByText("Current local version", { exact: true }).waitFor();
    await review.getByText("Recovered draft", { exact: true }).waitFor();
    await review.getByText("Last known cloud version", { exact: true }).waitFor();
    await review.getByText("A queued body revised", { exact: true }).waitFor();
    await review.getByText("Original body B recovered again", { exact: true }).waitFor();
    cold.once("dialog", dialog => void dialog.dismiss());
    await review.getByRole("button", { name: "Use recovered draft" }).click();
    expect(await review.count()).toBe(1);
    await review.getByRole("button", { name: "Edit merge" }).click();
    await review.locator("[contenteditable=true]").fill("A queued body revised + B recovered again");
    cold.once("dialog", dialog => void dialog.accept());
    await review.getByRole("button", { name: "Save reviewed merge" }).click();
    await review.waitFor({ state: "detached" });
    await cold.getByRole("button", { name: reviewName }).click();
    await review.getByText("A queued title", { exact: true }).first().waitFor();
    await review.getByText("B recovered title", { exact: true }).waitFor();
    cold.once("dialog", dialog => void dialog.accept());
    await review.getByRole("button", { name: "Use recovered draft" }).click();
    await review.waitFor({ state: "detached" });
    await cold.getByRole("button", { name: reviewName }).waitFor({ state: "detached" });
    setApiAvailable(true);
    await context.setOffline(false);
    await expect.poll(async () => {
      const current = await repo.getNote(person, String(note.id));
      return [current?.title, current?.plain_text];
    }, { timeout: 25_000 }).toEqual(["B recovered title", "A queued body revised + B recovered again"]);
  } finally {
    setApiAvailable(true);
    await context.close();
  }
}, 125_000);

it.each(["cloud conflict", "another body draft", "title collision"] as const)(
  "preserves unreviewed input in the same editor after %s",
  async scenario => {
    const { origin, repo, owner, otherSpace, ownerEmail, signIn, setApiAvailable } = fixture;
    const person = { userId: owner, spaceId: otherSpace };
    const document = (text: string) => ({ type: "doc", content: [{
      type: "paragraph", attrs: { blockId: "recovery-baseline" }, content: [{ type: "text", text }],
    }] });
    const note = await repo.createNote(person, { title: "Base title", content_json: document("base first") });
    const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
    const a = await signIn(ownerEmail, path, 1280, `recovery-key-${note.id}`, "allow");
    const context = a.context();
    const body = (page: typeof a) => page.locator("[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]");
    const title = (page: typeof a) => page.getByRole("textbox", { name: "Note title" });
    const reviewName = "Review recovered draft";
    const reviewButton = (page: typeof a) => page.getByRole("button", { name: reviewName });
    const retained = (page: typeof a) => page.getByText(/Your draft is saved separately/);
    const saved = (page: typeof a) => page.getByText("Saved on this device · waiting to sync");
    const open = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto(origin + path);
      await body(page).waitFor();
      return page;
    };
    const reviewDraft = async (page: typeof a) => {
      await reviewButton(page).click();
      const dialog = page.getByRole("dialog", { name: reviewName });
      await dialog.waitFor();
      return dialog;
    };
    try {
      await a.evaluate("navigator.serviceWorker.ready");
      await openOfflineSettings(a);
      const settings = a.getByRole("dialog", { name: "Offline notes" });
      await settings.getByRole("button", { name: "Trust this device" }).click();
      await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
      await settings.press("Escape");
      // Keep the conflict editor in the signed-in workbench across reconnect.
      const signedInTab = scenario === "cloud conflict" ? await open() : undefined;
      setApiAvailable(false);
      await context.setOffline(true);
      await a.getByText("Personal notes on this device").waitFor();
      const b = signedInTab ?? await open();
      const editorSection = b.locator("[data-offline-note-editor]");
      await editorSection.evaluate(element => { element.setAttribute("data-recovery-test", "mounted"); });
      let current = b;
      let oldText: string;
      let nextBody: string | undefined;

      if (scenario === "title collision") {
        await title(b).focus();
        await title(a).fill("tab A title");
        await title(a).blur();
        await saved(a).waitFor();
        await title(b).fill("tab B title");
        await title(b).blur();
        await retained(b).waitFor();
        await expect.poll(() => title(b).inputValue(), { timeout: 10_000 }).toBe("tab A title");
        await title(b).fill("next title");
        await title(b).blur();
        await saved(b).waitFor();
        oldText = "tab B title";
      } else {
        const c = scenario === "another body draft" ? await open() : undefined;
        await body(b).focus();
        if (c) await body(c).focus();
        await body(a).fill("queued body");
        await saved(a).waitFor();
        await body(b).fill(c ? "tab B own text" : "base first LAST-INPUT");
        await retained(b).waitFor();

        if (c) {
          await body(c).fill("tab C own text");
          await retained(c).waitFor();
          let dialog = await reviewDraft(b);
          const firstIsB = await dialog.getByText("tab B own text", { exact: true }).count() > 0;
          if (firstIsB) {
            await dialog.press("Escape");
            current = c;
            dialog = await reviewDraft(c);
          }
          const selected = firstIsB ? "tab B own text" : "tab C own text";
          oldText = firstIsB ? "tab C own text" : "tab B own text";
          await dialog.getByText(selected, { exact: true }).waitFor();
          current.once("dialog", confirm => void confirm.dismiss());
          await dialog.getByRole("button", { name: "Use recovered draft" }).click();
          await dialog.press("Escape");
          await body(current).press("End");
          await body(current).pressSequentially(" again", { delay: 10 });
          await retained(current).waitFor();
          oldText += " again";
          dialog = await reviewDraft(current);
          await dialog.getByText(selected, { exact: true }).waitFor();
          current.once("dialog", confirm => void confirm.accept());
          await dialog.getByRole("button", { name: "Use recovered draft" }).click();
          await dialog.waitFor({ state: "detached" });
          await body(current).filter({ hasText: selected }).waitFor();
          await body(current).press("End");
          await body(current).pressSequentially(" next", { delay: 10 });
          nextBody = selected + " next";
          await saved(current).waitFor();
        } else {
          oldText = "base first LAST-INPUT";
          await repo.updateNote(person, String(note.id), { expect_version: 1, content_json: document("cloud conflict body") });
          setApiAvailable(true);
          await context.setOffline(false);
          await b.getByRole("button", { name: "Review sync conflict" }).click({ timeout: 25_000 });
          const dialog = b.getByRole("dialog", { name: "Review sync conflict" });
          await dialog.getByText("queued body", { exact: true }).waitFor();
          await dialog.getByRole("button", { name: "Discard this operation" }).click();
          await dialog.waitFor({ state: "detached" });
          await body(b).filter({ hasText: "cloud conflict body" }).waitFor();
          await body(b).press("End");
          await body(b).pressSequentially("!", { delay: 10 });
          nextBody = "cloud conflict body!";
          await expect.poll(() => b.locator("[data-note-bar] [role=status]").textContent(), { timeout: 10_000 })
            .toMatch(/Saved (on this device|in the cloud)/);
        }
      }

      expect(await editorSection.getAttribute("data-recovery-test")).toBe("mounted");
      const remaining = await reviewDraft(current);
      await remaining.getByText(oldText, { exact: true }).waitFor();
      await remaining.press("Escape");
      for (const page of context.pages()) await page.close();
      const restarted = await open();
      const recovered = await reviewDraft(restarted);
      await recovered.getByText(oldText, { exact: true }).waitFor();
      await recovered.getByRole("button", { name: "Discard draft" }).click();
      await recovered.waitFor({ state: "detached" });
      await reviewButton(restarted).waitFor({ state: "detached" });
      setApiAvailable(true);
      await context.setOffline(false);
      await expect.poll(async () => {
        const head = await repo.getNote(person, String(note.id));
        return [head?.title, head?.plain_text];
      }, { timeout: 25_000 }).toEqual(scenario === "title collision"
        ? ["next title", "base first"] : ["Base title", nextBody]);
    } finally {
      setApiAvailable(true);
      await context.close();
    }
  }, 100_000,
);

it.each(["missing row", "read failure"] as const)("saves a redownloaded note after discarding its local queue before the directory refreshes (%s)", async result => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const document = (text: string) => ({ type: "doc", content: [{
    type: "paragraph", attrs: { blockId: "discard-baseline" }, content: [{ type: "text", text }],
  }] });
  const note = await repo.createNote(person, { title: "Discard and reopen", content_json: document("Original body") });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const a = await signIn(ownerEmail, path, 1280, `discard-queue-${note.id}`, "allow");
  const context = a.context();
  const section = "[data-offline-note-editor]";
  const editor = section + " .rich-text-editor-surface[contenteditable=true]";
  const conflict = { name: "Review sync conflict" };
  let failPush = true;
  let discarded = false;
  const redownload = Promise.withResolvers<void>();
  try {
    await a.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(a);
    const settings = a.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");
    await context.route("**/knowledge/notes/offline", async route => {
      const request = route.request().postDataJSON();
      if (request.note === note.id && request.action === "push" && failPush) {
        await route.fulfill({ status: 503, json: { detail: "Test transient push failure" } });
      } else {
        if (request.note === note.id && request.action === "read" && discarded) await redownload.promise;
        await route.continue();
      }
    });
    const b = await context.newPage();
    b.setDefaultTimeout(15_000);
    const theme = result === "missing row" ? "light" : "dark";
    await b.addInitScript(theme => localStorage.setItem("rainver:theme", theme), theme);
    await b.goto(origin + path);
    await b.locator(editor).focus();
    await context.setOffline(true);
    await a.locator(editor).fill("Discard this queued body");
    await a.getByText("Saved on this device · waiting to sync").waitFor();
    await a.locator(editor).blur();
    await b.locator(editor).fill("Discard this recovered body");
    await b.getByText(/Your draft is saved separately/).waitFor();
    await context.setOffline(false);
    await b.getByRole("button", conflict).click({ timeout: 25_000 });
    const review = b.getByRole("dialog", conflict);
    const discard = review.getByRole("button", { name: "Discard local queue" });
    await discard.waitFor();
    const capture = async (step: string) => {
      if (process.env.NOTES_SHOTS) await b.screenshot({
        path: `${process.env.NOTES_SHOTS}/discard-${theme}-${step}.png`, animations: "disabled",
      });
    };
    await capture("review");

    // Keep the signed-in editor mounted on the old directory while the other
    // tab downloads into the shared SQLite store. Only delay catalog requests
    // from this tab. The editor's own post-review get still sees the deleted row.
    await b.locator(section).evaluate((element, { id, result }) => {
      type Command = { id?: number; method?: string; key?: string };
      const browser = globalThis as unknown as EventTarget & {
        Worker: { prototype: { postMessage(this: EventTarget, message: Command, transfer: []): void } };
      };
      element.setAttribute("data-discard-test", "mounted");
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      const worker = browser.Worker.prototype;
      const send = worker.postMessage;
      const delayed: (() => void)[] = [];
      let failReviewRead = false;
      worker.postMessage = function (message) {
        if (message.method === "reviewDrafts" && message.key === id) failReviewRead = result === "read failure";
        if (message.method === "get" && message.key === "@collections") {
          delayed.push(() => send.call(this, message, []));
        } else if (failReviewRead && message.method === "get" && message.key === id) {
          failReviewRead = false;
          queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
            data: { id: message.id, error: { failure: "failed", message: "Test storage read failure" } },
          })));
        } else send.call(this, message, []);
      };
      browser.addEventListener("release-test-directory", () => {
        worker.postMessage = send;
        for (const request of delayed) request();
      }, { once: true });
    }, { id: note.id, result });
    discarded = true;
    b.once("dialog", confirm => void confirm.accept());
    await discard.click();
    await review.waitFor({ state: "detached" });
    // Inspect the gap before permitting the download or any directory refresh.
    expect(await b.locator(editor).count()).toBe(0);
    expect(await b.getByRole("textbox", { name: "Note title" }).count()).toBe(0);
    if (result === "read failure") {
      await b.getByText("Offline notes could not finish this step. Retry.").waitFor();
      await b.locator(section).getByRole("button", { name: "Retry", exact: true }).click();
    } else {
      await b.getByText("This note is unavailable on this device.").waitFor();
    }
    await capture("waiting");

    await repo.updateNote(person, String(note.id), { expect_version: 1, content_json: document("Redownloaded body") });
    failPush = false;
    redownload.resolve();
    await a.evaluate("window.dispatchEvent(new Event('online'))");
    await a.locator(editor).filter({ hasText: "Redownloaded body" }).waitFor();
    await b.evaluate("window.dispatchEvent(new Event('release-test-directory'))");
    await b.locator(editor).filter({ hasText: "Redownloaded body" }).waitFor();
    expect(await b.locator(section).getAttribute("data-discard-test")).toBe("mounted");
    await b.getByRole("button", { name: "Review recovered draft" }).waitFor({ state: "detached" });
    await capture("restored");
    await b.locator(editor).press("End");
    await b.locator(editor).pressSequentially(" and saved", { delay: 10 });
    await b.getByText("Saved on this device · waiting to sync").waitFor();
    await b.close();
    const reopened = await context.newPage();
    await reopened.goto(origin + path);
    await reopened.locator(editor).filter({ hasText: "Redownloaded body and saved" }).waitFor();
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 25_000 })
      .toBe("Redownloaded body and saved");
    expect(await reopened.getByRole("button", { name: "Review recovered draft" }).count()).toBe(0);
    expect(await reopened.getByRole("button", conflict).count()).toBe(0);
  } finally {
    redownload.resolve();
    await context.close();
  }
}, 100_000);

it("unblocks body sync after a confirmed local folder deletion and fences concurrent child edits", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn, setApiAvailable } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const parent = await repo.createNoteCollection(person, { name: "Folder removed offline" });
  const child = await repo.createNoteCollection(person, { name: "Child for local rename", parent_id: parent.id });
  const competing = await repo.createNoteCollection(person, { name: "Child for concurrent rename", parent_id: parent.id });
  const note = await repo.createNote(person, { title: "Note filed before folder deletion", plain_text: "Original filing text" });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const page = await signIn(ownerEmail, path, 1280, "folder-delete-offline", "allow");
  const context = page.context();
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  const actions = page.getByRole("button", { name: "Actions for Note filed before folder deletion", exact: true });
  const requests: { operation: string; status: number }[] = [];
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    const request = response.request();
    if (request.method() !== "POST" || (!path.includes("/actions/knowledge.collection.") && !path.endsWith("/notes/offline"))) return;
    const operation = path.endsWith("/notes/offline") ? request.postDataJSON()?.change?.kind : path.split(".").at(-1);
    if (operation) requests.push({ operation, status: response.status() });
  });
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");
    setApiAvailable(false);
    await context.setOffline(true);
    await page.getByText("Personal notes on this device").waitFor();
    await actions.click();
    await page.getByRole("menuitem", { name: "Add to personal folder" }).press("ArrowRight");
    await page.getByRole("menuitem", { name: "Folder removed offline", exact: true }).click();
    await page.getByRole("button", { name: "Folder removed offline", exact: true }).click();
    await actions.click();
    await page.getByRole("menuitem", { name: "Remove from this folder" }).click();
    await page.locator('button[aria-label="Actions for Note filed before folder deletion"]').waitFor({ state: "detached" });
    await page.locator("[data-offline-note-editor] [contenteditable=true]").fill("Body queued after folder changes");
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    await page.getByRole("button", { name: "Folder actions for Folder removed offline" }).click();
    page.once("dialog", dialog => void dialog.accept());
    await page.getByRole("menuitem", { name: "Delete folder" }).click();
    // The menu also hides the tree from the accessibility tree until it closes.
    // Wait for the actual row to disappear before reloading the offline shell.
    await page.locator("aside button").filter({ hasText: /^Folder removed offline$/ }).waitFor({ state: "detached" });
    await page.reload();
    for (const [before, after] of [[child.name, "Child renamed after promotion"], [competing.name, "Stale local rename"]]) {
      await page.getByRole("button", { name: `Folder actions for ${before}` }).press("Enter");
      await page.getByRole("menuitem", { name: "Rename folder" }).click();
      const rename = page.getByRole("dialog", { name: "Rename folder" });
      await rename.getByRole("textbox", { name: "Folder name" }).fill(after as string);
      await rename.getByRole("button", { name: "Save", exact: true }).click();
      await rename.waitFor({ state: "detached" });
      await page.locator("aside").getByRole("button", { name: after as string, exact: true }).waitFor();
      await page.reload();
    }
    await repo.updateNoteCollection(person, String(competing.id), { name: "Concurrent server rename" });
    expect((await repo.getNote(person, String(note.id)))?.plain_text).toBe("Original filing text");
    setApiAvailable(true);
    await context.setOffline(false);
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 25_000 })
      .toBe("Body queued after folder changes");
    const folders = await repo.listNoteCollections(person);
    expect(folders.some(row => row.id === parent.id), JSON.stringify(requests)).toBe(false);
    expect(requests).toContainEqual({ operation: "delete", status: 200 });
    expect(requests.filter(request => request.operation === "place" || request.operation === "remove")).toEqual([]);
    expect(folders.find(row => row.id === child.id)).toMatchObject({ name: "Child renamed after promotion", parent_id: null });
    expect(folders.find(row => row.id === competing.id)).toMatchObject({ name: "Concurrent server rename", parent_id: null });
    await openOfflineSettings(page);
    await settings.getByText("The server refused a folder change. Review the folder before retrying.").waitFor();
    await settings.getByText(/Concurrent server rename/).waitFor();
    await settings.press("Escape");

    await page.goto(origin + path);
    await page.locator("aside").getByRole("button", { name: "All notes", exact: true }).click();
    await actions.waitFor();
    setApiAvailable(false);
    await context.setOffline(true);
    await page.getByText("Personal notes on this device").waitFor();
    await actions.click();
    await page.getByRole("menuitem", { name: "Move original to trash" }).click();
    const trash = page.getByRole("dialog", { name: "Move original to trash" });
    await trash.getByRole("button", { name: "Move original to trash" }).click();
    await trash.waitFor({ state: "detached" });
    await repo.updateNote(person, String(note.id), { title: "Server title before trash review",
      expect_version: (await repo.getNote(person, String(note.id)))!.version });
    setApiAvailable(true);
    await context.setOffline(false);
    await page.getByRole("button", { name: "Review sync conflict" }).click();
    const review = page.getByRole("dialog", { name: "Review sync conflict" });
    await review.getByText("Move this note to Trash", { exact: true }).waitFor();
    await review.getByText("Server title before trash review", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Move original to trash" }).waitFor();
    if (process.env.NOTES_SHOTS) await page.screenshot({
      path: process.env.NOTES_SHOTS + "/offline-trash-conflict.png", animations: "disabled",
    });
    await review.getByRole("button", { name: "Discard this operation" }).click();
    await review.waitFor({ state: "detached" });
    expect((await repo.getNote(person, String(note.id)))?.status).toBe("active");
  } finally {
    setApiAvailable(true);
    await context.close();
  }
}, 85_000);

it.skipIf(!process.env.PWA_PREVIOUS_BUILD_DIR)("rechecks an already waiting worker after first-trust failure and page closure", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "First-trust update note", plain_text: "Available after both builds verify" });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const previous = process.env.PWA_PREVIOUS_BUILD_DIR!;
  const { build: waitingBuild, assets } = JSON.parse(await readFile(previous + "/notes-offline-assets.json", "utf8")) as {
    build: string; assets: { path: string }[];
  };
  const blocked = assets.find(asset => /sqlite\.worker/.test(asset.path))!.path;
  const page = await signIn(ownerEmail, path, 1280, "waiting-first-trust", "allow");
  const context = page.context();
  const manifestCached = (tab: typeof page, build: string) => tab.evaluate(build => {
    const browser = globalThis as unknown as ServiceWorkerPage;
    return browser.caches.open("rainver-notes-static-v1").then(cache =>
      cache.keys().then(keys => keys.some(request => request.url.endsWith("notes-offline-assets.json?build=" + build))));
  }, build);
  const openSettings = async (tab: typeof page) => {
    await openOfflineSettings(tab);
    return tab.getByRole("dialog", { name: "Offline notes" });
  };
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    const current = (await page.locator('meta[name="rainver-build-id"]').getAttribute("content"))!;
    expect(waitingBuild).not.toBe(current);
    expect(await page.evaluate("caches.has('rainver-notes-static-v1')")).toBe(false);
    // Retain one controlled tab so the waiting worker remains installed when
    // the page that enabled trust closes.
    const keeper = await context.newPage();
    await keeper.goto(origin + path);
    await keeper.evaluate("navigator.serviceWorker.ready");
    fixture.servePrevious(previous);
    fixture.blockAsset(blocked);
    await page.evaluate("(async () => (await navigator.serviceWorker.ready).update())()");
    await expect.poll(() => page.evaluate("(async () => (await navigator.serviceWorker.ready).waiting?.state)()")).toBe("installed");
    const settings = await openSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByRole("alert").getByText(/Offline notes could not finish/).waitFor();
    expect(await manifestCached(page, current)).toBe(true);
    expect(await manifestCached(page, waitingBuild)).toBe(false);
    expect(await settings.getByText("Ready for offline use").count()).toBe(0);
    expect(await page.evaluate(() =>
      Object.values(JSON.parse(localStorage.getItem("rainver:personal-notes-devices")!)).map(device =>
        (device as { ready: boolean }).ready))).toEqual([false]);
    await page.close();

    const reopened = await context.newPage();
    await reopened.goto(origin + path);
    expect(await reopened.locator('meta[name="rainver-build-id"]').getAttribute("content")).toBe(current);
    const retry = await openSettings(reopened);
    await retry.getByRole("alert").getByText(/Offline notes could not finish/).waitFor();
    expect(await retry.getByText("Ready for offline use").count()).toBe(0);
    fixture.blockAsset();
    await retry.getByRole("button", { name: "Retry", exact: true }).click();
    await retry.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    expect(await manifestCached(reopened, waitingBuild)).toBe(true);
  } finally {
    fixture.servePrevious();
    fixture.blockAsset();
    await context.close();
  }
}, 100_000);

it("says offline Notes could not start, keeps online input, and turns on after Retry", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "Startup failure", plain_text: "Downloaded after retry" });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const page = await signIn(ownerEmail, path, 1280, "startup-failure", "allow");
  const context = page.context();
  const online = page.locator(".rich-text-editor-surface[contenteditable=true]");
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  const open = () => openOfflineSettings(page);
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    await online.waitFor();
    // A file where SQLite keeps its directory refuses initialization. Space is
    // available, so the message must not send the person to free some.
    await page.evaluate("navigator.storage.getDirectory().then(root => root.getFileHandle('.rainver-notes', { create: true }))");
    // Refuse every save so the typed text exists only in this editor.
    let held = 0;
    await context.route("**/api/v1/**", route => {
      if (!route.request().postData()?.includes("Typed before retry")) return route.fallback();
      held += 1;
      return route.abort();
    });
    await online.fill("Typed before retry");
    await expect.poll(() => held, { timeout: 10_000 }).toBeGreaterThan(0);
    await open();
    await settings.getByRole("button", { name: "Trust this device" }).click();
    const alert = settings.getByRole("alert");
    await alert.getByText("Offline notes could not start in this browser. Retry. If Rainver offers an update, install it first.").waitFor();
    expect(await settings.innerText()).not.toMatch(/space on this device|TypeMismatch|Error|SQLITE|handle/i);
    for (const [locale, theme] of process.env.NOTES_SHOTS ? [["en", "light"], ["zh-CN", "dark"]] as const : []) {
      const shot = await context.newPage();
      await shot.setViewportSize({ width: 390, height: 844 });
      await shot.addInitScript(([locale, theme]) => {
        localStorage.setItem("rainver:locale", locale!);
        localStorage.setItem("rainver:theme", theme!);
      }, [locale, theme]);
      await shot.goto(origin + path);
      await openOfflineSettings(shot);
      await shot.getByRole("dialog").getByRole("alert").waitFor();
      await shot.screenshot({ path: `${process.env.NOTES_SHOTS}/startup-${locale}-${theme}.png`, animations: "disabled" });
      await shot.evaluate(() => { localStorage.setItem("rainver:locale", "en"); localStorage.removeItem("rainver:theme"); });
      await shot.close();
    }
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await alert.getByText(/could not start/).waitFor();
    expect(await online.innerText()).toBe("Typed before retry");

    await page.evaluate("navigator.storage.getDirectory().then(root => root.removeEntry('.rainver-notes'))");
    expect((await repo.getNote(person, String(note.id)))?.plain_text).toBe("Downloaded after retry");
    await context.unroute("**/api/v1/**");
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await alert.waitFor({ state: "detached" });
    await settings.press("Escape");
    // The local editor takes over and offers the online draft as a recovery.
    await page.getByRole("button", { name: "Review recovered draft" }).click();
    const review = page.getByRole("dialog", { name: "Review recovered draft" });
    await review.getByText("Typed before retry", { exact: true }).waitFor();
    page.once("dialog", dialog => void dialog.accept());
    await review.getByRole("button", { name: "Use recovered draft", exact: true }).click();
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 30_000 }).toBe("Typed before retry");
  } finally {
    await context.close();
  }
}, 90_000);

it("starts SQLite in the same worker once the space it lacked is back", async () => {
  const { origin, globalNotes, ownerEmail, signIn } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 1280, "worker-restart", "allow");
  const worker = "/assets/" + (await readdir("../apps/web/dist/assets")).find(name => name.startsWith("sqlite.worker-"));
  const ask = () => page.evaluate(`new Promise(resolve => {
    const worker = window.sqliteProbe ??= new Worker(${JSON.stringify(worker)}, { type: 'module' });
    worker.onmessage = ({ data }) => resolve(data.error?.failure ?? data.value);
    worker.postMessage({ id: 1, scope: 'probe', method: 'keys', key: '' });
  })`);
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1 });
    expect(await ask()).toBe("quota");
    expect(await ask()).toBe("quota");
    await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    expect(await ask()).toEqual([]);
  } finally {
    await page.context().close();
  }
});

it("does not blame another tab when the device filled up after keeping a draft", async () => {
  const { repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "Draft kept", plain_text: "Before the update" });
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes/${note.id}`, 390, "draft-kept", "allow");
  const context = page.context();
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(page);
    const settings = page.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await context.setOffline(true);
    await settings.getByText("Ready for offline use").waitFor();
    await settings.press("Escape");
    await page.getByRole("region", { name: "Note search results" }).getByText("Draft kept").click();
    // The recovery draft and the note are separate writes. Refuse the second.
    await page.evaluate(`{
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message) {
        if (message.method !== 'cas' || message.key !== ${JSON.stringify(note.id)}) return send.call(this, message);
        Worker.prototype.postMessage = send;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
          data: { id: message.id, error: { failure: 'quota', message: 'Offline Notes storage failed' } },
        })));
      };
    }`);
    await page.locator("[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]").fill("Kept as a draft");
    await page.getByText("The note could not be updated. Your draft is saved separately on this device. Review it before replacing the current text. Not enough space on this device.").waitFor();
    if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/draft-kept-mobile.png", animations: "disabled" });
    await page.getByRole("button", { name: "Review recovered draft" }).click();
    page.once("dialog", dialog => void dialog.accept());
    await page.getByRole("button", { name: "Use recovered draft", exact: true }).click();
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    await context.setOffline(false);
    await expect.poll(async () => (await repo.getNote(person, String(note.id)))?.plain_text, { timeout: 45_000 }).toBe("Kept as a draft");
  } finally {
    await context.close();
  }
}, 90_000);

it("reports exhausted space and keeps unsaved local input through Retry", async () => {
  const { origin, repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, { title: "Full device", plain_text: "Before the device was full" });
  const path = `/spaces/${otherSpace}/knowledge/notes/${note.id}`;
  const page = await signIn(ownerEmail, path, 1280, "full-device", "allow");
  const context = page.context();
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  const editor = page.locator("[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]");
  const open = () => openOfflineSettings(page);
  // Longer than any free page in the database, so it must extend the file.
  const input = "typed on a full device ".repeat(12_000);
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    const cdp = await context.newCDPSession(page);
    const fillDevice = async (free = 0) => {
      const { usage } = await page.evaluate("navigator.storage.estimate()") as { usage: number };
      await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: usage + free });
    };
    const alert = settings.getByRole("alert");
    const full = alert.getByText("Not enough space on this device. Free browser storage and retry.");
    // The first download can already run out, inside the service worker. Leave
    // room for the trust marker and for only part of SQLite's file pool.
    await page.evaluate(`navigator.storage.getDirectory()
      .then(root => root.getDirectoryHandle('.rainver-notes', { create: true }))
      .then(folder => folder.getDirectoryHandle('.opaque', { create: true }))
      .then(folder => folder.getFileHandle('interrupted', { create: true }))`);
    await fillDevice(100_000);
    await open();
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await full.waitFor();
    await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await alert.waitFor({ state: "detached" });
    await settings.press("Escape");
    await editor.waitFor();
    await fillDevice();
    await editor.fill(input);
    await page.getByText("This change could not be saved on this device. Keep this tab open and retry. Not enough space on this device.").waitFor();
    await editor.evaluate(element => { element.setAttribute("data-retry-check", "mounted"); });

    // A sync that has to store something new reaches the same limit.
    await repo.createNote(person, { title: "Arrives while full", plain_text: "cloud text ".repeat(20_000) });
    await page.evaluate("window.dispatchEvent(new Event('online'))");
    await open();
    await full.waitFor({ timeout: 45_000 });
    if (process.env.NOTES_SHOTS) await page.screenshot({ path: process.env.NOTES_SHOTS + "/quota-en.png", animations: "disabled" });
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await full.waitFor();
    expect(await editor.getAttribute("data-retry-check")).toBe("mounted");

    // Without a network no sync follows Retry, which still has to find out
    // whether this device can save. A new alert proves that it did.
    await context.setOffline(true);
    await alert.evaluate(element => { element.setAttribute("data-before-retry", ""); });
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await settings.locator("[role=alert]:not([data-before-retry])").getByText(/^Not enough space on this device/).waitFor();
    await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await alert.waitFor({ state: "detached" });
    await context.setOffline(false);
    await settings.press("Escape");
    expect(await editor.getAttribute("data-retry-check")).toBe("mounted");
    expect((await editor.innerText()).trim()).toBe(input.trim());
    // Nothing else changed the note, so Retry saves it without a review.
    await page.locator("[data-note-bar]").getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(async () => String((await repo.getNote(person, String(note.id)))?.plain_text).trim(), { timeout: 45_000 }).toBe(input.trim());
  } finally {
    await context.close();
  }
}, 120_000);

it("keeps a long offline note from scrolling the Notes workspace", async () => {
  const { repo, owner, otherSpace, ownerEmail, signIn } = fixture;
  const person = { userId: owner, spaceId: otherSpace };
  const note = await repo.createNote(person, {
    title: "Long offline note", visibility: "private", content_format: "prosemirror_json",
    content_json: {
      type: "doc",
      content: Array.from({ length: 30 }, (_, index) => ({
        type: "paragraph", attrs: { blockId: `long-offline-${index}` },
        content: [{ type: "text", text: `Long offline paragraph ${index + 1} stays in the note scroller and must not move the workspace.` }],
      })),
    },
  });
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes/${note.id}`, 1780, "long-offline-scroll", "allow");
  const context = page.context();
  const pane = page.locator("[data-offline-note-editor]");
  const main = page.locator("main");
  const aside = page.locator("aside").filter({ has: page.getByRole("searchbox", { name: "Search all notes" }) });
  const paragraph = pane.locator(".rich-text-editor-surface p").filter({ hasText: "Long offline paragraph 1 stays" });
  const file = pane.locator("label input[type=file]");
  const rangeOf = (target: typeof main) => target.evaluate(element => element.scrollHeight - element.clientHeight);
  const bottomOf = async (target: typeof main) => {
    const box = await target.boundingBox();
    if (!box) throw new Error("Notes layout was not measurable");
    return box.y + box.height;
  };
  const paragraphTop = () => paragraph.evaluate(element => element.getBoundingClientRect().top);
  const fileInLabel = () => file.evaluate(element => element.offsetParent === element.closest("label"));
  try {
    expect(page.viewportSize()).toEqual({ width: 1780, height: 900 });
    await page.evaluate("navigator.serviceWorker.ready");
    await openOfflineSettings(page);
    const settings = page.getByRole("dialog", { name: "Offline notes" });
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    await settings.press("Escape");
    await paragraph.waitFor();
    await pane.getByText("Long offline paragraph 30 stays", { exact: false }).waitFor();
    await pane.evaluate(element => { element.scrollTop = 0; });
    await expect.poll(() => rangeOf(pane)).toBeGreaterThan(120);
    expect(await rangeOf(main)).toBe(0);
    expect(await main.evaluate(element => element.scrollTop)).toBe(0);
    expect(await pane.evaluate(element => element.scrollTop)).toBe(0);
    const asideBottom = await bottomOf(aside);
    const paneBottom = await bottomOf(pane);
    const beforeTop = await paragraphTop();
    expect(await fileInLabel()).toBe(true);
    await page.getByRole("searchbox", { name: "Search all notes" }).hover();
    await page.mouse.wheel(0, 340);
    expect(await rangeOf(main)).toBe(0);
    expect(await main.evaluate(element => element.scrollTop)).toBe(0);
    expect(await pane.evaluate(element => element.scrollTop)).toBe(0);
    expect(await bottomOf(aside)).toBe(asideBottom);
    expect(await bottomOf(pane)).toBe(paneBottom);
    const moved = await pane.evaluate(element => {
      element.scrollTop = 160;
      return element.scrollTop;
    });
    expect(moved).toBeGreaterThan(100);
    expect(beforeTop - await paragraphTop()).toBeGreaterThan(50);
    expect(await rangeOf(main)).toBe(0);
    expect(await main.evaluate(element => element.scrollTop)).toBe(0);
    expect(await bottomOf(aside)).toBe(asideBottom);
    expect(await bottomOf(pane)).toBe(paneBottom);
    await file.focus();
    expect(await file.evaluate(element => element === element.ownerDocument.activeElement)).toBe(true);
    expect(await fileInLabel()).toBe(true);
    expect(await rangeOf(main)).toBe(0);
    expect(await main.evaluate(element => element.scrollTop)).toBe(0);
    expect(await bottomOf(aside)).toBe(asideBottom);
    expect(await bottomOf(pane)).toBe(paneBottom);
  } finally {
    await context.close();
  }
}, 90_000);
