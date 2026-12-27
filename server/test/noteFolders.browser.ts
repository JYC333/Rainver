import { afterAll, beforeAll, expect, it } from "vitest";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
beforeAll(async () => { if (db.available) fixture = await startNotesBrowser(db); });
afterAll(async () => { await fixture?.close(); });

/** "Field" holds a note and "Field › Winter › Ice", each with a note of its own. */
async function shelf(name: string) {
  const { owner, otherSpace, repo } = fixture;
  const me = { userId: owner, spaceId: otherSpace };
  const folder = async (title: string, parent?: string) => String((await repo.createNoteCollection(me, { name: title, parent_id: parent })).id);
  const top = await folder(name), winter = await folder("Winter", top), ice = await folder("Ice", winter);
  const note = async (title: string, collection_id: string) => String((await repo.createNote(me, { title, visibility: "private", collection_id,
    content_json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: title + " body" }] }] } })).id);
  return { me, top, winter, ice, topNote: await note(name + " log", top), winterNote: await note(name + " frost", winter), iceNote: await note(name + " floe", ice) };
}

it("lists one level, enters folders by name, begins a home and makes a note a folder and back", async () => {
  const { origin, ownerEmail, otherSpace, signIn, repo } = fixture;
  const { me, top, winter, winterNote } = await shelf("Field");
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes`, 1440);
  const nav = page.getByRole("navigation", { name: "Notes organizer" });
  const list = page.getByRole("region", { name: "Note search results" });
  const row = (title: string) => list.getByRole("button", { name: new RegExp("^" + title) }).first();
  try {
    // The arrow opens without entering; the name enters.
    await nav.getByRole("button", { name: "Toggle folders for Field" }).click();
    await nav.getByRole("button", { name: "Winter", exact: true }).waitFor();
    expect(await nav.getByRole("button", { name: "All notes", exact: true }).getAttribute("aria-pressed")).toBe("true");
    await nav.getByRole("button", { name: "Field", exact: true }).click();
    await row("Field log").waitFor();
    expect(await row("Field frost").count()).toBe(0);
    // The folders are on the left, not a second time above the notes.
    expect(await row("Winter").isVisible()).toBe(false);

    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Include notes in subfolders" }).click();
    await row("Field floe").waitFor();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Include notes in subfolders" }).click();
    await expect.poll(() => row("Field floe").count()).toBe(0);

    // A personal folder's home needs no question, and leads back into its folder.
    await list.getByRole("button", { name: "Write something about this folder…" }).click();
    await list.getByRole("button", { name: /^Home page/ }).waitFor();
    const home = (await repo.listNoteCollections(me, true)).find(item => item.id === top)!.home_note_id as string;
    await page.waitForURL(new RegExp(home));
    await nav.getByRole("button", { name: "Winter", exact: true }).click();
    await row("Field frost").waitFor();
    expect(page.url()).toContain(home);
    await page.locator("[data-note-bar]").getByRole("button", { name: "Field", exact: true }).click();
    await row("Field log").waitFor();
    await nav.getByRole("button", { name: "Winter", exact: true }).click();
    await page.getByRole("navigation", { name: "Folder path" }).getByRole("button", { name: "Field" }).waitFor();

    await row("Field frost").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New note under this one" }).click();
    const undo = page.locator("[data-sonner-toast]").getByRole("button", { name: "Undo" });
    await undo.waitFor();
    const made = (await repo.listNoteCollections(me, true)).find(item => item.home_note_id === winterNote);
    expect(made).toMatchObject({ name: "Field frost", parent_id: winter });
    await undo.click();
    await row("Field frost").waitFor();
    await page.waitForURL(new RegExp(winterNote));
    expect((await repo.listNoteCollections(me, true)).some(item => item.home_note_id === winterNote)).toBe(false);
    expect(await page.getByRole("tab", { name: "Untitled note" }).count()).toBe(0);
    // What was written in the new note meanwhile is kept, beside the first.
    await row("Field frost").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New note under this one" }).click();
    await undo.waitFor();
    await page.waitForURL(url => !url.pathname.endsWith(winterNote));
    await page.locator(".rich-text-editor-surface[contenteditable=true]").filter({ visible: true }).pressSequentially("Kept words");
    await undo.click();
    await row("Untitled note").waitFor();
    await row("Field frost").waitFor();
    await page.goto(origin + `/spaces/${otherSpace}/knowledge/notes?place=` + encodeURIComponent(`personal::${winter}`));
    await row("Field frost").waitFor();
    expect(new URL(page.url()).search).toBe("");
  } finally { await page.close(); }
}, 60_000);

it("reads a long list on as it is scrolled, and stays where it is when it is read again", async () => {
  const { ownerEmail, otherSpace, signIn, repo } = fixture;
  const { me } = await shelf("Ledger");
  const long = String((await repo.createNoteCollection(me, { name: "Long shelf" })).id);
  for (let i = 1; i <= 130; i++) await repo.createNote(me, { title: "Entry " + i, visibility: "private", collection_id: long, content_json: { type: "doc", content: [{ type: "paragraph" }] } });
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes`, 1440);
  const list = page.getByRole("complementary", { name: "Notes", exact: true });
  const entries = list.getByRole("button", { name: /^Entry \d+/ });
  const scroller = list.getByRole("region", { name: "Note search results" });
  const toEnd = async (count: number) => {
    for (let tries = 0; tries < 40 && await entries.count() < count; tries++) {
      await scroller.evaluate(node => { (node as unknown as { scrollTop: number }).scrollTop = 1e6; });
      await page.waitForTimeout(150);
    }
    expect(await entries.count()).toBe(count);
  };
  try {
    await page.getByRole("navigation", { name: "Notes organizer" }).getByRole("button", { name: "Long shelf", exact: true }).click();
    await entries.first().waitFor();
    await page.waitForTimeout(500);
    // Not all at once: only as far as it is looked at.
    expect(await entries.count()).toBeLessThan(130);
    await toEnd(130);
    await list.getByText("130 notes", { exact: true }).waitFor();
    const top = () => scroller.evaluate(node => (node as unknown as { scrollTop: number }).scrollTop);
    const before = await top();
    expect(before).toBeGreaterThan(3000);
    await entries.last().click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Archive/ }).click();
    await list.getByText("129 notes", { exact: true }).waitFor();
    expect(await entries.count()).toBe(129);
    expect(await top()).toBeGreaterThan(before - 200);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByRole("navigation", { name: "Notes organizer" }).getByRole("button", { name: "Long shelf", exact: true }).click();
    await entries.first().waitFor();
    await toEnd(129);
  } finally { await page.close(); }
}, 60_000);

it("shows the notes in the tree instead, with a list only for what is no folder", async () => {
  const { ownerEmail, otherSpace, signIn, repo, origin } = fixture;
  const { me, top, winterNote } = await shelf("Grove");
  let leaf = "";
  for (let i = 1; i <= 34; i++) { const made = await repo.createNote(me, { title: "Leaf " + i, visibility: "private", collection_id: top, content_json: { type: "doc", content: [{ type: "paragraph" }] } }); if (i === 3) leaf = String(made.id); }
  const bare = String((await repo.createNoteCollection(me, { name: "Shelf only" })).id);
  for (const name of ["One", "Two", "Three", "Four", "Five", "Six", "Seven"]) await repo.createNoteCollection(me, { name, parent_id: bare });
  const page = await signIn(ownerEmail, `/spaces/${otherSpace}/knowledge/notes`, 1440);
  const nav = page.getByRole("navigation", { name: "Notes organizer" });
  const list = page.getByRole("complementary", { name: "Notes", exact: true });
  const grove = nav.locator("li").filter({ has: page.getByRole("button", { name: "Grove", exact: true }) });
  const named = (name: string) => nav.getByRole("button", { name, exact: true });
  try {
    await named("Shelf only").click();
    await list.getByText("No notes directly in here. Subfolders: 7.").waitFor();
    await page.setViewportSize({ width: 900, height: 900 });
    await list.getByRole("button", { name: "Subfolders: 7" }).click();
    await list.getByRole("button", { name: /^Seven/ }).first().waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + `/spaces/${otherSpace}/knowledge/notes`);
    await named("Shelf only").click();
    await list.getByRole("button", { name: /^Five/ }).first().waitFor();
    expect(await list.getByRole("button", { name: /^Six/ }).count()).toBe(0);
    await list.getByRole("button", { name: "Show all 7 folders" }).click();
    await list.getByRole("button", { name: /^Seven/ }).first().waitFor();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + `/spaces/${otherSpace}/knowledge/notes`);
    await page.getByRole("button", { name: "Show notes in the tree" }).click();
    await list.waitFor({ state: "hidden" });
    await named("Grove").click();
    await named("Grove log").waitFor();
    expect(await list.isVisible()).toBe(false);
    expect(await named("Leaf 25").count()).toBe(0);
    await nav.getByRole("button", { name: "Show more" }).click();
    await named("Leaf 25").waitFor();
    await grove.getByRole("button", { name: "Toggle folders for Winter" }).click();
    await named("Grove frost").click();
    await page.waitForURL(new RegExp(winterNote));
    // The folder it is in is the one shown now, for what is new.
    expect(await grove.getByRole("button", { name: "Winter", exact: true }).getAttribute("aria-pressed")).toBe("true");
    await named("Grove frost").click({ button: "right" });
    await page.getByRole("menuitem", { name: "New note under this one" }).click();
    await page.locator("[data-sonner-toast]").getByRole("button", { name: "Undo" }).waitFor();
    // It became a folder in the folder it was in.
    const folders = await repo.listNoteCollections(me, true);
    const made = folders.find(item => item.home_note_id === winterNote)!;
    expect(folders.find(item => item.id === made.parent_id)?.name).toBe("Winter");
    await named("Untitled note").waitFor();
    // What is no folder has the list beside the tree.
    await named("Favorites").click();
    await list.waitFor();
    await named("Grove").click();
    await list.waitFor({ state: "hidden" });
    await nav.getByRole("searchbox").fill("Grove floe");
    await list.getByRole("button", { name: /^Grove floe/ }).first().waitFor();
    // A note opened in the tree ends the search, and its folder is where the next one goes.
    await named("Leaf 3").click();
    await list.waitFor({ state: "hidden" });
    expect(await nav.getByRole("searchbox").inputValue()).toBe("");
    await nav.getByRole("button", { name: "New", exact: true }).click();
    await page.waitForURL(url => !url.pathname.endsWith(leaf));
    const fresh = new URL(page.url()).pathname.split("/").at(-1)!;
    await grove.locator(`[aria-current=true]`, { hasText: "Untitled note" }).waitFor();
    expect(fresh).not.toBe(leaf);
    // One that cannot be read says so, and Retry reads it.
    await page.route(/personal_folder=/, route => route.abort());
    await nav.getByRole("button", { name: "Toggle folders for Shelf only" }).click();
    await nav.getByText("Could not load notes.").first().waitFor();
    await page.unroute(/personal_folder=/);
    await nav.getByRole("alert").getByRole("button", { name: "Retry" }).last().click();
    await page.reload();
    await named("Grove").waitFor();
    expect(await list.isVisible()).toBe(false);
    await page.getByRole("button", { name: "Show notes in a list of their own" }).click();
    await list.waitFor();
  } finally { await page.close(); }
}, 60_000);

it("focuses on a folder until told otherwise, and goes one level at a time on a phone", async () => {
  const { origin, ownerEmail, otherSpace, signIn } = fixture;
  const { iceNote } = await shelf("Coast");
  const { topNote: outside } = await shelf("Hill");
  const base = `/spaces/${otherSpace}/knowledge/notes`;
  const page = await signIn(ownerEmail, base, 390);
  const nav = page.getByRole("navigation", { name: "Notes organizer" });
  const list = page.getByRole("region", { name: "Note search results" });
  const row = (title: string) => list.getByRole("button", { name: new RegExp("^" + title) }).first();
  try {
    await nav.getByRole("button", { name: "Coast", exact: true }).click();
    await row("Winter").click();
    await row("Ice").click();
    await row("Coast floe").click();
    await page.waitForURL(new RegExp(iceNote));
    await page.getByRole("button", { name: "Browse", exact: true }).filter({ visible: true }).first().click();
    await row("Coast floe").waitFor();
    await page.getByRole("button", { name: "Back to Winter" }).click();
    await row("Coast frost").waitFor();
    await page.getByRole("button", { name: "Back to Coast" }).click();
    await row("Coast log").waitFor();
    await page.getByRole("button", { name: "Back to folders" }).filter({ visible: true }).click();

    await page.setViewportSize({ width: 1440, height: 900 });
    await nav.getByRole("button", { name: "Coast", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Focus on this folder" }).click();
    await nav.getByRole("button", { name: "Exit focus" }).waitFor();
    expect(await nav.getByRole("button", { name: "Hill", exact: true }).count()).toBe(0);
    await nav.getByRole("searchbox", { name: "Search in Coast" }).fill("log");
    await row("Coast log").waitFor();
    expect(await row("Hill log").count()).toBe(0);
    await page.goto(origin + base + "/" + outside);
    await page.getByText("This note is outside the folder in focus.").waitFor();
    expect(await nav.getByRole("button", { name: "Hill", exact: true }).count()).toBe(0);
    await nav.getByRole("button", { name: "Exit focus" }).click();
    await nav.getByRole("button", { name: "Hill", exact: true }).waitFor();
    await page.reload();
    await nav.getByRole("button", { name: "Hill", exact: true }).waitFor();
  } finally { await page.close(); }
}, 60_000);
