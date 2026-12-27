import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { providersModule } from "../src/modules/providers/index.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { holdDocuments } from "../src/modules/projectWorkDocs/documentSources.js";
import { listWorkDocuments } from "../src/modules/projectWorkDocs/documents.js";
import { entryFingerprint } from "../src/modules/projectWorkDocs/jobAuthority.js";
import { ensureStructure, syncNavigation } from "../src/modules/projectWorkDocs/navigation.js";
import { openDirectory } from "../src/modules/projectWorkDocs/restructure.js";
import { mainSet } from "../src/modules/projectWorkDocs/sets.js";
import { loadWorkDocSettings, readWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { seedConversationMessages } from "./support/domainSeeds.js";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Who reads what of a Project's work documents, in the real Notes page on sample data: a directory of its own with its
 * goal, documents held to one person and their release, a record without a settled place, why records stay private and
 * what is marked confidential; as its owner sees it and as another reader of the Project does. Both languages and themes.
 */
const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
beforeAll(async () => { if (db.available) fixture = await startNotesBrowser(db, { modules: [projectWorkDocsModule, providersModule] }); });
afterAll(async () => { await fixture?.close(); });
const shots = process.env.WORK_DOCS_SHOTS;

it("shows directories, held documents, unsettled and private records, and releases or lifts only on a person's word", async () => {
  const { space, project, owner, projectNotes, ownerEmail, viewerEmail, signIn, repo, identity } = fixture;
  if (shots) await mkdir(shots, { recursive: true });
  await loadWorkDocSettings(db.pool, space, project);
  const inNotes = <T>(work: (scope: Parameters<Parameters<typeof withNoteWrites<T>>[1]>[0]) => Promise<T>) => withQueryableTransaction(db.pool, tx => withNoteWrites(tx, work));
  const { folderId } = await inNotes(async scope => ensureStructure(scope, (await readWorkDocSettings(scope.db, space, project))!));
  const paragraph = (text: string) => ({ type: "paragraph", attrs: { blockId: randomUUID() }, content: [{ type: "text", text }] });
  const heading = (text: string) => ({ type: "heading", attrs: { level: 2, blockId: randomUUID() }, content: [{ type: "text", text }] });
  await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE space_id=$1`, [space, JSON.stringify([{ number: 1, title: "需求梳理", status: "open", started_at: "2026-11-20T00:00:00.000Z" }])]);
  const document = async (slot: string, name: string, text: string) => {
    const id = String((await repo.createNote(identity, { title: `${slot}. ${name}`, collection_id: folderId, content_format: "prosemirror_json", content_json: { type: "doc", content: [heading("结论"), paragraph(text)] } })).id);
    await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at)
      SELECT space_id, $2, project_id, $3, 1, 'active', structure_version, now(), now() FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='00' AND collection_id IS NULL`, [space, id, slot]);
    return id;
  };
  const platform = await document("11", "评测：评测平台的范围与口径", "评测平台单独立项，先服务三个团队。");
  const quote = await document("12", "报价：供应商报价比较", "蓝鲸供应商每吨 4200 元，含运费。"), away = await document("14", "合同：供应商报价的合同草案", "按每吨 4200 元起草。");
  await inNotes(async scope => {
    const main = await mainSet((await readWorkDocSettings(scope.db, space, project))!);
    const doc = (await listWorkDocuments(scope.db, space, project)).find(item => item.note_id === platform)!;
    const opened = await openDirectory(scope, { spaceId: space, projectId: project, userId: owner, runId: null, source: "ai_adhoc", requestKey: null }, main,
      { name: "评测平台", goal: "建成三个团队都能用的评测平台", acceptance: "三个团队连续两周用它出评测结论", documents: [{ doc, overview: "评测平台已单独整理。" }] });
    expect(opened).not.toBeNull();
    await syncNavigation(scope, opened!, { runId: null });
    await holdDocuments(scope.db, { spaceId: space, projectId: project, noteIds: [quote, away], sources: [{ kind: "mail", owner_user_id: owner, connection_id: randomUUID() }] });
  });
  await db.pool.query(`WITH n AS (UPDATE notes SET status='deleted' WHERE object_id=$1) UPDATE space_objects SET deleted_at=now() WHERE id=$1`, [away]);
  // An earlier 00 its owner opened beside the present one, and a name a deleted document of theirs left.
  const earlier = String((await repo.createNote(identity, { title: "00. 顶层：项目索引与阅读协议", collection_id: folderId, content_format: "prosemirror_json", content_json: { type: "doc", content: [heading("定位"), paragraph("早先的总览。")] } })).id);
  await db.pool.query(`INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, status, superseded_at, structure_version, created_at, updated_at) VALUES ($1,$2,$3,'00','active',now(),'wd-structure-1',now(),now())`, [space, earlier, project]);
  await db.pool.query(`UPDATE space_objects SET visibility='space_shared' WHERE id=$1`, [earlier]);
  await db.pool.query(`INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, slot_code, owner_user_id, kind, previous_visibility, created_at) VALUES ($1,$2,$3,$4,'13',$5,'private','space_shared',now())`, [randomUUID(), space, project, randomUUID(), owner]);
  const mainline = (await db.pool.query(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0].id as string;
  const roomSession = randomUUID(), direct = randomUUID(), said = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, user_id, title, status, created_at, updated_at) VALUES ($1,$3,$4,$5,NULL,'Mainline','active',now(),now()),($2,$3,$4,NULL,$6,'供应商谈判','active',now(),now())`, [roomSession, direct, space, project, mainline, owner]);
  await seedConversationMessages(db.pool, { space, session: direct, messages: [{ id: said, role: "user", userId: owner, content: "我们的底价是每吨 3900 元，先别记下来。", createdAt: new Date().toISOString() }] });
  const insert = (summary: string, over: { id?: string; session: string; audience?: string; status?: string; restriction?: string; reason?: string; suggestion?: object }) => db.pool.query(
    `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_occurred_at, audience, owner_user_id, status, review_reason, suggestion_json, restriction, dedupe_key, created_at, updated_at)
     VALUES ($12,$1,$2,'conclusion',$3,'backfill',$4,now(),$5,$6,$7,$8,$9::jsonb,$10,$11,now(),now())`,
    [space, project, summary, over.session, over.audience ?? "private", owner, over.status ?? "pending", over.reason ?? null, over.suggestion ? JSON.stringify(over.suggestion) : null, over.restriction ?? null, randomUUID().replaceAll("-", ""), over.id ?? randomUUID()]);
  const unplaced = randomUUID(), unsaid = "首批数量定为 40 还是 60，还没有说清。";
  await insert(unsaid, { id: unplaced, session: roomSession, audience: "project", status: "unplaced", reason: "low_confidence", suggestion: { kind: "unplaced", text: unsaid, reason: "首批是 40 还是 60？", affects_next: false,
    entry_ids: [unplaced], fingerprints: { [unplaced]: entryFingerprint({ kind: "conclusion", summary: unsaid, detail: null, topic: null, audience: "project" }) } } });
  for (const restriction of ["mail_not_shared", "private_source", "confidential", "source_unresolved", "conversation_audience"]) await insert(`样例：${restriction} 的一条结论。`, { session: direct, restriction });
  const mark = randomUUID();
  await db.pool.query(`INSERT INTO project_confidential_marks (id, space_id, project_id, owner_user_id, kind, session_id, message_id, excerpt, created_at) VALUES ($1,$2,$3,$4,'excerpt',$5,$6,'底价是每吨 3900 元',now())`, [mark, space, project, owner, direct, said]);

  const words = {
    en: { unread: /The latest state could not be read/, refresh: "Refresh", actions: "Folder actions for Project docs", log: "AI organising log", directories: "Directories of their own", goal: /^Goal: 建成/, held: /Only you can read 1 of these documents/, release: "Let the Project read them", confirm: /^Let everyone in the Project read/, only: "Only you can read this", names: /deleted for good or moved out of the Project: 1/, away: /^In the trash or archived: 1/, whole: /opened in full as well: 1/, also: /also opens the directory names/, earlier: "Project summary (earlier version)",
      unplaced: "Place not settled", settle: "Settle it here", review: "Changes to confirm", mail: /Connectors → Gmail/, marks: "What you keep confidential", withheld: /Documents not listed for you: 1/, released: "Opened to the Project.", lift: /^Lift the confidential mark/, lifted: /The mark is lifted/ },
    "zh-CN": { unread: /没能读到最新状态/, refresh: "刷新", actions: "项目文档 的文件夹操作", log: "AI 整理记录", directories: "独立文档目录", goal: /^目标：建成/, held: /有 1 篇文档目前只有你能看到/, release: "允许项目成员查看", confirm: /^允许项目内所有成员查看/, only: "仅你可见", names: /有 1 篇文档已永久删除或移出项目/, away: /^另有 1 篇在回收站或归档中/, whole: /^另有 1 篇在归档或回收站中，全文也会一并开放/, also: /还会公开 1 篇已永久删除或移出项目的文档/, earlier: "项目总览（旧版）",
      unplaced: "归属待定", settle: "在此归类", review: "待确认的修改", mail: /「连接器 → Gmail」/, marks: "你标记为保密的内容", withheld: /有 1 篇文档未向你列出/, released: "已向项目成员开放。", lift: /^取消保密：/, lifted: /已取消保密/ },
  } as const;
  const page = await signIn(ownerEmail, projectNotes, 1280), reader = await signIn(viewerEmail, projectNotes, 1280);
  type Page = typeof page;
  const settle = async (view: Page, locale: string, theme: string, width: number) => {
    await view.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
    await view.setViewportSize({ width, height: 850 });
    await view.goto(fixture.origin + projectNotes);
    await view.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
  };
  const fits = async (view: Page) => {
    for (const dialog of await view.getByRole("dialog").all()) expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await view.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  };
  const shoot = async (view: Page, name: string) => { await fits(view); if (shots) await view.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
  const close = async (view: Page) => { await view.keyboard.press("Escape"); await view.getByRole("dialog").waitFor({ state: "hidden" }); };
  const views = (["zh-CN", "en"] as const).flatMap(locale => (["light", "dark"] as const).flatMap(theme => [1280, 390].map(width => ({ locale, theme, width, name: `${locale}-${theme}-${width}` }))));
  const owned = async () => { for (const { locale, theme, width, name } of views) {
    const text = words[locale];
    await settle(page, locale, theme, width);
    await page.getByText(text.held).waitFor();
    await page.getByText(text.names).waitFor();
    await page.getByText(text.away).waitFor();
    await page.getByText(text.goal).first().waitFor();
    expect(await page.getByLabel(text.only).or(page.getByText(text.only, { exact: true })).count()).toBeGreaterThan(0);
    // Nobody is asked about a record without a settled place.
    expect(await page.getByRole("button", { name: text.review }).count()).toBe(0);
    await shoot(page, `sharing-overview-${name}`);
    await page.getByRole("heading", { name: text.directories }).scrollIntoViewIfNeeded();
    await shoot(page, `sharing-directories-${name}`);
    if (width > 800) { await page.getByText(text.earlier).last().scrollIntoViewIfNeeded(); await shoot(page, `sharing-earlier-${name}`); }
    await page.getByRole("button", { name: text.release, exact: true }).click();
    await page.getByRole("dialog", { name: text.confirm }).getByText(/^12 报价/).waitFor();
    await page.getByRole("dialog", { name: text.confirm }).getByText(text.also).waitFor();
    await page.getByRole("dialog", { name: text.confirm }).getByText(text.whole).waitFor();
    await page.getByRole("dialog", { name: text.confirm }).getByText(/^14 合同/).waitFor();
    await shoot(page, `sharing-release-${name}`);
    await close(page);
    await page.getByRole("button", { name: text.actions, exact: true }).click();
    await page.getByRole("menuitem", { name: text.log, exact: true }).click();
    const log = page.getByRole("dialog", { name: text.log });
    await log.getByText(text.unplaced, { exact: true }).waitFor();
    await log.getByText(text.mail).first().waitFor();
    await shoot(page, `sharing-log-${name}`);
    await log.getByText(text.mail).first().scrollIntoViewIfNeeded();
    await shoot(page, `sharing-log-reasons-${name}`);
    await log.getByRole("heading", { name: text.marks }).scrollIntoViewIfNeeded();
    await shoot(page, `sharing-marks-${name}`);
    await log.getByRole("button", { name: text.settle, exact: true }).click();
    await page.getByRole("dialog", { name: text.review }).getByText("首批是 40 还是 60？").waitFor();
    await shoot(page, `sharing-settle-${name}`);
    await close(page);
  } };
  // Another reader: the directory, how many documents they are not shown, and nothing of what those say or are called.
  const others = async () => { for (const { locale, theme, width, name } of views) {
    const text = words[locale];
    await settle(reader, locale, theme, width);
    await reader.getByText(text.withheld).waitFor();
    await reader.getByText(text.goal).first().waitFor();
    expect(await reader.locator("body").innerText()).not.toMatch(/4200|3900|报价|底价/);
    expect(await reader.getByRole("button", { name: text.release }).count()).toBe(0);
    await shoot(reader, `sharing-reader-${name}`);
    await reader.getByRole("button", { name: text.actions, exact: true }).click();
    await reader.getByRole("menuitem", { name: text.log, exact: true }).click();
    const log = reader.getByRole("dialog", { name: text.log });
    await log.waitFor();
    expect(await log.innerText()).not.toMatch(/样例|3900|底价/);
    await close(reader);
  } };
  await Promise.all([owned(), others()]);

  // The folder of the directory says what it is for, above its own numbered documents.
  await settle(page, "zh-CN", "light", 1280);
  await page.locator('aside[aria-label="笔记整理"], aside[aria-label="Notes organization"]').first().getByText("评测平台", { exact: true }).first().click();
  await page.getByText(words["zh-CN"].goal).first().waitFor();
  await shoot(page, "sharing-directory-folder-zh-CN-light-1280");

  // More than one request holds: answered by hand here, one after the other. The way in stays off until the state is read again.
  const many = Array.from({ length: 450 }, () => randomUUID());
  for (const { locale, theme, width, name } of views) {
    const text = words[locale], sent: string[][] = [], keys: string[] = [], open: Array<() => void> = [];
    let left = many, reads = 0, slow = false, down = false;
    const held = async (answer: () => Promise<void>) => { await new Promise<void>(resolve => { open.push(resolve); }); await answer(); };
    await page.route(/\/work-docs$/, async route => {
      const answer = await route.fetch(), body = await answer.json();
      const reply = () => down ? route.fulfill({ status: 503, json: { detail: "Unavailable" } }) : route.fulfill({ response: answer, json: { ...body, held: { ...body.held, note_ids: left, restorable: [] } } });
      reads++;
      await (slow ? held(reply) : reply());
    });
    await page.route(/\/actions\/project\.work_docs\.document\.release$/, async route => {
      const ids = (route.request().postDataJSON() as { note_ids: string[] }).note_ids;
      sent.push(ids);
      keys.push(route.request().headers()["idempotency-key"]!);
      await held(async () => {
        if (sent.length === 2) { await route.fulfill({ status: 503, json: { detail: "Unavailable" } }); return; }
        left = left.filter(id => !ids.includes(id));
        await route.fulfill({ json: { status: "succeeded", data: { released: ids.length } } });
      });
    });
    await settle(page, locale, theme, width);
    const button = page.getByRole("button", { name: text.release, exact: true });
    await button.click();
    slow = true;
    const before = reads;
    await page.getByRole("dialog").getByRole("button", { name: text.release, exact: true }).dblclick();
    for (const step of [1, 2, 3]) {
      await expect.poll(() => open.length).toBe(step);
      expect(await button.isDisabled()).toBe(true);
      expect(reads).toBe(step === 3 ? before + 1 : before);
      if (step === 2) { await shoot(page, `sharing-releasing-${name}`); down = true; }
      open[step - 1]!();
    }
    await expect.poll(() => button.isDisabled()).toBe(false);
    expect(sent).toEqual([many.slice(0, 200), many.slice(200, 400)]);
    await page.getByText(/ 250 /).or(page.getByText(/: 250\./)).first().waitFor();
    // Neither the second part nor the read after it was answered: what was opened is not offered again.
    await page.getByText(text.unread).waitFor();
    await shoot(page, `sharing-released-part-${name}`);
    await button.click();
    await page.getByRole("dialog").getByText(/250/).waitFor();
    await shoot(page, `sharing-released-rest-${name}`);
    await page.getByRole("dialog").getByRole("button", { name: text.release, exact: true }).click();
    for (const step of [4, 5]) { await expect.poll(() => open.length).toBe(step); open[step - 1]!(); }
    await expect.poll(() => open.length).toBe(6);
    expect([sent[2], keys[2], sent[3]]).toEqual([sent[1], keys[1], many.slice(400)]);
    expect(new Set(keys).size).toBe(3);
    // All of it is opened, and that could not be read either: nothing is left to offer, but what is shown may be out of date.
    open[5]!();
    await button.waitFor({ state: "hidden" });
    const refresh = page.getByRole("button", { name: text.refresh, exact: true });
    await expect.poll(() => refresh.isDisabled()).toBe(false);
    expect(await page.getByText(text.unread).count()).toBe(1);
    await refresh.scrollIntoViewIfNeeded();
    await shoot(page, `sharing-released-all-${name}`);
    down = false;
    await refresh.click();
    await expect.poll(() => open.length).toBe(7);
    expect(await refresh.isDisabled()).toBe(true);
    open[6]!();
    await refresh.waitFor({ state: "hidden" });
    expect(await page.getByText(text.unread).count()).toBe(0);
    expect(await button.count()).toBe(0);
    await page.unrouteAll({ behavior: "wait" });
  }

  // The person's own word opens the document to the Project, and lifts the mark.
  await settle(page, "en", "light", 1280);
  await page.getByRole("button", { name: words.en.release, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: words.en.release, exact: true }).click();
  await page.getByText(words.en.held).waitFor({ state: "hidden" });
  expect((await db.pool.query(`SELECT visibility FROM space_objects WHERE id=$1`, [quote])).rows[0].visibility).toBe("space_shared");
  await settle(reader, "en", "light", 1280);
  await reader.getByText("报价：供应商报价比较").first().waitFor();
  expect(await reader.getByText(words.en.withheld).count()).toBe(0);
  await page.getByRole("button", { name: words.en.actions, exact: true }).click();
  await page.getByRole("menuitem", { name: words.en.log, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: words.en.lift }).click();
  await expect.poll(async () => (await db.pool.query(`SELECT lifted_at IS NOT NULL AS lifted FROM project_confidential_marks WHERE id=$1`, [mark])).rows[0].lifted).toBe(true);
  await page.getByRole("dialog").getByRole("heading", { name: words.en.marks }).waitFor({ state: "hidden" });
  await shoot(page, "sharing-lifted-en-light-1280");
}, 180_000);
