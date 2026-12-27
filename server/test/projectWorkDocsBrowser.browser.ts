import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Locator } from "../../apps/web/node_modules/playwright-core/index.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { providersModule } from "../src/modules/providers/index.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { blockHash } from "../src/modules/projectWorkDocs/documents.js";
import { ensureStructure } from "../src/modules/projectWorkDocs/navigation.js";
import { loadWorkDocSettings, readWorkDocSettings } from "../src/modules/projectWorkDocs/settings.js";
import { entryFingerprint } from "../src/modules/projectWorkDocs/jobAuthority.js";
import { registerProjectWorkDocsJobs } from "../src/modules/projectWorkDocs/reconcile.js";
import { loadConfig } from "../src/config.js";
import { loadRuntimeConfig } from "./support/runtimeConfig.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { registerAgentRunHandler } from "../src/modules/runs/agentRunHandler.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedRun } from "./support/domainSeeds.js";
import { landSavedChange, seedProjectRepository, seedSavedChange } from "./support/savedChangeSeeds.js";
import { SyntheticAcpHost } from "./support/syntheticAcpHost.js";
import { seedTestModelProvider } from "./support/providerTaskFixture.js";
import { startNotesBrowser } from "./support/notesBrowser.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { organiserAnswer } from "./support/workDocsAnswers.js";

/**
 * Project work documents in the real Notes page, on isolated sample data only: the empty folder and what leads on from
 * it, names and stages in the tree, the overview, the folder menu and each dialog behind it, the document menu, a
 * reader's view, a decision that met a conflict and another place, a backfill stopped and resumed, and a background
 * job that finishes while nothing is open refreshing the tree on its own. Both themes, both languages, three widths.
 */
const db = useTestDatabase(import.meta.filename);
let fixture: Awaited<ReturnType<typeof startNotesBrowser>>;
beforeAll(async () => { if (db.available) fixture = await startNotesBrowser(db, { modules: [projectWorkDocsModule, providersModule] }); });
afterAll(async () => { await fixture?.close(); });
const shots = process.env.WORK_DOCS_SHOTS;

async function expectFullLabel(control: Locator) {
  const label = control.locator("span").first();
  expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
}

it("gives each folder menu entry its own destination, follows jobs and reads well in both themes", async () => {
  const { space, project, owner, projectNotes, ownerEmail, signIn, repo, identity } = fixture;
  if (shots) await mkdir(shots, { recursive: true });
  const page = await signIn(ownerEmail, projectNotes, 1280);
  const capture = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
  const entry = page.getByRole("button", { name: "Folder actions for Project docs", exact: true });
  const summaryName = { en: "Project summary", "zh-CN": "项目总览" } as const;
  for (const locale of ["zh-CN", "en"]) {
    for (const theme of ["dark", "light"]) {
      await page.evaluate(([locale, theme]) => {
        localStorage.setItem("rainver:locale", locale!);
        localStorage.setItem("rainver:theme", theme!);
      }, [locale, theme]);
      await page.reload();
      for (const width of [390, 900, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await page.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
        await page.getByText(locale === "en" ? "No Project documents yet" : "还没有项目文档").waitFor();
        expect(await page.getByRole("dialog").count()).toBe(0);
        await capture(`empty-${locale}-${theme}-${width}`);
      }
    }
  }
  // What the empty folder says while organising can run, is off, or has an Agent out of reach: whether the documents
  // come by themselves, and creating them now only while it is on.
  await loadWorkDocSettings(db.pool, space, project);
  const ready = randomUUID();
  await db.pool.query(`INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
    VALUES ($1,$2,$3,'Ready API','anthropic','https://api.example.invalid','ready-1',true,'{}','{}',now(),now())`, [ready, space, owner]);
  await db.pool.query(`INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`, [randomUUID(), ready, space, owner]);
  const missingAgent = randomUUID();
  for (const [name, setting, en, zh, offered] of [
    ["ready", `consolidation_provider_id='${ready}'`, /AI organises it and sets up the documents the first time/, /首次整理时会建好文档，不用手动创建/, true],
    ["off", "enabled=false", /is off\. When it is on, AI records what matters/, /自动整理已关闭。开启后，AI 会记录/, false],
    ["agent", `enabled=true, consolidation_provider_id=NULL, executor='agent', executor_agent_id='${missingAgent}', executor_profile_id='${missingAgent}'`, /cannot organise for you now \(Unavailable\)/, /所选 Agent 现在不能为你整理（不可用）/, true],
  ] as const) {
    await db.pool.query(`UPDATE project_work_doc_settings SET ${setting} WHERE space_id=$1`, [space]);
    for (const locale of ["zh-CN", "en"]) for (const theme of ["dark", "light"]) {
      await page.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
      await page.reload();
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await page.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
        await page.getByText(locale === "en" ? en : zh).waitFor();
        expect(await page.getByRole("button", { name: locale === "en" ? "Create documents now" : "立即创建文档", exact: true }).count()).toBe(offered ? 1 : 0);
        expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
        await capture(`empty-${name}-${locale}-${theme}-${width}`);
      }
    }
  }
  await db.pool.query(`UPDATE project_work_doc_settings SET executor='api', executor_agent_id=NULL, executor_profile_id=NULL WHERE space_id=$1`, [space]);
  await page.reload();
  await page.getByRole("button", { name: /^Project docs AI/ }).click();
  await page.getByText(/No model is chosen for organising yet/).waitFor();
  expect((await repo.myNotesOrganizer(owner)).folders.some(row => row.work_docs)).toBe(false);
  expect(await page.getByRole("button", { name: "Create documents now" }).count()).toBe(1);
  await page.getByRole("button", { name: "Create documents now" }).click();
  await page.getByRole("heading", { name: summaryName.en }).waitFor();
  expect(await page.getByRole("dialog").count()).toBe(0);
  await capture("created-en-light");
  await page.locator('aside[aria-label="Notes organization"]').getByText(summaryName.en).waitFor();
  // The tree lists the work documents in reading order, by what they are for.
  const treeOrder = async () => {
    const titles = [summaryName.en, "Background", "Scope and boundaries", "Retrospective"];
    const tops = await Promise.all(titles.map(async title => (await page.locator('aside[aria-label="Notes organization"]').getByText(title, { exact: true }).first().boundingBox())?.y ?? Number.NaN));
    expect(tops.every((y, i) => i === 0 || y > tops[i - 1]!), JSON.stringify(tops)).toBe(true);
  };
  await treeOrder();

  // Sample review items and a running organisation.
  const folder = (await db.pool.query(`SELECT folder_id FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0].folder_id as string;
  const top = (await db.pool.query(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='00'`, [space])).rows[0].note_id as string;
  const session = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Sample','active',now(),now())`, [session, space, project, owner]);
  // A Project item backfilled from the mainline conversation (every Project reader reads it), with the lineage its
  // suggestion records; and a private item from the owner's own direct chat.
  const mainline = (await db.pool.query(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0].id as string;
  const roomSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Mainline','active',now(),now())`, [roomSession, space, project, mainline]);
  const insertEntry = (values: { id?: string; kind: string; summary: string; audience: string; status: string; reason?: string; suggestion?: object; sourceKind: string; sessionId: string }) => db.pool.query(
    `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_occurred_at, audience, owner_user_id, status, review_reason, suggestion_json, dedupe_key, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9,$10,$11,$12::jsonb,$13,now(),now())`,
    [values.id ?? randomUUID(), space, project, values.kind, values.summary, values.sourceKind, values.sessionId, values.audience, owner, values.status, values.reason ?? null, values.suggestion ? JSON.stringify(values.suggestion) : null, randomUUID().replaceAll("-", "")],
  );
  // Where work stands, with a paragraph a person wrote that a suggestion would change.
  const original = "Next: roll out to 20%, once the launch check is green.", passage = randomUUID();
  const setPassage = async (text: string) => {
    const content = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [top])).rows[0].content_json as { content: Array<Record<string, unknown>> };
    const block = { type: "paragraph", attrs: { blockId: passage }, content: [{ type: "text", text }] };
    const at = content.content.findIndex(item => (item.attrs as { blockId?: string } | undefined)?.blockId === passage);
    const blocks = at < 0 ? [...content.content, block] : content.content.map((item, i) => i === at ? block : item);
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [top, JSON.stringify({ ...content, content: blocks })]);
    return blockHash(block);
  };
  const passageHash = await setPassage(original);
  const reviewed = randomUUID(), reviewedSummary = "Next step changed: roll out to 5% before the full launch.";
  await insertEntry({ id: reviewed, kind: "continuation", summary: reviewedSummary, audience: "project", status: "needs_review", reason: "low_confidence", sourceKind: "backfill", sessionId: roomSession,
    suggestion: { note_id: top, text: "Next: roll out to 5%, then to everyone.", reason: "The conversation settled on 5%, but the document says 20%. Which one holds?", section: "当前接续点", block_hashes: { [passage]: passageHash },
      entry_ids: [reviewed], fingerprints: { [reviewed]: entryFingerprint({ kind: "continuation", summary: reviewedSummary, detail: null, topic: null, audience: "project" }) } } });
  await insertEntry({ kind: "decision", summary: "Keep the experiment results private for now.", audience: "private", status: "pending", sourceKind: "conversation", sessionId: session });
  // A document of the open group, one closed group, a required document someone deleted, and an earlier failure.
  const recall = "20. 检索：召回与排序方案总览", recallName = "检索：召回与排序方案总览", recallNumbered = `20 ${recallName}`;
  const detail = String((await repo.createNote(identity, { title: recall, collection_id: folder, content_format: "prosemirror_json", content_json: { type: "doc", content: [] } })).id);
  await db.pool.query(
    `INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at)
     SELECT space_id, $2, project_id, '20', 2, 'active', structure_version, now(), now() FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='00'`, [space, detail]);
  await db.pool.query(`UPDATE project_work_doc_settings SET groups_json=$2::jsonb WHERE space_id=$1`,
    [space, JSON.stringify([{ number: 1, title: "需求梳理", status: "closed" }, { number: 2, title: "检索方案", status: "open", started_at: "2026-11-20T00:00:00.000Z" }])]);
  await db.pool.query(`UPDATE notes SET status='deleted' WHERE space_id=$1 AND object_id=(SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='90')`, [space]);
  const job = randomUUID();
  const insertJob = (id: string, status: string, error: string | null, age: string) => db.pool.query(
    `INSERT INTO project_work_doc_jobs (id, space_id, project_id, kind, status, requested_by_user_id, trigger, entry_count, error_code, created_at) VALUES ($1,$2,$3,'consolidate',$4,$5,'manual',1,$6,now()-$7::interval)`,
    [id, space, project, status, owner, error, age]);
  await insertJob(randomUUID(), "failed", "provider_error", "1 hour");
  await insertJob(job, "running", null, "0");

  // Without a model: the menu says so, and both dialogs explain it on their own terms.
  await page.reload();
  await entry.click();
  const organise = page.getByRole("menuitem", { name: /Organise now/ });
  expect(await organise.getAttribute("aria-disabled")).toBe("true");
  await capture("menu-no-model-en-light-1280");
  await page.getByRole("menuitem", { name: "Backfill history" }).click();
  await page.getByRole("dialog", { name: "Backfill history" }).getByText(/another provider is never used instead/).waitFor();
  await capture("backfill-no-model-en-light-1280");
  await page.getByRole("button", { name: "Open settings" }).click();
  const settings = page.getByRole("dialog", { name: "Automatic organisation settings" });
  await settings.getByRole("switch").waitFor();
  const source = settings.getByRole("button", { name: "Model provider", exact: true });
  await expectFullLabel(source);
  expect(await source.innerText()).toContain("Space");
  await capture("settings-no-model-en-light-1280");
  await page.setViewportSize({ width: 390, height: 850 });
  await expectFullLabel(source);
  await capture("settings-no-model-en-light-390");
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });

  // The organisation finishes with nothing open: a new document appears in the tree without a reload.
  const later = "Meeting notes filed later";
  await page.locator('aside[aria-label="Notes organization"]').getByText(recallName).waitFor();
  await repo.createNote(identity, { title: later, collection_id: folder, content_format: "prosemirror_json", content_json: { type: "doc", content: [] } });
  expect(await page.getByText(later).count()).toBe(0);
  await db.pool.query(`UPDATE project_work_doc_jobs SET status='succeeded', finished_at=now() WHERE id=$1`, [job]);
  await page.getByText(later).first().waitFor({ timeout: 15_000 });

  const provider = await seedTestModelProvider(db.pool, { space, owner });
  const providerName = "Research team document organisation and project review provider";
  await db.pool.query(`UPDATE model_providers SET name=$2 WHERE id=$1`, [provider, providerName]);
  await page.reload();
  await entry.click();
  await page.getByRole("menuitem", { name: "Automatic organisation settings" }).click();
  await source.click();
  await settings.getByRole("option", { name: providerName }).click();
  await source.getByText(providerName, { exact: true }).waitFor();
  await expectFullLabel(source);
  expect(await settings.getByRole("button", { name: "Model", exact: true }).isEnabled()).toBe(true);
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });

  // Progress is looked up: a Task under way, one change waiting to be merged, and one merged since the continuation
  // point was written beside it.
  await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, description, status, task_type, visibility, created_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,'Choose the evaluation set for the ranking model','','in_progress','general','space_shared',$4,now(),now())`, [randomUUID(), space, project, owner]);
  const repository = await seedProjectRepository(db.pool, { space, project });
  const changed = async (title: string) => {
    const conversation = randomUUID(), run = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [conversation, space, project, owner, title]);
    await seedRun(db.pool, { id: run, space, owner, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private', status='succeeded', ended_at=now() WHERE id=$1`, [run, project, conversation, owner]);
    return { run, change: await seedSavedChange(db.pool, { space, project, ...repository, run, session: conversation }) };
  };
  await changed("Ranking model comparison");
  const landed = await changed("Recall rewrite"), overtaken = randomUUID(), recorded = randomUUID(), overtakenText = "The recall rewrite is done and waiting to be merged; then compare ranking models.";
  await insertEntry({ id: recorded, kind: "continuation", summary: overtakenText, audience: "project", status: "applied", sourceKind: "conversation", sessionId: roomSession });
  await db.pool.query(`UPDATE project_work_doc_entries SET source_run_id=$2, applied_note_id=$3, created_at=now()-interval '1 hour' WHERE id=$1`, [recorded, landed.run, top]);
  const written = { type: "paragraph", attrs: { blockId: overtaken }, content: [{ type: "text", text: overtakenText }] };
  const position = (await db.pool.query(`SELECT content_json FROM notes WHERE object_id=$1`, [top])).rows[0].content_json as { content: Array<{ attrs?: { blockId?: string } }> };
  await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [top, JSON.stringify({ ...position, content: position.content.flatMap(block => block.attrs?.blockId === passage ? [written, block] : [block]) })]);
  await db.pool.query(`UPDATE project_work_doc_documents SET system_blocks_json=system_blocks_json || $2::jsonb WHERE note_id=$1`, [top, JSON.stringify({ [overtaken]: { hash: blockHash(written), entry_ids: [recorded] } })]);
  await landSavedChange(db.pool, { change: landed.change, user: owner });

  const words = {
    en: { actions: "Folder actions for Project docs", review: "Changes to confirm", entries: "AI organising log", backfill: "Backfill history", settings: "Automatic organisation settings",
      menu: ["Changes to confirm (1)", "AI organising log", "Organise now", "Backfill history", "Export Markdown", "Automatic organisation settings"],
      doc: `Actions for ${recallNumbered}`, stage: "Current stage: 检索方案", missing: "Missing documents: 90 Retrospective. What is in the trash comes back with its content; what was permanently deleted can only be created again. If you do nothing, the next organisation does this.", proposed: /^Proposed wording/, title: summaryName.en },
    "zh-CN": { actions: "项目文档 的文件夹操作", review: "待确认的修改", entries: "AI 整理记录", backfill: "补录历史", settings: "自动整理设置",
      menu: ["待确认的修改（1）", "AI 整理记录", "立即整理", "补录历史", "导出 Markdown", "自动整理设置"],
      doc: `${recallNumbered} 的操作`, stage: "当前阶段：检索方案", missing: "缺少文档：90 项目复盘。回收站里的可连同内容找回，已永久删除的只能重新创建；不处理的话，下次整理时也会自动处理。", proposed: /^建议改为/, title: summaryName["zh-CN"] },
  } as const;
  /** One language in its own signed-in browser context, so both run side by side. */
  const inspect = async (locale: keyof typeof words, opened: string) => {
    const text = words[locale];
    const view = await signIn(ownerEmail, projectNotes, 1280, `matrix-${locale}`);
    const shoot = async (name: string) => { if (shots) await view.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
    const dialog = view.getByRole("dialog");
    const close = async () => { await view.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); };
    for (const theme of ["light", "dark"]) {
      await view.evaluate(([locale, theme]) => {
        localStorage.setItem("rainver:locale", locale!);
        localStorage.setItem("rainver:theme", theme!);
      }, [locale, theme]);
      await view.goto(fixture.origin + projectNotes);
      for (const width of [1280, 900, 390]) {
        await view.setViewportSize({ width, height: 850 });
        const suffix = `${locale}-${theme}-${width}`;
        const actions = view.getByRole("button", { name: text.actions, exact: true });
        await view.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
        await view.getByRole("heading", { name: text.title }).waitFor();
        // Where work stands and what is asked come first, in words: no title as stored, no reading rule, no error code.
        const missing = view.getByText(text.missing, { exact: true });
        const progress = view.getByTestId("work-docs-progress");
        await progress.getByRole("link", { name: "Choose the evaluation set for the ranking model" }).waitFor();
        expect(await progress.getByText(locale === "en" ? "Saved privately, not merged" : "已私下保存，未合入").count()).toBe(1);
        expect(await view.getByText(locale === "en" ? /may be out of date: the change it speaks of was merged into dev/ : /这段可能已过时：它所说的改动已在 .* 合入 dev/).count()).toBe(1);
        expect(await progress.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await missing.waitFor();
        expect(await missing.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await view.getByText(text.stage).waitFor();
        await view.getByText(original).waitFor();
        expect(await view.locator("[data-notes-workspace]").innerText()).not.toMatch(/\b(00|01|02|20|90)\. |阅读协议|provider_error/);
        await view.getByRole("link", { name: `00 ${text.title}` }).waitFor();
        await shoot(`folder-${suffix}`);
        await missing.scrollIntoViewIfNeeded();
        await shoot(`missing-${suffix}`);
        await actions.click();
        const items = view.getByRole("menuitem");
        await items.first().waitFor();
        expect((await items.allTextContents()).slice(0, 6).map(value => value.trim())).toEqual(text.menu);
        await shoot(`menu-${suffix}`);
        await view.keyboard.press("Escape");
        await view.getByRole("menu").waitFor({ state: "hidden" });
        await view.getByRole("button", { name: text.menu[0], exact: true }).click();
        await view.getByRole("dialog", { name: text.review }).getByText(reviewedSummary).waitFor();
        await dialog.getByTestId("work-docs-current-text").getByText(original).waitFor();
        await dialog.getByLabel(text.proposed).waitFor();
        expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await dialog.getByTestId("work-docs-outcome").getByText(`00 ${text.title}`).waitFor();
        await shoot(`review-${suffix}`);
        await close();
        for (const name of ["entries", "backfill", "settings"] as const) {
          await actions.click();
          await view.getByRole("menuitem", { name: text[name], exact: true }).click();
          await view.getByRole("dialog", { name: text[name] }).waitFor();
          expect(await dialog.getByRole("tab").count()).toBe(0);
          expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          await shoot(`${name}-${suffix}`);
          if (name === "settings") {
            const providerButton = dialog.getByRole("button", { name: locale === "en" ? "Model provider" : "模型服务商", exact: true });
            await expectFullLabel(providerButton);
            await providerButton.click();
            const policy = dialog.getByRole("option").first();
            await expectFullLabel(policy);
            await shoot(`providers-${suffix}`);
            await policy.press("Escape");
          }
          await close();
        }
        await view.getByRole("button", { name: text.doc, exact: true }).click();
        await view.getByRole("menuitem").waitFor();
        await shoot(`document-menu-${suffix}`);
        await view.keyboard.press("Escape");
        await view.getByRole("menu").waitFor({ state: "hidden" });
        expect(await view.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
        await view.getByRole("heading", { name: opened }).click();
        await view.waitForURL(url => url.pathname.startsWith(projectNotes + "/"));
        await view.locator(".note-title").first().waitFor();
        await shoot(`editor-${suffix}`);
        await view.goBack();
      }
      await view.setViewportSize({ width: 1280, height: 850 });
      await view.goto(fixture.origin + fixture.globalNotes);
      await view.getByRole("button", { name: "Notes acceptance project", exact: true }).click();
      await view.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).filter({ visible: true }).first().click();
      // The recent notes panel can already show 00 while the selected folder is still loading.
      await view.getByRole("region", { name: /^(Note search results|笔记搜索结果)$/ })
        .getByText("00. 顶层：项目索引与阅读协议", { exact: true }).waitFor();
      await shoot(`global-${locale}-${theme}`);
    }
    await view.close();
  };
  // Different notes: two sessions with the same one open would meet each other's autosave as a conflict.
  await Promise.all([inspect("zh-CN", summaryName["zh-CN"]), inspect("en", "Background")]);

  // A Project reader: the log, export and a read-only setting; nothing to decide or deprecate.
  const reader = await signIn(fixture.viewerEmail, projectNotes, 1280);
  await reader.getByRole("button", { name: words.en.actions, exact: true }).click();
  await reader.getByRole("menuitem").first().waitFor();
  expect((await reader.getByRole("menuitem").allTextContents()).slice(0, 3).map(value => value.trim())).toEqual(["AI organising log", "Export Markdown", "Automatic organisation settings"]);
  if (shots) await reader.screenshot({ path: `${shots}/reader-menu-en-1280.png`, animations: "disabled" });
  await reader.keyboard.press("Escape");
  expect(await reader.getByRole("button", { name: /^(Review and decide|Changes to confirm)/ }).count()).toBe(0);
  await reader.close();

  // One very long paragraph takes a bounded part of the overview, which says where the full text is.
  await setPassage(`${Array.from({ length: 120 }, (_, n) => `第${n + 1}步已经完成并核对过结果。`).join("")}下一步：灰度到 5%。`);
  for (const [locale, theme, width] of [["zh-CN", "light", 1280], ["zh-CN", "dark", 390], ["en", "dark", 1280], ["en", "light", 390]] as const) {
    await page.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
    await page.setViewportSize({ width, height: 850 });
    await page.goto(fixture.origin + projectNotes);
    await page.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
    expect((await page.getByText(/下一步：灰度到 5%。$/).innerText()).length).toBeLessThanOrEqual(1200);
    const more = page.getByText(locale === "en" ? /only the latest part is shown; the full text is in 00 Project summary$/ : /仅显示最近部分，完整内容见 00 项目总览$/);
    await more.scrollIntoViewIfNeeded();
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await capture(`long-position-${locale}-${theme}-${width}`);
  }
  await setPassage(original);

  // The actions do their work: decide, and deprecate from the tree's document menu.
  // With several waiting, the log opens the second one alone; settled, it leaves the other for the person to choose.
  const second = "Rank by recency only after the recall set is fixed.";
  await insertEntry({ kind: "decision", summary: second, audience: "project", status: "needs_review", reason: "low_confidence", sourceKind: "backfill", sessionId: roomSession });
  await db.pool.query(`UPDATE project_work_doc_entries SET created_at=now()-interval '1 day' WHERE summary=$1`, [second]);
  for (const [locale, theme, width] of [["zh-CN", "dark", 390], ["zh-CN", "light", 1280], ["en", "dark", 1280], ["en", "light", 390], ["en", "light", 1280]] as const) {
    const text = words[locale];
    await page.evaluate(([locale, theme]) => {
      localStorage.setItem("rainver:locale", locale!);
      localStorage.setItem("rainver:theme", theme!);
    }, [locale, theme]);
    await page.setViewportSize({ width, height: 850 });
    await page.goto(fixture.origin + projectNotes);
    await page.getByRole("button", { name: text.actions, exact: true }).click();
    await page.getByRole("menuitem", { name: text.entries, exact: true }).click();
    const rows = page.getByRole("dialog", { name: text.entries }).getByRole("listitem");
    await rows.filter({ hasText: second }).getByRole("button", { name: locale === "en" ? "Go confirm" : "去确认" }).click();
    const review = page.getByRole("dialog", { name: text.review });
    await review.getByText(second).first().waitFor();
    expect(await review.getByRole("listitem").count()).toBe(1);
    expect(await review.getByRole("listitem").evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await capture(`review-one-${locale}-${theme}-${width}`);
  }
  await page.getByRole("button", { name: "Don’t use", exact: true }).click();
  await page.getByRole("dialog").getByText("Not used. The documents did not change.", { exact: true }).waitFor();
  expect(await page.getByRole("button", { name: "Don’t use", exact: true }).count()).toBe(0);
  await capture("review-one-settled-en-light-1280");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Changes to confirm (1)", exact: true }).click();
  await page.getByRole("dialog").getByText(reviewedSummary).waitFor();
  await page.getByRole("button", { name: "Don’t use", exact: true }).click();
  await page.getByText("Nothing is waiting for confirmation.").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  expect(await page.getByRole("button", { name: /^Changes to confirm/ }).count()).toBe(0);
  const tree = page.locator('aside[aria-label="Notes organization"]');
  await tree.getByText(recallName).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Deprecate" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Deprecate", exact: true }).click();
  // It is folded away under what no longer holds, still under its own name, with the number it has now.
  await tree.getByRole("button", { name: "No longer valid", expanded: false }).click();
  await tree.getByRole("button", { name: `95 ${recallName}`, exact: true }).waitFor();
  expect((await db.pool.query(`SELECT status, slot_code FROM project_work_doc_documents WHERE note_id=$1`, [detail])).rows).toEqual([{ status: "deprecated", slot_code: "95" }]);
  await capture("after-actions-en-light");

  // A decision whose passage a person changes meanwhile: nothing is written, the words typed stay, and it can go elsewhere.
  const texts = {
    en: { decide: "Review and decide", replace: "Replace the original", conflict: /Nothing was written: the passage/, changed: /has been changed since/, where: "Where it goes", create: "Another new document…", title: "Document name", stage: "Stage", closed: "需求梳理", confirm: "Confirm and write", open: "Open document",
      backfill: "Backfill history", actions: "Folder actions for Project docs", stop: "Stop", resume: "Go on", running: "Running", stopped: "Stopped", paused: /Another account, model or payer/, current: "Go on with current settings" },
    "zh-CN": { decide: "查看并决定", replace: "替换原文", conflict: /没有写入：建议针对的内容/, changed: /原文后来又被改过/, where: "写入位置", create: "新建另一篇文档…", title: "文档名称", stage: "所属阶段", closed: "需求梳理", confirm: "确认写入", open: "打开文档",
      backfill: "补录历史", actions: "项目文档 的文件夹操作", stop: "停止", resume: "继续", running: "进行中", stopped: "已停止", paused: /账号、模型或计费方与发起补录时不同/, current: "用当前设置继续" },
  } as const;
  const dialog = page.getByRole("dialog");
  const settle = async (locale: keyof typeof texts, theme: string, width: number) => {
    await page.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
    await page.setViewportSize({ width, height: 850 });
    await page.goto(fixture.origin + projectNotes);
    await page.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
  };
  const fits = async () => {
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  };
  const cases = [["zh-CN", "light", 1280], ["zh-CN", "dark", 390], ["en", "dark", 900], ["en", "light", 390]] as const;
  for (const [index, [locale, theme, width]] of cases.entries()) {
    const text = texts[locale], name = `${locale}-${theme}-${width}`;
    const id = randomUUID(), other = randomUUID(), about = `Rollout share, asked in round ${index}.`, again = `The same point once more in round ${index}.`;
    const hash = await setPassage(`Round ${index}: roll out to 20%.`);
    const suggestion = { id: randomUUID(), note_id: top, text: `Round ${index}: roll out to 5%.`, reason: `Round ${index}: 5% or 20%?`, section: "当前接续点", block_hashes: { [passage]: hash }, entry_ids: [id, other],
      fingerprints: Object.fromEntries([[id, about], [other, again]].map(([key, summary]) => [key, entryFingerprint({ kind: "continuation", summary: summary!, detail: null, topic: null, audience: "project" })])) };
    for (const [key, summary] of [[id, about], [other, again]] as const) await insertEntry({ id: key, kind: "continuation", summary, audience: "project", status: "needs_review", reason: "low_confidence", sourceKind: "backfill", sessionId: roomSession, suggestion });
    await settle(locale, theme, width);
    // Two records, one decision.
    expect(await page.getByRole("button", { name: text.decide, exact: true }).count()).toBe(1);
    await capture(`decision-overview-${name}`);
    await page.getByRole("button", { name: text.decide, exact: true }).click();
    await dialog.getByTestId("work-docs-current-text").getByText(`Round ${index}: roll out to 20%.`).waitFor();
    await dialog.getByRole("textbox").fill(`Round ${index}: my own wording.`);
    await fits();
    await capture(`decision-compare-${name}`);
    await setPassage(`Round ${index}: a person just changed this.`);
    await dialog.getByRole("button", { name: text.replace, exact: true }).click();
    await dialog.getByText(text.conflict).waitFor();
    await dialog.getByText(text.changed).waitFor();
    expect(await dialog.getByRole("textbox").inputValue()).toBe(`Round ${index}: my own wording.`);
    expect(await dialog.getByRole("button", { name: text.replace, exact: true }).count()).toBe(0);
    await fits();
    await capture(`decision-conflict-${name}`);
    await dialog.getByRole("button", { name: text.where, exact: true }).click();
    // Documents to choose from carry their number; making another one asks for a name only.
    await dialog.getByRole("option", { name: `01 ${locale === "en" ? "Background" : "项目背景"}`, exact: true }).waitFor();
    await dialog.getByRole("option", { name: text.create, exact: true }).scrollIntoViewIfNeeded();
    await capture(`decision-places-${name}`);
    await dialog.getByRole("option", { name: text.create, exact: true }).click();
    const wished = `Rollout record ${index + 1}`;
    await dialog.getByLabel(text.title).fill(wished);
    await dialog.getByRole("button", { name: text.stage, exact: true }).click();
    await dialog.getByRole("option", { name: text.closed, exact: true }).click();
    await fits();
    await capture(`decision-new-place-${name}`);
    await dialog.getByRole("button", { name: text.confirm, exact: true }).click();
    const landed = dialog.getByRole("link", { name: text.open, exact: true });
    await landed.waitFor();
    await dialog.getByText(new RegExp(`1\\d ${wished}[”」]`)).waitFor();
    await capture(`decision-written-${name}`);
    const rows = (await db.pool.query(`SELECT e.status, e.applied_note_id, d.group_number, so.title, n.plain_text FROM project_work_doc_entries e JOIN project_work_doc_documents d ON d.note_id=e.applied_note_id
      JOIN notes n ON n.object_id=d.note_id JOIN space_objects so ON so.id=d.note_id WHERE e.id=ANY($1::varchar[])`, [[id, other]])).rows;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.applied_note_id)).size).toBe(1);
    expect(rows[0]).toMatchObject({ status: "applied", group_number: 1 });
    expect(rows[0].title).toMatch(new RegExp(`^1\\d\\. ${wished}：`));
    expect(rows[0].plain_text.split(`Round ${index}: my own wording.`)).toHaveLength(2);
    await landed.click();
    await page.waitForURL(url => url.pathname.endsWith(rows[0].applied_note_id));
    await page.getByText(`Round ${index}: my own wording.`).first().waitFor();
    await capture(`decision-landed-${name}`);
  }

  // A backfill under way: how far it is, stopped and gone on from there by hand; one paused for another account waits for a yes.
  const backfill = randomUUID();
  const setBackfill = (status: string, reason: string | null) => db.pool.query(
    `INSERT INTO project_work_doc_backfills (id, space_id, project_id, requested_by_user_id, scope, range_from, range_to, status, reason, messages_total, messages_done, chars_left, batches_done, entries_found, cursor_at, cursor_message_id, route_hash, credential_hash, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'project',now()-interval '40 days',now()-interval '10 days',$5,$6,420,168,90000,2,11,now()-interval '25 days',$7,'route','earlier-account',now(),now())
     ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, finished_at=NULL`, [backfill, space, project, owner, status, reason, randomUUID()]);
  for (const [locale, theme, width] of [...cases, ["zh-CN", "light", 390], ["en", "light", 1280]] as const) {
    const text = texts[locale], name = `${locale}-${theme}-${width}`;
    await setBackfill("active", null);
    await settle(locale, theme, width);
    await page.getByRole("button", { name: text.actions, exact: true }).click();
    await page.getByRole("menuitem", { name: text.backfill, exact: true }).click();
    expect(await dialog.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
    await fits();
    await capture(`backfill-running-${name}`);
    await dialog.getByRole("button", { name: text.stop, exact: true }).click();
    await dialog.getByText(text.stopped, { exact: true }).waitFor();
    expect((await db.pool.query(`SELECT status FROM project_work_doc_backfills WHERE id=$1`, [backfill])).rows[0].status).toBe("cancelled");
    await dialog.getByRole("button", { name: text.resume, exact: true }).waitFor();
    await fits();
    await capture(`backfill-stopped-${name}`);
    await setBackfill("stopped", "execution_changed");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: text.actions, exact: true }).click();
    await page.getByRole("menuitem", { name: text.backfill, exact: true }).click();
    await dialog.getByText(text.paused).waitFor();
    await dialog.getByRole("button", { name: text.current, exact: true }).waitFor();
    await fits();
    await capture(`backfill-paused-${name}`);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }

  // What was allowed on another account waits, says so, and goes on only when the person asks.
  await db.pool.query(`UPDATE project_work_doc_settings SET recovery_json='{"state":"stopped","reason":"credential_changed"}'::jsonb WHERE space_id=$1`, [space]);
  await insertEntry({ kind: "decision", summary: "Decision: the launch check runs nightly.", audience: "project", status: "pending", sourceKind: "backfill", sessionId: roomSession });
  for (const [locale, theme, width] of cases) {
    await settle(locale, theme, width);
    await page.getByRole("button", { name: locale === "en" ? "Organise with current settings" : "用当前设置整理", exact: true }).waitFor();
    await capture(`account-changed-${locale}-${theme}-${width}`);
  }
  await page.close();
});

it("switches to one of the Project's Agents, keeps the choice, and organises through it or says why not", async () => {
  const { space, project, owner, projectNotes, ownerEmail, signIn } = fixture;
  // The folder exists already, also when this runs without the test above.
  await withQueryableTransaction(db.pool, tx => withNoteWrites(tx, async scope => ensureStructure(scope, (await readWorkDocSettings(scope.db, space, project))!)));
  // The owner's own computer with a signed-in CLI, and a second one that is off. Only the CLI behind the Host connection is a stand-in.
  const machine = async (name: string, online: boolean, login: object = { logged_in: true }, models: Array<{ value: string; name: string }> = []) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,$3,'desktop',now(),now())`, [id, owner, name]);
    await db.pool.query(
      `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, last_heartbeat_at, created_at, updated_at)
       VALUES ($1,$2,$1,$3,'remote','linux_native',$4,$5::jsonb,now()+$6::interval,now(),now())`,
      [id, owner, name, online ? "online" : "offline", JSON.stringify({ execution_workspaces: { version: 2 }, workspace_read_only: { supported: true, mechanism: "bwrap-v1", reason: null }, runtimes: [], versions: {},
        installations: { claude_code: [{ id: "managed:1.0.0", version: "1.0.0", ...login, health_check_protocol: "acp", options: { config_options: models.length ? [{ type: "select", id: "model", name: "Model", category: "model", current_value: models[0]!.value, options: models }] : [], prompt_capabilities: { image: false } } }] } }), online ? "1 day" : "-1 day"]);
    return id;
  };
  const agentOn = async (host: string, name: string) => {
    const id = randomUUID();
    await seedAgentWithVersion(db.pool, { space, owner, agent: id, version: randomUUID(), name, seedDefaultRuntimeProfile: false });
    await ensureDefaultRuntimeProfile(db.pool, { agent: id, space, runtimeKey: "claude_code", executionHostId: host, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed" });
    await db.pool.query(`INSERT INTO project_agent_links (id, space_id, project_id, agent_id, status, added_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'active',$5,now(),now())`, [randomUUID(), space, project, id, owner]);
    return id;
  };
  // A name long enough to wrap wherever it is shown.
  const deep = { value: "claude-sonnet-5-6[1m]", name: "Claude Sonnet 5.6 with extended context for long-running organisation (1M tokens)" };
  const deskModels = [{ value: "default", name: "Default" }, { value: "claude-haiku-5-5", name: "Haiku 5.5" }, deep];
  const desk = await machine("Studio workstation", true, { logged_in: true }, deskModels), laptop = await machine("Travel laptop", false);
  const archivist = await agentOn(desk, "Archivist");
  await agentOn(laptop, "Field notes Agent");
  // One signed out, one whose version shares no account with Agents, and one bound to an API provider on the signed-out computer.
  const attic = await machine("Attic PC", true, { logged_in: false });
  await agentOn(attic, "Night shift Agent");
  await agentOn(await machine("Library mini", true, { logged_in: null, login_unshareable: true }, [{ value: "open-model", name: "open-model" }]), "Reading Agent");
  const bound = await agentOn(attic, "Service Agent"), service = randomUUID();
  await db.pool.query(`INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
    VALUES ($1,$2,$3,'Acme API','anthropic','https://api.example.invalid','acme-1',true,'{"models":["acme-1","acme-2"]}','{"claude_compatible_base_url":"https://api.example.invalid"}',now(),now())`, [service, space, owner]);
  await db.pool.query(`INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`, [randomUUID(), service, space, owner]);
  const home = await mkdtemp(join(tmpdir(), "rainver-work-docs-browser-"));
  try {
    await resolveProviderCommandStore(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home })).addPoolCredential(space, owner, service, { api_key: "synthetic-key" });
  } finally { await rm(home, { recursive: true, force: true }); }
  await db.pool.query(`UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='acme-1' WHERE agent_id=$1`, [bound, service]);
  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Browser fixture policy" });
  await db.pool.query(`UPDATE project_work_doc_settings SET groups_json='[]'::jsonb WHERE space_id=$1`, [space]);
  await db.pool.query(`UPDATE project_work_doc_entries SET status='discarded' WHERE space_id=$1 AND status IN ('pending','needs_review')`, [space]);

  const text = {
    en: { actions: "Folder actions for Project docs", settings: "Automatic organisation settings", api: /API model/, agent: /Specified Agent/, picker: "Agent", unsaved: /Until then the API model is used/,
      login: /on the account signed in there/, kept: /never used instead/, backfill: "Backfill history", offline: /computer is offline/, waiting: /Entries waiting to be organised: 1/, organise: /Organise now/,
      sources: [/Archivist.*Native login \(signed in\)/, /Night shift Agent.*not signed in.*No usable login/, /Reading Agent.*models without sign-in only/, /Service Agent.*own API provider/], stillApi: "Nothing has switched: the API model is still used.", provider: /on the API provider bound to this Agent/,
      model: "Model for organising", follow: "Use the Agent’s default (decided by its runtime)", reset: "Reset to default", gone: /no longer offered\)$/, goneWhy: /no other model is used/, earlier: /chosen before the change, no longer valid\)$/, again: /also offers “/, refused: /runtime did not accept the chosen model/, log: "AI organising log" },
    "zh-CN": { actions: "项目文档 的文件夹操作", settings: "自动整理设置", api: /API 模型/, agent: /指定 Agent/, picker: "Agent", unsaved: /在此之前仍使用 API 模型/,
      login: /使用它已登录的账号/, kept: /不会改用 API/, backfill: "补录历史", offline: /所在的电脑离线/, waiting: /有 1 条记录等待整理/, organise: /立即整理/,
      sources: [/Archivist.*原生登录（已登录）/, /Night shift Agent.*未登录.*没有可用登录/, /Reading Agent.*仅免登录模型/, /Service Agent.*自带 API 服务商/], stillApi: "尚未切换：仍使用 API 模型。", provider: /使用该 Agent 绑定的 API 服务商/,
      model: "整理专用模型", follow: "沿用 Agent 默认（由运行时决定）", reset: "恢复默认", gone: /已不可选）$/, goneWhy: /不会改用其他模型/, earlier: /（更换前的选择，已失效）$/, again: /也提供「/, refused: /运行时没有接受所选的模型|运行时未接受所选模型/, log: "AI 整理记录" },
  } as const;
  const page = await signIn(ownerEmail, projectNotes, 1280, "agent-choice");
  const dialog = page.getByRole("dialog");
  const shoot = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled" }); };
  const settle = async (locale: string, theme: string, width: number) => {
    await page.evaluate(([locale, theme]) => { localStorage.setItem("rainver:locale", locale!); localStorage.setItem("rainver:theme", theme!); }, [locale, theme]);
    await page.setViewportSize({ width, height: 850 });
    await page.goto(fixture.origin + projectNotes);
    await page.getByRole("button", { name: /^(Project docs|项目文档) AI/ }).click();
  };
  const openItem = async (words: { actions: string }, name: string) => {
    await page.getByRole("button", { name: words.actions, exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
    await dialog.waitFor();
  };
  const fits = async () => {
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  };
  const close = async () => { await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); };
  const views = (["zh-CN", "en"] as const).flatMap(locale => (["light", "dark"] as const).flatMap(theme => [1280, 390].map(width => ({ locale, theme, width, name: `${locale}-${theme}-${width}` }))));
  const saved = async () => (await db.pool.query(`SELECT executor, executor_agent_id FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0];

  // Pressing "Specified Agent" changes nothing by itself; the list says who is offline.
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    expect(await dialog.getByRole("radio", { name: words.api }).isChecked()).toBe(true);
    // Side by side, measured in one frame: the dialog may still be growing around what it loaded.
    const tops = await dialog.getByRole("radio").evaluateAll(radios => radios.map(radio => radio.parentElement!.getBoundingClientRect().top));
    expect(tops).toHaveLength(2);
    expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(2);
    await fits();
    await shoot(`agent-api-${name}`);
    await dialog.getByRole("radio", { name: words.agent }).click();
    await dialog.getByText(words.unsaved).waitFor();
    await dialog.getByRole("button", { name: words.picker, exact: true }).click();
    await dialog.getByRole("option", { name: /Field notes Agent/ }).waitFor();
    // What each one runs on is readable before choosing.
    for (const source of words.sources) await dialog.getByRole("option", { name: source }).waitFor();
    expect(await dialog.getByRole("option", { name: words.sources[1] }).getAttribute("aria-disabled")).toBe("true");
    await fits();
    await shoot(`agent-picker-${name}`);
    await dialog.getByRole("option", { name: words.sources[3] }).scrollIntoViewIfNeeded();
    await shoot(`agent-picker-end-${name}`);
    await page.keyboard.press("Escape");
    await close();
  }
  expect(await saved()).toEqual({ executor: "api", executor_agent_id: null });

  // With nothing to choose, the pressed radio must not read as a switch.
  await db.pool.query(`UPDATE project_agent_links SET status='removed', removed_at=now() WHERE project_id=$1`, [project]);
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    await dialog.getByRole("radio", { name: words.agent }).click();
    await dialog.getByText(words.stillApi, { exact: true }).waitFor();
    await fits();
    await shoot(`agent-none-${name}`);
    await close();
  }
  await db.pool.query(`UPDATE project_agent_links SET status='active', removed_at=NULL WHERE project_id=$1`, [project]);

  // The Agent on its own API provider can be chosen though that computer is signed out.
  await settle("zh-CN", "dark", 1280);
  await openItem(text["zh-CN"], text["zh-CN"].settings);
  await dialog.getByRole("radio", { name: text["zh-CN"].agent }).click();
  await dialog.getByRole("button", { name: "Agent", exact: true }).click();
  await dialog.getByRole("option", { name: /Service Agent/ }).click();
  await dialog.getByText(text["zh-CN"].provider).waitFor();
  expect(await saved()).toEqual({ executor: "agent", executor_agent_id: bound });
  await shoot("agent-saved-provider-zh-CN-dark-1280");
  await dialog.getByRole("radio", { name: text["zh-CN"].api }).click();
  await expect.poll(saved).toEqual({ executor: "api", executor_agent_id: null });
  await close();

  await settle("en", "light", 1280);
  await openItem(text.en, text.en.settings);
  await dialog.getByRole("radio", { name: text.en.agent }).click();
  await dialog.getByRole("button", { name: "Agent", exact: true }).click();
  await dialog.getByRole("option", { name: /Archivist/ }).click();
  await dialog.getByText(text.en.login).waitFor();
  expect(await saved()).toEqual({ executor: "agent", executor_agent_id: archivist });
  await close();
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    expect(await dialog.getByRole("radio", { name: words.agent }).isChecked()).toBe(true);
    await dialog.getByText(words.login).waitFor();
    await dialog.getByText(words.kept).waitFor();
    await expectFullLabel(dialog.getByRole("button", { name: words.picker, exact: true }));
    await fits();
    await shoot(`agent-saved-${name}`);
    await close();
  }

  // Its own model for organising: the runtime's list, saved for this Project, the same after a reload in every view.
  const wide = views.concat((["zh-CN", "en"] as const).map((locale, i) => { const theme = (["dark", "light"] as const)[i]!; return { locale, theme, width: 900, name: `${locale}-${theme}-900` }; }));
  const model = async () => (await db.pool.query(`SELECT executor_agent_id, executor_model FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0];
  const modelPicker = (words: { model: string }) => dialog.getByRole("button", { name: words.model, exact: true });
  const pick = async (words: { model: string }, name: string) => { await modelPicker(words).click(); await dialog.getByRole("option", { name, exact: true }).click(); };
  await settle("en", "light", 1280);
  await openItem(text.en, text.en.settings);
  await modelPicker(text.en).waitFor();
  expect(await modelPicker(text.en).innerText()).toBe(text.en.follow);
  await pick(text.en, deep.name);
  await expect.poll(model).toEqual({ executor_agent_id: archivist, executor_model: deep.value });
  await close();
  for (const { locale, theme, width, name } of wide) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    await modelPicker(words).waitFor();
    expect(await modelPicker(words).innerText()).toBe(deep.name);
    await expectFullLabel(modelPicker(words));
    await fits();
    await modelPicker(words).scrollIntoViewIfNeeded();
    await shoot(`model-saved-${name}`);
    await modelPicker(words).click();
    // `default` is not offered as a model: that is what following the Agent means.
    expect(await dialog.getByRole("option").allInnerTexts()).toEqual([words.follow, "Haiku 5.5", deep.name]);
    await fits();
    await dialog.getByRole("option").last().scrollIntoViewIfNeeded();
    await shoot(`model-picker-${name}`);
    await page.keyboard.press("Escape");
    await close();
  }
  // Back to the default, and another Agent, never keep it: the bound provider's own list is offered there.
  await settle("en", "dark", 1280);
  await openItem(text.en, text.en.settings);
  await dialog.getByRole("button", { name: text.en.reset, exact: true }).click();
  await expect.poll(model).toEqual({ executor_agent_id: archivist, executor_model: null });
  await expect.poll(() => modelPicker(text.en).innerText()).toBe(text.en.follow);
  await pick(text.en, "Haiku 5.5");
  await expect.poll(model).toEqual({ executor_agent_id: archivist, executor_model: "claude-haiku-5-5" });
  await dialog.getByRole("button", { name: "Agent", exact: true }).click();
  await dialog.getByRole("option", { name: /Service Agent/ }).click();
  await expect.poll(model).toEqual({ executor_agent_id: bound, executor_model: null });
  await expect.poll(() => modelPicker(text.en).innerText()).toBe("Use the Agent’s default (acme-1)");
  await pick(text.en, "acme-2");
  await expect.poll(model).toEqual({ executor_agent_id: bound, executor_model: "acme-2" });
  await shoot("model-saved-provider-en-dark-1280");
  await dialog.getByRole("button", { name: "Agent", exact: true }).click();
  await dialog.getByRole("option", { name: /Archivist/ }).click();
  await expect.poll(model).toEqual({ executor_agent_id: archivist, executor_model: null });
  await pick(text.en, deep.name);
  await expect.poll(model).toEqual({ executor_agent_id: archivist, executor_model: deep.value });
  await close();
  // Withdrawn by the runtime: still named, said why nothing runs, nothing put in its place.
  const deskOffers = (models: typeof deskModels) => db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,claude_code,0,options,config_options,0,options}', $2::jsonb) WHERE id=$1`, [desk, JSON.stringify(models)]);
  await deskOffers(deskModels.slice(0, 2));
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    await dialog.getByText(words.goneWhy).waitFor();
    expect(await modelPicker(words).innerText()).toMatch(words.gone);
    await expectFullLabel(modelPicker(words));
    await fits();
    await modelPicker(words).scrollIntoViewIfNeeded();
    await shoot(`model-gone-${name}`);
    await close();
  }
  await deskOffers(deskModels);
  expect(await model()).toEqual({ executor_agent_id: archivist, executor_model: deep.value });
  // The Agent moved to a computer that lists the same model: the earlier choice and the one offered now are told apart, and one pick confirms it.
  const spare = await machine("Spare workstation", true, { logged_in: true }, deskModels);
  const moveTo = (host: string) => db.pool.query(`UPDATE agent_runtime_profiles SET execution_host_id=$2 WHERE agent_id=$1`, [archivist, host]);
  const revision = async () => (await db.pool.query(`SELECT revision FROM project_work_doc_settings WHERE space_id=$1`, [space])).rows[0].revision as number;
  const confirm = async (words: { model: string; again: RegExp }) => {
    const before = await revision();
    await pick(words, deep.name);
    await dialog.getByText(words.again).waitFor({ state: "hidden" });
    expect(await modelPicker(words).innerText()).toBe(deep.name);
    await pick(words, deep.name);
    expect(await model()).toEqual({ executor_agent_id: archivist, executor_model: deep.value });
    expect(await revision()).toBe(before + 1);
  };
  await moveTo(spare);
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await openItem(words, words.settings);
    await dialog.getByText(words.again).waitFor();
    await dialog.getByText(words.goneWhy).waitFor();
    expect(await modelPicker(words).innerText()).toMatch(words.earlier);
    await expectFullLabel(modelPicker(words));
    await fits();
    await modelPicker(words).scrollIntoViewIfNeeded();
    await shoot(`model-moved-${name}`);
    await modelPicker(words).click();
    expect(await dialog.getByRole("option", { name: words.earlier }).isDisabled()).toBe(true);
    await dialog.getByRole("option", { name: deep.name, exact: true }).scrollIntoViewIfNeeded();
    await fits();
    await shoot(`model-moved-picker-${name}`);
    await page.keyboard.press("Escape");
    await close();
  }
  await settle("zh-CN", "dark", 1280);
  await openItem(text["zh-CN"], text["zh-CN"].settings);
  await confirm(text["zh-CN"]);
  await shoot("model-moved-confirmed-zh-CN-dark-1280");
  await close();
  await moveTo(desk);
  await settle("en", "light", 1280);
  await openItem(text.en, text.en.settings);
  await confirm(text.en);
  await close();

  // An entry waits while the computer is off: said in the folder, the menu, the setting and the backfill.
  const summary = "Decision: recall uses BM25 first.";
  const room = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, title, status, created_at, updated_at) SELECT $1,space_id,project_id,id,'Mainline','active',now(),now() FROM rooms WHERE space_id=$2 AND project_id=$3 AND is_mainline`, [room, space, project]);
  await db.pool.query(
    `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_occurred_at, audience, owner_user_id, status, dedupe_key, created_at, updated_at)
     VALUES ($1,$2,$3,'decision',$4,'backfill',$5,now(),'project',$6,'pending',$7,now(),now())`, [randomUUID(), space, project, summary, room, owner, randomUUID().replaceAll("-", "")]);
  await db.pool.query(`UPDATE hosts SET status='offline', last_heartbeat_at=now()-interval '1 day' WHERE id=$1`, [desk]);
  for (const { locale, theme, width, name } of views) {
    const words = text[locale];
    await settle(locale, theme, width);
    await page.getByText(words.waiting).filter({ visible: true }).waitFor();
    await shoot(`agent-offline-folder-${name}`);
    await page.getByRole("button", { name: words.actions, exact: true }).click();
    expect(await page.getByRole("menuitem", { name: words.organise }).getAttribute("aria-disabled")).toBe("true");
    await shoot(`agent-offline-menu-${name}`);
    await page.getByRole("menuitem", { name: words.backfill, exact: true }).click();
    await dialog.getByText(words.offline).waitFor();
    await fits();
    await shoot(`agent-offline-backfill-${name}`);
    await close();
    await openItem(words, words.settings);
    await dialog.getByText(words.offline).waitFor();
    await fits();
    await shoot(`agent-offline-settings-${name}`);
    await close();
  }

  // Back online, "Organise now" runs the real managed chain and its document appears in the tree.
  await db.pool.query(`UPDATE hosts SET status='online', last_heartbeat_at=now()+interval '1 day' WHERE id=$1`, [desk]);
  const title = "评测：召回效果评测方案总览";
  const host = new SyntheticAcpHost(sharedHostConnectionRegistry, desk, prompt => {
    const sent = prompt.prompt.map(block => String(block.text ?? "")).join("\n");
    const batch = JSON.parse(/<batch>([\s\S]*)<\/batch>/.exec(sent)![1]!) as { entries: Array<{ entry_id: string }> };
    return { text: JSON.stringify({ schema: "project.work_docs.consolidation.v7", ...organiserAnswer({ operations: [{ type: "append", entry_ids: batch.entries.map(entry => entry.entry_id), document_id: null, new_document_title: title,
      new_document_stage: null, new_document_group: null, new_document_positioning: "检索方案的统领文档。", section: "决定", markdown: "决定：先用 BM25 召回。", block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95 }] }) }) };
  }, [{ type: "select", id: "model", name: "Model", category: "model", currentValue: "default", options: deskModels }]).connect();
  try {
    const config = loadRuntimeConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token" });
    const handlers = new JobHandlerRegistry();
    registerAgentRunHandler(handlers, config, settleRunBehindJob);
    registerProjectWorkDocsJobs(handlers, config);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), handlers, "work-docs-browser", ["agent_run", "project_work_docs_reconcile"], 0);
    const organiseNow = async () => {
      await settle("en", "dark", 1280);
      await page.getByRole("button", { name: text.en.actions, exact: true }).click();
      await page.getByRole("menuitem", { name: text.en.organise }).click();
      await page.getByText("Organising started.").waitFor();
      for (let i = 0; i < 10 && (await worker.processOne()).status !== "idle"; i += 1);
    };
    // The runtime lists the model but refuses it when asked: nothing is sent, and the folder, setting and log say so.
    host.refuseConfig = () => ({ error: { code: -32602, message: "Unknown model" } });
    await organiseNow();
    expect(host.prompts).toHaveLength(0);
    for (const { locale, theme, width, name } of views.filter(view => (view.locale === "en") === (view.theme === "light"))) {
      const words = text[locale];
      await settle(locale, theme, width);
      await page.getByText(words.refused).filter({ visible: true }).first().waitFor();
      await shoot(`model-refused-folder-${name}`);
      await openItem(words, words.settings);
      await dialog.getByText(words.refused).first().waitFor();
      await fits();
      await shoot(`model-refused-settings-${name}`);
      await close();
      await openItem(words, words.log);
      await dialog.getByText(words.refused).first().waitFor();
      await fits();
      await shoot(`model-refused-log-${name}`);
      await close();
    }
    host.refuseConfig = null;
    await organiseNow();
    await page.locator('aside[aria-label="Notes organization"]').getByText(title).waitFor({ timeout: 15_000 });
    await shoot("agent-organised-en-dark-1280");
    await page.locator('aside[aria-label="Notes organization"]').getByText(title).click();
    await page.getByText("决定：先用 BM25 召回。").first().waitFor();
    await shoot("agent-document-en-dark-1280");
    expect(host.prompts).toHaveLength(1);
    expect(host.configRequests.map(item => item.value)).toEqual([deep.value, deep.value]);
  } finally { host.disconnect(); }
  await page.close();
});
