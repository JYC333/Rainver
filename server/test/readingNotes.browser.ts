import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Locator, Page } from "../../apps/web/node_modules/playwright-core/index.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { filesModule } from "../src/modules/files/index.js";
import { INGEST_VERIFY_JOB, verifyIngest } from "../src/modules/files/verification.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { saveSourceReadingDocument } from "../src/modules/sources/materialProcessing/documents.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { readerContentFromFetchedText } from "../src/modules/sources/contentParsing.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { openOfflineSettings, startNotesBrowser } from "./support/notesBrowser.js";
import { part, textAnchor } from "./support/pdfAnnotations.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Reading notes in the real pages over the real API: a PDF and an article marked by one person, gathered in Notes, referred to
 * in the document's note, and that note read by somebody who cannot open the originals. Screenshots under READING_NOTES_SHOTS.
 */
const db = useTestDatabase(import.meta.filename);
const shots = process.env.READING_NOTES_SHOTS;
const article = "Hybrid recall wins on four of the five corpora we compared.", paperTitle = "Tidal pools as natural laboratories";
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>, home = "", item = "", paper = "", quote = "";
let pdfMark = "", textMark = "";

const call = async (page: Page, method: string, path: string, body?: unknown) => {
  const answer = await page.evaluate(async ({ method, path, body, space, key }) => {
    const response = await fetch(`/api/v1${path}`, { method, headers: { "content-type": "application/json", "x-rainver-space-id": space, ...(method === "GET" ? {} : { "idempotency-key": key }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  }, { method, path, body, space: fixture.space, key: randomUUID() });
  if (answer.status >= 300) throw new Error(`${path}: ${JSON.stringify(answer)}`);
  return answer.body.data ?? answer.body;
};

/** As the upload dialog does: begins, sends, waits for the check and gives the file its place. */
async function upload(page: Page, bytes: Buffer) {
  const target = { kind: "reading", project_id: null };
  const { upload_id: id } = await call(page, "POST", "/actions/file.upload.begin", { file_name: `${paperTitle}.pdf`, byte_size: bytes.length, target });
  const sent = await page.evaluate(async ({ id, data, space }) => (await fetch(`/api/v1/files/uploads/${id}`, {
    method: "PATCH", body: Uint8Array.from(atob(data), letter => letter.charCodeAt(0)),
    headers: { "tus-resumable": "1.0.0", "upload-offset": "0", "content-type": "application/offset+octet-stream", "x-rainver-space-id": space },
  })).status, { id, data: bytes.toString("base64"), space: fixture.space });
  expect(sent).toBe(204);
  const { rows: [job] } = await db.pool.query<{ id: string }>("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2", [INGEST_VERIFY_JOB, id]);
  await verifyIngest(fixture.config, await claimJobForHandler(db.pool, job!.id));
  return call(page, "POST", "/actions/file.upload.commit", { upload_id: id, target, resolution: { kind: "new_file" } });
}

/** One more article of the owner in the Space. */
async function addArticle(title: string, uri: string) {
  const { space, owner } = fixture, id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items(id,space_id,owner_user_id,visibility,access_level,item_type,title,source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
     VALUES($1,$2,$3,'private','full','external_url',$4,$5,$5,now(),now(),'metadata_only','metadata_only','{"created_by":"manual_url"}',now(),now())`, [id, space, owner, title, uri]);
  await saveSourceReadingDocument(db.pool, { spaceId: space, itemId: id, document: readerContentFromFetchedText(article, "text/plain", uri) });
  return id;
}
const marked = "four of the five corpora";
/** The same words highlighted in one of them. */
async function markArticle(id: string) {
  const { space, owner } = fixture, mark = randomUUID(), start = article.indexOf(marked);
  await db.pool.query(
    `INSERT INTO reader_annotations (id, space_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, visibility, access_level, status, anchor_state, created_by_user_id, owner_user_id, created_at, updated_at)
     VALUES ($1, $2, 'source_item', $3, 'highlight', $4, $5, 'yellow', 'private', 'full', 'active', 'verified', $6, $6, now(), now())`,
    [mark, space, id, marked, JSON.stringify({ quote_text: marked, text_range: { start, end: start + marked.length, unit: "utf16" } }), owner]);
  return mark;
}

beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "rainver-reading-notes-"));
  if (shots) await mkdir(shots, { recursive: true });
  fixture = await startNotesBrowser(db, { modules: [filesModule, artifactsModule, sourcesModule, informationCenterModule], home });
  item = await addArticle("Recall across corpora", "https://example.test/recall");
}, 60_000);
afterAll(async () => { await fixture?.close(); if (home) await rm(home, { recursive: true, force: true }); });

// The browser signs in only inside a test. The others go on from what is marked here.
it("takes a PDF and the marks in it", async () => {
  const { ownerEmail, globalNotes, signIn } = fixture;
  const { paper: sample } = await import(pathToFileURL(resolve("../apps/web/src/__tests__/pdf-annotations.fixture.mjs")).href);
  const page = await signIn(ownerEmail, globalNotes, 1440);
  const file = await upload(page, sample.bytes());
  paper = file.version_id;
  await db.pool.query("UPDATE source_items SET title = $2 WHERE id = $1", [file.use.id, paperTitle]);
  const line = sample.pages[1].lines[3];
  quote = line.text;
  const anchor = { ...textAnchor(quote), parts: [part(1, { page_box: { view: [0, 0, 612, 792], rotate: 0, user_unit: 1 }, rects: [[line.x, line.y - 2, line.to, line.y + 9]], text_range: { start: 0, end: quote.length } })] };
  const mark = (more: object) => call(page, "POST", "/reader/annotations", { document_type: "file_version", document_id: paper, ...more });
  pdfMark = (await mark({ annotation_type: "highlight", anchor, color: "green", comment: { body: "Compare with the winter counts." } })).annotation_id;
  await mark({ annotation_type: "area", color: "blue", anchor: { format: "pdf_anchor", schema_version: 1, target: "area", quote: null, text_source: null,
    parts: [part(4, { page_box: { view: [0, 0, 612, 792], rotate: 0, user_unit: 1 }, rects: [[60, 300, 280, 420]], near_offset: 0 })] } });
  textMark = await markArticle(item);
  await page.close();
}, 60_000);

const words = {
  en: { view: "Reading notes", add: "Add to note", start: "Start writing", note: "Open note", open: "Open in document", share: "Share quote", stop: "Stop sharing quote", text: "Convert to text", hidden: "A passage from a document is not shown here." },
  "zh-CN": { view: "阅读笔记", add: "添加到笔记", start: "开始写作", note: "打开笔记", open: "在文档中打开", share: "共享引文", stop: "停止共享引文", text: "转换为文本", hidden: "此处有一段文档内容，未向你显示。" },
};
async function dress(page: Page, locale: keyof typeof words, theme: string) {
  await page.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
  await page.reload();
}
const shoot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
/** With a finger every button here is large enough, also on a wide screen. */
async function touchable(page: Page, buttons: Locator) {
  const session = await page.context().newCDPSession(page), { width, height } = page.viewportSize()!;
  await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  try {
    expect(await page.evaluate(() => (globalThis as unknown as { matchMedia(query: string): { matches: boolean } }).matchMedia("(pointer: coarse)").matches)).toBe(true);
    const heights = await buttons.evaluateAll(all => all.filter(each => each.getClientRects().length).map(each => each.getBoundingClientRect().height));
    expect(heights.length).toBeGreaterThan(0);
    expect(heights.filter(each => each < 43.9)).toEqual([]);
  } finally {
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await session.detach();
  }
}
/** Nothing sticks out of the page to the side. */
const fits = async (page: Page) => expect(await page.locator("html").evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);

it.each([["en", "light", 1440], ["zh-CN", "dark", 1440], ["en", "dark", 390], ["zh-CN", "light", 390]] as const)("gathers, refers and goes back (%s, %s, %ipx)", async (locale, theme, width) => {
  const { ownerEmail, globalNotes, signIn, origin } = fixture, text = words[locale], name = (what: string) => `${what}-${locale}-${theme}-${width}`;
  const page = await signIn(ownerEmail, globalNotes, width);
  await dress(page, locale, theme);
  await page.getByRole("button", { name: text.view, exact: true }).click();
  const results = page.locator("aside").getByRole("button", { name: new RegExp(`^${paperTitle}`) });
  await results.waitFor(); await fits(page);
  await shoot(page, name("list"));
  await results.click();
  const view = page.getByRole("article", { name: paperTitle });
  await view.getByText(quote).waitFor();
  expect(await view.getByRole("listitem").count()).toBe(2);
  await fits(page); await shoot(page, name("document"));
  await touchable(page, view.locator(".reading-touch :is(button, a)"));

  // Into the note, over the toast or the button, and back from the quote to its place in the PDF.
  await view.getByRole("button", { name: text.add }).first().click();
  await page.getByRole("button", { name: text.note, exact: true }).last().click();
  await page.waitForURL(url => /\/knowledge\/notes\/[^/]+$/.test(url.pathname));
  const block = page.locator("[data-reading-excerpt]").first();
  await block.getByText(quote).waitFor(); await fits(page);
  // The note is in another Space; the documents beside it are still those of the one they were marked in.
  if (width > 768) { await results.waitFor(); expect(new URL(page.url()).pathname).toContain(fixture.otherSpace); }
  await shoot(page, name("note"));
  await touchable(page, block.getByRole("button", { name: new RegExp(`${text.share}|${text.text}`) }));
  await block.getByRole("link", { name: text.open }).click();
  await page.waitForURL(url => url.searchParams.get("annotation") === pdfMark);
  await page.getByRole("button", { name: text.add }).waitFor({ timeout: 30_000 });
  await shoot(page, name("pdf-reader"));

  // The article's own mark: selected from the link, with the same way into the note.
  await page.goto(`${origin}/spaces/${fixture.space}/library/items/${item}?view=text&annotation=${textMark}`);
  await page.getByRole("button", { name: text.add }).waitFor({ timeout: 30_000 });
  await fits(page); await shoot(page, name("text-reader"));
  await page.close();
}, 120_000);

const noteWords = {
  en: { note: "Document note", create: "Create private document note", open: "Open in Notes", browse: "Browse", none: "This document has no annotations." },
  "zh-CN": { note: "文档笔记", create: "创建私密文档笔记", open: "在 Notes 中打开", browse: "浏览", none: "这篇文档没有批注。" },
};
it.each([["en", "light", 1440], ["zh-CN", "dark", 1440], ["en", "dark", 390], ["zh-CN", "light", 390]] as const)("finds the note of a document in which nothing is marked (%s, %s, %ipx)", async (locale, theme, width) => {
  const { ownerEmail, globalNotes, signIn, origin, space, otherSpace } = fixture, text = noteWords[locale], name = (what: string) => `${what}-${locale}-${theme}-${width}`;
  const title = `Only a note, ${locale} ${width}`, only = await addArticle(title, `https://example.test/${locale}-${width}`);
  const page = await signIn(ownerEmail, globalNotes, width);
  await dress(page, locale, theme);
  // Written from the document itself.
  await page.goto(`${origin}/spaces/${space}/library/items/${only}`);
  await page.getByRole("button", { name: text.note, exact: true }).first().click();
  await page.getByRole("button", { name: text.create }).click();
  await page.getByRole("link", { name: text.open }).waitFor(); await fits(page); await shoot(page, name("note-dialog"));

  // From there it opens in the Personal Space, which lists the document too, although that is in another Space.
  const list = page.locator("aside"), line = list.getByRole("button", { name: `${text.note}${locale === "en" ? ": " : "："}${title}`, exact: true });
  await page.getByRole("link", { name: text.open }).click();
  await page.waitForURL(url => url.pathname.startsWith(`/spaces/${otherSpace}/knowledge/notes/`));
  if (width < 768) {
    await page.getByRole("button", { name: text.browse, exact: true }).click();
    await page.getByRole("button", { name: locale === "en" ? "Back to folders" : "返回文件夹", exact: true }).click();
  }
  await list.getByRole("button", { name: words[locale].view, exact: true }).click();
  await expect.poll(() => line.getAttribute("aria-current")).toBe("true");
  await fits(page); await shoot(page, name("noted-personal"));

  // And in the Space of the document.
  await page.goto(origin + globalNotes);
  await list.getByRole("button", { name: words[locale].view, exact: true }).click();
  await line.waitFor(); await fits(page); await shoot(page, name("noted-list"));
  await touchable(page, list.locator(".reading-touch button"));
  await list.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await page.getByRole("article", { name: title }).getByText(text.none).waitFor(); await shoot(page, name("noted-document"));
  if (width < 768) await page.getByRole("article", { name: title }).getByRole("button", { name: words[locale].view }).click();
  await line.click();
  await page.waitForURL(url => url.pathname.startsWith(`/spaces/${otherSpace}/knowledge/notes/`));
  await page.locator(".ProseMirror").first().waitFor();
  // The list stays with the documents of the Space and tells which note is open.
  if (width > 768) await expect.poll(() => line.getAttribute("aria-current")).toBe("true");
  await fits(page); await shoot(page, name("noted-note"));
  await page.close();
}, 90_000);

const search = {
  en: { texts: "Extract text so it can be searched", none: "Not extracted" },
  "zh-CN": { texts: "提取文字以便搜索", none: "未提取" },
};
it.each([["en", "light", 1440], ["zh-CN", "dark", 1440], ["en", "dark", 390], ["zh-CN", "light", 390]] as const)("finds a comment in the Library's search and offers the text of the PDF (%s, %s, %ipx)", async (locale, theme, width) => {
  const { ownerEmail, globalNotes, signIn, origin } = fixture, text = search[locale], name = (what: string) => `${what}-${locale}-${theme}-${width}`;
  const page = await signIn(ownerEmail, globalNotes, width);
  await dress(page, locale, theme);
  await page.goto(`${origin}/information?tab=library`);
  await page.getByRole("search").getByRole("textbox").fill("winter counts");
  await page.keyboard.press("Enter");
  const found = page.getByRole("link", { name: /winter counts/ });
  await found.waitFor();
  await page.getByRole("button", { name: text.texts }).click();
  await page.getByText(text.none, { exact: true }).waitFor();
  await fits(page); await found.scrollIntoViewIfNeeded(); await shoot(page, name("search"));
  await found.click();
  await page.waitForURL(url => url.searchParams.get("annotation") === pdfMark);
  await page.getByText("Compare with the winter counts.").first().waitFor({ timeout: 30_000 });
  await page.close();
}, 60_000);

it("finds words of the PDF itself once its text was extracted", async () => {
  const { ownerEmail, globalNotes, signIn, origin, space } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 1440);
  await dress(page, "en", "light");
  await page.goto(`${origin}/information?tab=library`);
  await page.getByRole("search").getByRole("textbox").fill(quote);
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: search.en.texts }).click();
  await page.getByLabel("Select all shown").check();
  await page.getByRole("button", { name: "Extract text (1)" }).click();
  await page.getByText("Waiting", { exact: true }).waitFor();
  const { rows: [job] } = await db.pool.query<{ id: string }>("SELECT id FROM extraction_jobs WHERE status = 'pending'");
  await new SourceExtractionWorker(db.pool, fixture.config).runPendingJob(job!.id, space);
  await page.getByText("Can be searched", { exact: true }).waitFor({ timeout: 15_000 });
  await shoot(page, "searchable-en-light-1440");
  await page.reload();
  await page.getByRole("search").getByRole("textbox").fill(quote);
  await page.keyboard.press("Enter");
  await page.getByRole("link", { name: "Read", exact: true }).first().click();
  await page.waitForURL(url => url.searchParams.get("find") === quote);
  // Reading finds it too, on both widths and in both themes.
  for (const [locale, theme, width, heading] of [["en", "light", 1440, "In the text of documents"], ["zh-CN", "dark", 390, "在文档正文中"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await dress(page, locale, theme);
    await page.goto(`${origin}/library/reading?q=${encodeURIComponent(quote)}`);
    const found = page.getByRole("region", { name: heading }).getByRole("link");
    await found.waitFor();
    await fits(page); await found.scrollIntoViewIfNeeded(); await shoot(page, `reading-search-${locale}-${theme}-${width}`);
    await found.click();
    await page.waitForURL(url => url.searchParams.get("find") === quote);
  }
  await page.close();
}, 60_000);

it("shows the quote in the editor of a trusted device while that is connected", async () => {
  const { ownerEmail, globalNotes, otherSpace, signIn, origin } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 1440, "trusted-device", "allow");
  await dress(page, "en", "light");
  const { id: note } = await call(page, "POST", `/reader/annotations/${pdfMark}/note`, {});
  await page.goto(`${origin}/spaces/${otherSpace}/knowledge/notes/${note}`);
  await page.locator("[data-reading-excerpt]").first().getByText(quote).waitFor();
  const settings = await openOfflineSettings(page);
  await settings.getByRole("button", { name: "Trust this device" }).click();
  await settings.getByText("Ready for offline use").waitFor({ timeout: 35_000 });
  await settings.press("Escape");
  const block = page.locator("[data-offline-note-editor] [data-reading-excerpt]").first();
  await block.getByText(quote).waitFor();
  await block.getByRole("link", { name: words.en.open }).waitFor();
  await shoot(page, "trusted-device-en-light-1440");
  // It is all still there when the page is opened again, now in that editor at once.
  await page.reload();
  await block.getByText(quote).waitFor();
  await page.close();
}, 90_000);

const handling = {
  en: { up: "Move up", down: "Move down", remove: "Remove from note", trust: "Trust this device", ready: "Ready for offline use" },
  "zh-CN": { up: "上移", down: "下移", remove: "从笔记中移除", trust: "信任此设备", ready: "离线已就绪" },
};
/** The note of an article, with a quote and some lines written below it, open on the page. */
async function noteWithQuote(page: Page, title: string) {
  const { otherSpace, origin } = fixture;
  const { id } = await call(page, "POST", `/reader/annotations/${await markArticle(await addArticle(title, `https://example.test/${encodeURIComponent(title)}`))}/note`, {});
  await page.goto(`${origin}/spaces/${otherSpace}/knowledge/notes/${id}`);
  const quoted = page.locator("[data-reading-excerpt]"), handle = page.locator("[data-branch-handle] button");
  await quoted.getByText(marked).waitFor();
  await page.locator(".ProseMirror > p").last().click();
  await page.keyboard.type("First thought");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- A point");
  const saved = async () => (await db.pool.query("SELECT content_json FROM notes WHERE object_id=$1", [id])).rows[0].content_json.content.map((block: { type: string }) => block.type);
  await expect.poll(saved, { timeout: 15_000 }).toEqual(["readingExcerpt", "paragraph", "bulletList", "paragraph"]);
  /** What the note has from top to bottom. */
  const order = () => page.locator(".ProseMirror > *").evaluateAll((blocks, marked) => blocks.map(block => (block.textContent ?? "").includes(marked) ? block.matches("ul") ? "quote in the list" : "quote" : block.textContent), marked);
  return { quoted, handle, saved, order };
}

it.each([["en", "light", false], ["zh-CN", "dark", true]] as const)("selects a quote, drags it, moves it and removes it (%s, %s, trusted device: %s)", async (locale, theme, device) => {
  const { ownerEmail, globalNotes, signIn } = fixture, text = handling[locale], name = (what: string) => `${what}-${locale}-${theme}-1440`;
  const page = await signIn(ownerEmail, globalNotes, 1440, device ? "moving-device" : ownerEmail, device ? "allow" : "block");
  await dress(page, locale, theme);
  const { quoted, handle, saved, order } = await noteWithQuote(page, `Moved, ${locale}`);
  if (device) {
    const settings = await openOfflineSettings(page);
    await settings.getByRole("button", { name: text.trust }).click();
    await settings.getByText(text.ready).waitFor({ timeout: 35_000 });
    await settings.press("Escape");
    await page.locator("[data-offline-note-editor] [data-reading-excerpt]").getByText(marked).waitFor();
  }
  const written = ["First thought", "A point"], first = ["quote", ...written, ""], last = [...written, "quote", ""];

  // The very first click on the page selects it, to be seen, and a key removes it.
  await page.reload();
  await quoted.getByText(marked).click();
  const framed = () => page.locator(".ProseMirror-selectednode:has([data-reading-excerpt])").evaluate(block => (globalThis as unknown as { getComputedStyle(of: unknown): { outlineStyle: string } }).getComputedStyle(block).outlineStyle);
  await expect.poll(framed).toBe("solid");
  await shoot(page, name("quote-selected"));
  await page.keyboard.press("Delete");
  await expect.poll(order).toEqual([...written, ""]);
  await page.keyboard.press("Control+z");
  await expect.poll(order).toEqual(first);

  // By its handle: down the gutter to the end, onto the words of the list, and up over the title.
  const drag = async (y: number, x?: number) => {
    await quoted.hover();
    const from = (await handle.boundingBox())!, left = from.x + from.width / 2;
    await page.mouse.move(left, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(left, from.y + 30, { steps: 3 });
    await page.mouse.move(x ?? left, y - 2, { steps: 5 });
    // The first move onto something only enters it. A real pointer goes on reporting where it is.
    await page.mouse.move(x ?? left, y);
    await page.locator(".prosemirror-dropcursor-block").waitFor();
  };
  await drag(800); await shoot(page, name("quote-dragged")); await page.mouse.up();
  await expect.poll(order).toEqual(last);
  const point = (await page.getByText("A point").boundingBox())!;
  await drag(point.y + point.height - 4, point.x + point.width - 4); await page.mouse.up();
  await expect.poll(order).toEqual(["First thought", "quote in the list", ""]);
  await drag(200); await page.mouse.up();
  await expect.poll(order).toEqual(first);
  // Given up, it stays, and the line goes.
  await drag(point.y); await page.keyboard.press("Escape"); await page.mouse.up();
  await expect.poll(() => page.locator(".prosemirror-dropcursor-block").count()).toBe(0);
  expect(await order()).toEqual(first);

  // By the menu, which stays open and in its place for the next step, while the quote moves in its frame. It is saved like that.
  await quoted.hover(); await handle.click();
  const entry = (label: string) => page.getByRole("button", { name: label, exact: true });
  expect(await entry(text.up).isDisabled()).toBe(true);
  const step = (await entry(text.down).boundingBox())!;
  for (let steps = 0; steps < 2; steps++) await page.mouse.click(step.x + step.width / 2, step.y + step.height / 2);
  await expect.poll(order).toEqual(last);
  await expect.poll(framed).toBe("solid");
  expect(await entry(text.down).isDisabled()).toBe(true);
  await shoot(page, name("quote-menu"));
  // A device may wait for its next round, half a minute later.
  await expect.poll(saved, { timeout: 45_000 }).toEqual(["paragraph", "bulletList", "readingExcerpt", "paragraph"]);
  await entry(text.remove).click();
  await expect.poll(order).toEqual([...written, ""]);
  await expect.poll(saved, { timeout: 45_000 }).toEqual(["paragraph", "bulletList", "paragraph"]);
  await page.reload();
  await page.getByText("A point").waitFor();
  expect(await quoted.count()).toBe(0);
  await page.close();
}, 180_000);

it("moves a quote and removes it with a finger", async () => {
  const { ownerEmail, globalNotes, signIn } = fixture, text = handling.en;
  const page = await signIn(ownerEmail, globalNotes, 390);
  await dress(page, "en", "dark");
  const { quoted, handle, order } = await noteWithQuote(page, "Moved by a finger");
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  const tap = async (on: Locator, x = 20, y = 14, times = 1) => {
    const box = (await on.boundingBox())!;
    for (let time = 0; time < times; time++) {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + x, y: box.y + y }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  };
  await tap(quoted, 100);
  await handle.waitFor();
  await shoot(page, "quote-tapped-en-dark-390");
  // The handle is narrow, but the room around it takes the finger too, up to the words.
  await tap(quoted, 6, 28);
  const entry = (label: string) => page.getByRole("button", { name: label, exact: true });
  await entry(text.down).waitFor();
  expect(await entry(text.down).evaluate(button => button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(43.9);
  await shoot(page, "quote-menu-en-dark-390");
  // Twice at the same place is two steps.
  await tap(entry(text.down), 20, 14, 2);
  await expect.poll(order).toEqual(["First thought", "A point", "quote", ""]);
  await shoot(page, "quote-moved-en-dark-390");
  await tap(entry(text.remove));
  await expect.poll(order).toEqual(["First thought", "A point", ""]);
  await fits(page);
  await page.close();
}, 60_000);

it("shows somebody who cannot open the originals a neutral line, until the quote is shared", async () => {
  const { viewer, viewerEmail, ownerEmail, globalNotes, otherSpace, signIn } = fixture;
  const page = await signIn(ownerEmail, globalNotes, 1440);
  await dress(page, "en", "light");
  const { id: note, note_space_id: place } = await call(page, "POST", `/reader/annotations/${pdfMark}/note`, {});
  expect(place).toBe(otherSpace);
  await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'member','active',now(),now())", [randomUUID(), otherSpace, viewer]);
  await db.pool.query("UPDATE space_objects SET visibility='space_shared', access_level='full' WHERE id=$1", [note]);
  const path = `/spaces/${otherSpace}/knowledge/notes/${note}`;
  const reader = await signIn(viewerEmail, globalNotes, 1440);
  await reader.goto(fixture.origin + path);
  await dress(reader, "en", "light");
  const answers: string[] = [];
  reader.on("response", async response => { if (response.url().includes("/api/v1/") && !response.url().includes("/events")) answers.push(await response.text().catch(() => "")); });
  await reader.reload();
  await reader.getByText(words.en.hidden).first().waitFor();
  await shoot(reader, "hidden-en-light-1440");
  expect(await reader.content()).not.toContain(quote);
  expect(answers.some(each => each.includes(quote) || each.includes(paperTitle))).toBe(false);

  await page.goto(fixture.origin + path);
  await page.locator("[data-reading-excerpt]").first().getByRole("button", { name: words.en.share }).click();
  await page.locator("[data-reading-excerpt]").first().getByRole("button", { name: words.en.stop }).waitFor();
  await shoot(page, "shared-en-light-1440");
  await reader.reload();
  await reader.getByText(quote).first().waitFor();
  expect(await reader.locator("[data-reading-excerpt]").getByRole("link").count()).toBe(0);
  await shoot(reader, "shared-reader-en-light-1440");

  // The owner may share the original, so its words may become the note's own.
  const references = await page.locator("[data-reading-excerpt]").count();
  await page.locator("[data-reading-excerpt]").first().getByRole("button", { name: words.en.text }).click();
  await expect.poll(() => page.locator("[data-reading-excerpt]").count()).toBe(references - 1);
  await expect.poll(async () => (await db.pool.query("SELECT plain_text FROM notes WHERE object_id=$1", [note])).rows[0].plain_text, { timeout: 15_000 }).toContain(quote);
  await page.close(); await reader.close();
}, 120_000);
