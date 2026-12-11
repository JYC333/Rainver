import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import { readerContentFromFetchedText } from "../src/modules/sources/contentParsing.js";
import { startNotesBrowser } from "./support/notesBrowser.js";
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
  const denied = page.waitForResponse(r => r.url().endsWith("/api/v1/knowledge/notes/" + privateNote.id));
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
    await page.getByRole("textbox", { name: "Note title" }).waitFor();
    await page.getByRole("button", { name: /^Backlinks\b/ }).click();
    const projectBacklink = page.getByRole("link", { name: "Project citing note", exact: true });
    await projectBacklink.waitFor();
    expect(await projectBacklink.getAttribute("href")).toBe(`${projectNotes}/${inside.id}#note-block-project-cite`);
    expect(await page.getByRole("link", { name: "Global citing note", exact: true }).getAttribute("href"))
      .toBe(`${globalNotes}/${outside.id}#note-block-global-cite`);
    await projectBacklink.click();
    await page.waitForURL(`${origin}${projectNotes}/${inside.id}#note-block-project-cite`);
    await page.locator("p.outline-ring").filter({ hasText: "Project citing paragraph" }).waitFor();
    await page.goBack();
    await page.waitForURL(origin + projectNotes + "/" + target.id);
    await page.getByRole("button", { name: "Relations", exact: true }).click();
    const graphLink = page.getByRole("link", { name: "Project citing note", exact: true });
    await graphLink.waitFor();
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
      expect(await paragraphs.nth(0).evaluate(element => element.classList.contains("outline-ring"))).toBe(false);
      await paragraphs.nth(1).and(page.locator(".outline-ring")).waitFor();

      await page.goto(`${origin}${globalNotes}/${target.id}`);
      await page.getByRole("button", { name: /^Backlinks\b/ }).click();
      await page.getByRole("link", { name: "Global citing note", exact: true }).click();
      await page.waitForURL(`${origin}${globalNotes}/${outside.id}#note-block-global-cite`);
      await page.locator("p.outline-ring").filter({ hasText: "Global citing paragraph" }).waitFor();

      const otherSpaceRead = await page.request.get(`${origin}/api/v1/knowledge/notes/${target.id}`, {
        headers: { "x-rainver-space-id": otherSpace },
      });
      expect(otherSpaceRead.status()).toBe(404);
    } else {
      await page.keyboard.press("Escape");
      await graphLink.waitFor({ state: "detached" });
      await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1 AND space_id=$2", [inside.id, space]);
      await page.getByRole("button", { name: "Relations", exact: true }).click();
      const globalLink = page.getByRole("link", { name: "Global citing note", exact: true });
      await globalLink.waitFor();
      expect(await graphLink.count()).toBe(0);
      await globalLink.press("Enter");
      await page.waitForURL(`${origin}${globalNotes}/${outside.id}#note-block-global-cite`);
      await page.locator("p.outline-ring").filter({ hasText: "Global citing paragraph" }).waitFor();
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
  await page.locator("p.outline-ring").filter({ hasText: "Sibling citation" }).waitFor();
  await page.getByRole("button", { name: /^Links\b/ }).click();
  const outgoing = page.getByRole("link", { name: "Focused target", exact: true });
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
  await second.getByRole("button", { name: "View latest version" }).click();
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
  await reader.locator("p.outline-ring").filter({ hasText: text }).waitFor();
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
