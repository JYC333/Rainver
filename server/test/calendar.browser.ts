import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { authModule } from "../src/modules/auth/index.js";
import { createBetterAuth } from "../src/modules/auth/betterAuth.js";
import { calendarModule } from "../src/modules/calendar/index.js";
import { frontendSupportModule } from "../src/modules/frontendSupport/index.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { spacesModule } from "../src/modules/spaces/index.js";
import { seedCalendarRun } from "./support/calendarRun.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { runTool } from "./support/runTool.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const webRequire = createRequire(resolve("../apps/web/package.json"));

it("renders page and Agent events in their authorized Household creators' columns", async () => {
  const { preview } = await import(pathToFileURL(webRequire.resolve("vite")).href);
  const hosted = await preview({ root: resolve("../apps/web"), configFile: false, preview: { host: "127.0.0.1", port: 0 } });
  const frontend = `http://127.0.0.1:${hosted.httpServer.address().port}`;
  const config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    PUBLIC_BASE_URL: frontend,
    BETTER_AUTH_SECRET: "isolated-calendar-browser-fixture-secret",
  });
  const app = buildModuleServer(config, [authModule, spacesModule, frontendSupportModule, calendarModule]);
  const { chromium }: typeof import("../../apps/web/node_modules/playwright-core/index.js") = webRequire("playwright-core");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const gateway = await app.listen({ host: "127.0.0.1", port: 0 });
    const space = randomUUID();
    const owner = randomUUID();
    await seedSpaceOwnerProject(db.pool, {
      space, owner, project: randomUUID(), spaceType: "household", ownerDisplayName: "Household owner",
    });
    const email = "calendar-browser@example.test";
    const password = "Calendar journey fixture 2026";
    const auth = createBetterAuth(config, db.pool);
    const signup = await auth.handler(new Request(`${frontend}/api/v1/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: frontend },
      body: JSON.stringify({ name: "Calendar operator", email, password }),
    }));
    expect(signup.status).toBe(200);
    const { user } = await signup.json() as { user: { id: string } };
    await db.pool.query("UPDATE users SET status='active' WHERE id=$1", [user.id]);
    await db.pool.query(
      `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, user.id],
    );

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: "Europe/London", serviceWorkers: "block" });
    page.setDefaultTimeout(15_000);
    await page.addInitScript(() => localStorage.setItem("rainver:locale", "en"));
    await page.route("**/api/v1/**", async route => {
      const url = new URL(route.request().url());
      await route.fulfill({ response: await route.fetch({ url: `${gateway}${url.pathname}${url.search}`, maxRetries: 0 }) });
    });
    const login = await page.request.post(`${gateway}/api/v1/auth/sign-in/email`, {
      headers: { origin: frontend }, data: { email, password, rememberMe: true },
    });
    expect(login.status(), await login.text()).toBe(200);

    const day = "2026-11-25";
    await page.goto(`${frontend}/spaces/${space}/calendar?date=${day}&view=householdDay`);
    await page.getByRole("button", { name: "New event", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Title").fill("Created on the page");
    await dialog.getByRole("checkbox", { name: "All day" }).check();
    const pageWrite = page.waitForResponse(response =>
      response.url().endsWith("/api/v1/calendar/events") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    expect((await pageWrite).status()).toBe(201);

    const run = await seedCalendarRun(db.pool, { space, instructingUser: user.id, agentOwner: owner });
    const token = await new PgRunToolIdentityRepository(db.pool).issue(run, 60_000, "fixture");
    const action = "calendar.event.create";
    const key = randomUUID();
    const input = {
      title: "Created by the Agent",
      calendar_scope: "household",
      schedule: { kind: "all_day", start_date: day, end_date: "2026-11-26" },
    };
    const result = await runTool(config, run.id, token, action, input, key);
    expect(result.statusCode, result.body).toBe(201);
    const replay = await runTool(config, run.id, token, action, input, key);
    expect(replay.json()).toMatchObject({ replayed: true, data: result.json().data });
    await db.pool.query("UPDATE sessions SET status='archived' WHERE id=$1", [run.session_id]);
    const refused = await runTool(config, run.id, token, action, input, key);
    expect(refused.statusCode, refused.body).toBe(404);
    await page.reload();
    const operator = page.getByRole("heading", { name: "Calendar operator", exact: true }).locator("..");
    await operator.getByRole("button", { name: /Created on the page/ }).waitFor();
    await operator.getByRole("button", { name: /Created by the Agent/ }).waitFor();
    expect(await operator.getByRole("button", { name: /Created by the Agent/ }).count()).toBe(1);
    const ownerColumn = page.getByRole("heading", { name: "Household owner", exact: true }).locator("..");
    expect(await ownerColumn.getByRole("button", { name: /Created by the Agent/ }).count()).toBe(0);
  } finally {
    await browser?.close();
    await app.close();
    await new Promise<void>(resolveClose => hosted.httpServer.close(() => resolveClose()));
  }
});
