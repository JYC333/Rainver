import { it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { RainverPlugin } from '@rainver/protocol';
import { useTestDatabase } from './support/testDatabase.js';
import { requireCurrentWebDist, webRoot } from './support/webDist.js';
import { seedSpaceOwnerProject, seedMainlineRoomsForAllProjects } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { loadConfig } from '../src/config.js';
import { projectsModule } from '../src/modules/projects/index.js';
import { pluginsModule } from '../src/modules/plugins/index.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { proposalsModule, __setProposalIdentityForTests } from '../src/modules/proposals/index.js';
import { activityModule } from '../src/modules/activity/index.js';
import { tasksModule } from '../src/modules/tasks/index.js';
import { roomsModule } from '../src/modules/rooms/index.js';
import { agentsModule } from '../src/modules/agents/index.js';
import { agentRolesModule } from '../src/modules/agentRoles/index.js';
import { runtimeContextModule } from '../src/modules/runtimeContext/index.js';
import { projectFoldersModule } from '../src/modules/projectFolders/index.js';
import { projectWorkModule } from '../src/modules/projectWork/index.js';
import { agentAttentionModule } from '../src/modules/agentAttention/index.js';
import { focusAreasModule } from '../src/modules/focusAreas/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { PluginHost } from '../src/modules/plugins/host/index.js';
import { BUILT_IN_PLUGINS } from '../src/modules/plugins/builtInPlugins.js';
import { migrateOperationPlugin } from '../src/modules/plugins/operationMigrations.js';

/**
 * The PhD Application package's standalone entry against the real server,
 * PostgreSQL and the built web app in Chromium: an existing account opens its
 * existing bound Project outside the Shell, edits an application's deadline
 * through the same views and operations, and "Open in Rainver" lands on the same
 * application in the full Project with the change; the frame's title returns to
 * the picker, which reads each Space's list once. Unbinding during the visit
 * drops the frame's Project chrome. A Space member outside the Project gets nothing. Screenshots go to APPLICATIONS_VISUAL_OUT (default /tmp).
 */
const db = useTestDatabase(import.meta.filename);
afterEach(() => {
  __setAuthIdentityForTests(null);
  __setProposalIdentityForTests(null);
});
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

it('edits an application in the standalone entry and opens the same application in Rainver; a non-member is refused', async () => {
  await requireCurrentWebDist();
  const plugin = BUILT_IN_PLUGINS.find(p => p.id === 'phd_application') as RainverPlugin;
  const space = randomUUID(), user = randomUUID(), outsider = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project, projectName: 'PhD applications 2027', spaceType: 'team' });
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query('UPDATE projects SET settings_json=$2 WHERE id=$1', [project, { overview_template: 'phd_application' }]);
  // Same Space, not in the Project: the case where only the Project gate stands between them and the data.
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
    VALUES ($1,'Space member','active',now(),now(),$2,'system')`, [outsider, `${outsider}@test.invalid`]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, outsider]);

  const port = await new Promise<number>(resolve => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const address = s.address() as { port: number }; s.close(() => resolve(address.port)); });
  });
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: `http://127.0.0.1:${port}` });
  const app = buildModuleServer(config, [projectsModule, activityModule, pluginsModule, systemActionsModule, proposalsModule, roomsModule, agentsModule, agentRolesModule, runtimeContextModule, projectFoldersModule, projectWorkModule, agentAttentionModule, focusAreasModule, tasksModule]);
  new PluginHost([plugin]).activate(app, config);
  let signedInUser = user;
  __setAuthIdentityForTests(request => ({ spaceId: String(request.headers['x-rainver-space-id'] ?? request.headers['x-space-id'] ?? space), userId: signedInUser }));
  __setProposalIdentityForTests(() => ({ spaceId: space, userId: user }));
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = async (path: string, body: unknown) => fetch(`${api}/api/v1/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-space-id': space, 'idempotency-key': randomUUID() }, body: JSON.stringify(body),
  });
  const ok = async (path: string, body: unknown) => {
    const r = await post(path, body);
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as { data: Record<string, any> };
  };
  await migrateOperationPlugin(db.pool, plugin);
  await ok(`plugins/${plugin.id}/enable`, {});
  await ok('actions/official_plugin.project_binding.bind', { plugin_id: plugin.id, project_id: project });
  const seeded = await ok('actions/plugin.phd_application.application.create', {
    project_id: project, institution: 'ETH Zurich', program: 'PhD in Computer Science', intake: 'Fall 2027',
    deadlines: [{ kind: 'application', due_on: day(21) }],
  });
  const record = seeded.data.application_id as string;
  const deadlineOn = async () => (await db.pool.query(
    `SELECT to_char(due_on,'YYYY-MM-DD') AS due_on FROM plugin_phd_application.application_deadlines WHERE application_id=$1 AND kind='application'`, [record],
  )).rows[0]?.due_on;

  const shots = process.env.APPLICATIONS_VISUAL_OUT ?? '/tmp/rainver-applications-visual';
  await mkdir(shots, { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  const standalone = `${base}/spaces/${space}/apply/projects/${project}/board`;
  const full = `${base}/spaces/${space}/projects/${project}/plugins/phd_application/board`;
  const { preview } = await import(pathToFileURL(join(webRoot, 'node_modules/vite/dist/node/index.js')).href);
  const { chromium } = await import(pathToFileURL(join(webRoot, 'node_modules/playwright-core/index.mjs')).href);
  let webServer: Awaited<ReturnType<typeof preview>> | undefined;
  let browser: any;
  try {
    webServer = await preview({ root: webRoot, configFile: false, preview: {
      host: '127.0.0.1', port, strictPort: true,
      proxy: { '/api': { target: api, changeOrigin: true, xfwd: true } },
    } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
    page.setDefaultTimeout(60000);
    page.setDefaultNavigationTimeout(60000);
    const pageErrors: string[] = [];
    page.on('pageerror', (e: Error) => { pageErrors.push(e.message); });
    // This server has no Gmail module; the Gmail owner contract runs in gmailApplicationUpdatesDb.
    await page.route('**/api/v1/sources/gmail/digests*', (route: any) => route.fulfill({ json: { digests: [] } }));
    await page.context().route('**/api/v1/me', (route: any) => route.fulfill({ json: { id: signedInUser, email: 'fixture@test.invalid', display_name: 'Fixture person', default_space_id: space, created_at: new Date().toISOString(), avatar_url: null, last_login_at: null } }));
    await page.context().route('**/api/v1/me/spaces', (route: any) => route.fulfill({ json: [{ id: space, name: 'Test Space', type: 'team', role: signedInUser === user ? 'owner' : 'member', status: 'active' }] }));
    const prefs = (locale: string, theme: string) => page.evaluate(([l, t]: string[]) => { localStorage.setItem('rainver:locale', l!); localStorage.setItem('rainver:theme', t!); }, [locale, theme]);
    await page.addInitScript(() => {
      if (!localStorage.getItem('rainver:locale')) localStorage.setItem('rainver:locale', 'en');
      if (!localStorage.getItem('rainver:theme')) localStorage.setItem('rainver:theme', 'dark');
    });
    const shoot = (name: string) => page.screenshot({ path: join(shots, `standalone-${name}.png`), fullPage: true, animations: 'disabled' });
    const noOverflow = async () => expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth <= (globalThis as any).window.innerWidth)).toBe(true);
    const formatted = (date: string, locale: string) => page.evaluate(([d, l]: string[]) =>
      new Intl.DateTimeFormat(l, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)), [date, locale]);
    const shellChrome = () => page.locator('[data-shell-chrome]').count();
    // Every Project-list read the page makes: the picker reads each Space once per visit, never in a loop.
    let listReads = 0;
    page.on('request', (request: any) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/api/v1/projects' && url.searchParams.get('status') === 'active') listReads++;
    });
    const settledListReads = async (expected: number) => {
      await page.waitForTimeout(1500);
      expect(listReads).toBe(expected);
    };
    // Touch rule (coarse pointer or ≤768px): the frame's header controls are 44 CSS px tall.
    const touchTargets = async () => {
      const heights = await page.locator('[data-plugin-standalone] header :is(nav a, div > a, p > a)').evaluateAll(
        (links: any[]) => links.map(link => link.getBoundingClientRect().height));
      expect(heights.length).toBeGreaterThan(0);
      for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
    };

    await page.goto(`${base}/apply`);
    for (const copy of [
      { locale: 'en', theme: 'dark', width: 1280, open: 'Open in Rainver', nav: ['Opportunities', 'Applications', 'Supervisors', 'Materials'], deadlines: 'Deadlines', back: 'Back to list' },
      { locale: 'zh-CN', theme: 'light', width: 390, open: '在 Rainver 中打开', nav: ['机会', '申请', '导师', '材料'], deadlines: '截止日', back: '返回列表' },
    ]) {
      await prefs(copy.locale, copy.theme);
      await page.setViewportSize({ width: copy.width, height: 900 });
      // The picker lists the existing Project; the entry opens inside the standalone frame, not the Shell.
      listReads = 0;
      await page.goto(`${base}/apply`);
      const projectLink = page.getByRole('link', { name: /PhD applications 2027/ });
      await projectLink.waitFor();
      await settledListReads(1);
      await noOverflow();
      await shoot(`projects-${copy.locale}`);
      await projectLink.click();
      await page.waitForURL(standalone);
      await page.locator('h3 a').filter({ hasText: 'PhD in Computer Science' }).waitFor();
      expect(await shellChrome()).toBe(0);
      const navigation = page.locator('[data-plugin-standalone] header nav');
      expect(await navigation.getByRole('link').allTextContents()).toEqual(copy.nav);
      const open = page.getByRole('link', { name: copy.open, exact: true });
      expect(await open.getAttribute('href')).toBe(`/spaces/${space}/projects/${project}/plugins/phd_application/board`);
      if (copy.width < 768) await touchTargets();
      await noOverflow();
      await shoot(`entry-${copy.locale}`);

      // List → detail stays in the standalone entry.
      await page.locator('h3 a').filter({ hasText: 'PhD in Computer Science' }).click();
      await page.waitForURL(`${standalone}?record=${record}`);
      await page.getByRole('link', { name: copy.back, exact: true }).waitFor();
      expect(await shellChrome()).toBe(0);
      if (copy.locale === 'en') {
        await page.getByRole('button', { name: 'Edit deadline Application', exact: true }).click();
        await page.getByRole('button', { name: 'Due date', exact: true }).first().click();
        const target = page.locator(`[data-date="${day(23)}"]`);
        if (!await target.count()) await page.getByRole('button', { name: 'Next month', exact: true }).click();
        await target.click();
        await page.getByRole('button', { name: 'Save', exact: true }).first().click();
        await expect.poll(deadlineOn).toBe(day(23));
      }
      const standaloneDeadlines = page.getByRole('region', { name: copy.deadlines, exact: true });
      await standaloneDeadlines.getByText(await formatted(day(23), copy.locale), { exact: false }).waitFor();
      await noOverflow();
      await shoot(`detail-${copy.locale}`);

      // The same application, with the change, in the full Project.
      await page.getByRole('link', { name: copy.open, exact: true }).click();
      await page.waitForURL(`${full}?record=${record}`);
      await page.locator('[data-project-navigation]').waitFor();
      expect(await shellChrome()).toBeGreaterThan(0);
      const fullDeadlines = page.getByRole('region', { name: copy.deadlines, exact: true });
      await fullDeadlines.getByText(await formatted(day(23), copy.locale), { exact: false }).waitFor();
      await page.getByRole('heading', { name: 'PhD in Computer Science' }).first().waitFor();
      await noOverflow();
      await shoot(`rainver-${copy.locale}`);

      // Back in the standalone entry, its title returns to the picker, which reads the list once again.
      await page.goBack();
      await page.waitForURL(`${standalone}?record=${record}`);
      listReads = 0;
      await page.locator('[data-plugin-standalone] header p > a').click();
      await page.waitForURL(`${base}/apply`);
      await page.getByRole('link', { name: /PhD applications 2027/ }).waitFor();
      await settledListReads(1);
    }

    // Unbound during the visit: the slot's own recheck finds it, and the frame drops the Project chrome with it.
    await prefs('en', 'dark');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(standalone);
    await page.locator('[data-plugin-standalone] header nav').waitFor();
    await ok('actions/official_plugin.project_binding.unbind', { plugin_id: plugin.id, project_id: project });
    await page.evaluate(() => (globalThis as any).window.dispatchEvent(new Event('focus')));
    await page.getByText('This module is disabled or you no longer have access.', { exact: true }).waitFor();
    expect(await page.locator('[data-plugin-standalone] header nav').count()).toBe(0);
    expect(await page.getByRole('link', { name: 'Open in Rainver', exact: true }).count()).toBe(0);
    expect(await page.getByText('PhD applications 2027').count()).toBe(0);
    await shoot('unbound-en');
    await ok('actions/official_plugin.project_binding.bind', { plugin_id: plugin.id, project_id: project });

    // A Space member outside the Project: no Project name, entry links or application data, and the server refuses the same write.
    signedInUser = outsider;
    await prefs('en', 'dark');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${standalone}?record=${record}`);
    await page.getByText('This module is disabled or you no longer have access.', { exact: true }).waitFor();
    expect(await page.getByText('PhD applications 2027').count()).toBe(0);
    expect(await page.getByText('ETH Zurich').count()).toBe(0);
    expect(await page.getByRole('link', { name: 'Open in Rainver', exact: true }).count()).toBe(0);
    expect(await page.locator('[data-plugin-standalone] header nav').count()).toBe(0);
    await noOverflow();
    await shoot('no-access-en');
    await page.goto(`${base}/apply`);
    await page.getByText('No projects you can open here yet.', { exact: true }).waitFor();
    expect(await page.getByText('PhD applications 2027').count()).toBe(0);
    await shoot('no-projects-en');
    const deadline = (await db.pool.query(`SELECT id FROM plugin_phd_application.application_deadlines WHERE application_id=$1`, [record])).rows[0].id;
    const refused = await post('actions/plugin.phd_application.deadline.update', { project_id: project, deadline_id: deadline, due_on: day(30) });
    expect(refused.status).toBe(404);
    expect(await deadlineOn()).toBe(day(23));
    expect(pageErrors).toEqual([]);
  } finally {
    await browser?.close();
    const httpServer = webServer?.httpServer;
    if (httpServer) await new Promise<void>(resolve => httpServer.close(() => resolve()));
    await app.close();
  }
}, 240000);
