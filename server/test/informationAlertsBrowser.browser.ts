import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Information Center alerts dialog through Chromium on the built web app, a real backend and PostgreSQL: editing a
 * keyword onto another live rule's keyword in the same scope is refused and explained under the field, the typed
 * keyword stays, and a different keyword then saves. Desktop and phone, light and dark, English and Chinese; no model,
 * no outbound message. Screenshots: `INFORMATION_ALERTS_SCREENSHOTS` (default `/tmp/rainver-information-alerts`).
 */
const webRequire = createRequire(resolve("../apps/web/package.json"));
const db = useTestDatabase(import.meta.filename);
const shotDir = process.env.INFORMATION_ALERTS_SCREENSHOTS ?? "/tmp/rainver-information-alerts";
const OWNER = "1f000000-0000-4000-8000-000000000001";
const HOME = "1f000000-0000-4000-8000-000000000002";

it("explains a same-scope keyword clash in the alerts dialog and saves another keyword", async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["information_alert_rules", "information_alert_settings", "operation_idempotency", "project_members", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: HOME, owner: OWNER, project: randomUUID(), spaceType: "personal", spaceName: "Home" });
  const root = await mkdtemp(join(tmpdir(), "rainver-alerts-browser-"));
  const config = { ...loadConfig({}), databaseUrl: db.connectionUri, rainverHome: root, artifactStorageRoot: join(root, "artifacts") };
  const app = buildModuleServer(config, [informationCenterModule, systemActionsModule]);
  const { preview } = await import(pathToFileURL(webRequire.resolve("vite")).href);
  const server = await preview({ root: resolve("../apps/web"), configFile: false, preview: { host: "127.0.0.1", port: 0 } });
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const { chromium } = webRequire("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  await mkdir(shotDir, { recursive: true });
  try {
    for (const [locale, width, height, theme] of [["en", 1440, 1000, "light"], ["en", 1440, 1000, "dark"], ["zh-CN", 390, 844, "light"], ["zh-CN", 390, 844, "dark"],
      ["en", 390, 844, "dark"], ["zh-CN", 1440, 1000, "light"]] as const) {
      await db.pool.query(`DELETE FROM information_alert_rules WHERE user_id=$1`, [OWNER]);
      const make = (keyword: string, minutes: number) => db.pool.query(`INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,keyword,created_at,updated_at)
        VALUES ($1,$2,$3,'keyword','active',$4,now()-make_interval(mins=>$5),now())`, [randomUUID(), OWNER, HOME, keyword, minutes]);
      await make("Tender", 2);
      await make("grant", 1);
      const en = locale === "en", L = (e: string, z: string) => (en ? e : z);
      const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block", colorScheme: theme });
      await context.addInitScript(([lang, mode]: string[]) => { localStorage.setItem("rainver:locale", lang!); localStorage.setItem("rainver:theme", mode!); }, [locale, theme]);
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      // The person's Information Center (alerts, follows, items) is the real backend on PostgreSQL; the app shell around
      // it (session, Spaces, plugins, badges) is a fixed fixture.
      await page.route("**/api/v1/**", async (route: any) => {
        const req = route.request(), url = new URL(req.url()), path = url.pathname.replace("/api/v1", "");
        if (path.startsWith("/me/information-center")) {
          __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
          const res = await app.inject({ method: req.method(), url: url.pathname + url.search, headers: { "content-type": "application/json", "x-rainver-space-id": HOME, ...(req.headers()["idempotency-key"] ? { "idempotency-key": req.headers()["idempotency-key"] } : {}) }, payload: req.postData() ?? undefined });
          if (process.env.DEBUG_ALERTS_BROWSER ? req.method() !== "GET" : res.statusCode >= 400 && res.statusCode !== 409) console.error("Alerts browser HTTP", req.method(), path, res.statusCode, res.body);
          return route.fulfill({ status: res.statusCode, contentType: "application/json", body: res.body });
        }
        const empty = { items: [], total: 0, limit: 100, offset: 0 };
        const data = path === "/me" ? { id: OWNER, name: "Fixture person", email: "person@example.test", default_space_id: HOME, instance_role: "member" }
          : path === "/me/spaces" ? [{ id: HOME, name: "Home", type: "personal", role: "owner" }]
          : path === "/me/plugins/effective" ? { spaces: [] }
          : path === "/me/summary" ? { accessible_spaces_count: 1, pending_proposals_count: 0, assigned_tasks_count: 0, recent_failed_runs_count: 0, recent_runs: [], recent_participation: [], spaces: [] }
          : path.endsWith("s") ? empty : [];
        return route.fulfill({ json: data });
      });
      const name = `${locale}-${width < 600 ? "phone" : "desktop"}-${theme}`;
      await page.goto(`${base}/information?alerts=open`);
      const dialog = page.getByRole("dialog");
      await dialog.getByText("“grant”", { exact: false }).waitFor().catch(async (error: unknown) => { await page.screenshot({ path: join(shotDir, `${name}-failed.png`) }); throw error; });
      expect(await page.evaluate("document.documentElement.classList.contains('theme-light')")).toBe(theme === "light");
      await dialog.getByRole("listitem").filter({ hasText: "“grant”" }).getByRole("button", { name: L("Edit keyword", "修改关键词") }).click();
      const input = dialog.getByRole("textbox", { name: L("Keyword for this condition", "这个条件的关键词") });
      await input.fill("TENDER");
      await dialog.getByRole("button", { name: L("Save keyword", "保存关键词") }).click();
      const notice = dialog.getByRole("alert");
      await notice.waitFor();
      expect(await notice.textContent()).toContain(L("already have an alert condition with this keyword in the same scope", "同一范围（全部主题或这个主题）里已有使用这个关键词的提醒条件"));
      expect(await input.inputValue()).toBe("TENDER");
      expect(await input.getAttribute("aria-invalid")).toBe("true");
      await input.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(shotDir, `${name}-duplicate.png`) });
      // Nothing was changed, and a different keyword saves.
      expect((await db.pool.query(`SELECT keyword FROM information_alert_rules WHERE user_id=$1 ORDER BY created_at`, [OWNER])).rows.map(r => r.keyword)).toEqual(["Tender", "grant"]);
      await input.fill("Tenders");
      expect(await notice.count()).toBe(0);
      await dialog.getByRole("button", { name: L("Save keyword", "保存关键词") }).click();
      await dialog.getByText("“Tenders”", { exact: false }).waitFor();
      expect(await input.count()).toBe(0);
      await page.screenshot({ path: join(shotDir, `${name}-saved.png`) });
      expect(errors).toEqual([]);
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise<void>(done => server.httpServer.close(() => done()));
    await app.close();
    __setAuthIdentityForTests(null);
    await rm(root, { recursive: true, force: true });
  }
  console.info("Information alerts browser acceptance", { screenshots: shotDir, model_calls: 0, outbound: 0 });
}, 180_000);
