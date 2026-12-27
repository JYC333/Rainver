import {OperationalAlertService} from '../src/modules/notifications/operationalAlerts.js';
import {calendarModule} from '../src/modules/calendar/index.js';
import {scanPhdApplicationReminders} from '../src/modules/plugins/phdApplicationReminders.js';
import { it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { RainverPlugin } from '@rainver/protocol';
import { useTestDatabase } from './support/testDatabase.js';
import { serveBuiltWeb, signedInPerson } from './support/builtWeb.js';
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
import { roomsModule } from "../src/modules/rooms/routeModule.js";
import { agentsModule } from '../src/modules/agents/index.js';
import { agentRolesModule } from '../src/modules/agentRoles/index.js';
import { runtimeContextModule } from "../src/modules/runtimeContext/routeModule.js";
import { projectFoldersModule } from "../src/modules/projectFolders/routeModule.js";
import { projectWorkModule } from '../src/modules/projectWork/index.js';
import { agentAttentionModule } from '../src/modules/agentAttention/index.js';
import { focusAreasModule } from '../src/modules/focusAreas/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { createPluginHost } from "../src/composition/pluginHost.js";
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
// How long an edit made in the page may take to be stored. The default second is too short on a busy machine.
const saved = { timeout: 15_000 };
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

it('edits an application in the standalone entry and opens the same application in Rainver; a non-member is refused', async () => {
  await requireCurrentWebDist();
  const plugin = BUILT_IN_PLUGINS.find(p => p.id === 'phd_application') as RainverPlugin;
  const space = randomUUID(), user = randomUUID(), outsider = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project, projectName: 'PhD applications 2027', spaceType: 'household' });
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
  const app = buildModuleServer(config, [calendarModule, projectsModule, activityModule, pluginsModule, systemActionsModule, proposalsModule, roomsModule, agentsModule, agentRolesModule, runtimeContextModule, projectFoldersModule, projectWorkModule, agentAttentionModule, focusAreasModule, tasksModule]);
  createPluginHost([plugin]).activate(app, config);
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
    items: [{ kind: 'application', due_on: day(21) }],
  });
  const record = seeded.data.application_id as string;
  const deadlineOn = async () => (await db.pool.query(
    `SELECT to_char(due_on,'YYYY-MM-DD') AS due_on FROM plugin_phd_application.application_items WHERE application_id=$1 AND kind='application'`, [record],
  )).rows[0]?.due_on;

  const request = await ok('actions/plugin.phd_application.item.create',{project_id:project,application_id:record,
    kind:'supplement',label:'Certified transcript',due_on:day(1),evidence:'Requested by admissions'});
  const state = async () => (await db.pool.query(`SELECT i.state,t.status FROM plugin_phd_application.application_items i
    JOIN tasks t ON t.id=i.task_id WHERE i.id=$1`,[request.data.item_id])).rows[0];
  const calendar = async () => {
    const result = await app.inject({method:'GET',url:`/api/v1/calendar/application-tasks?start_date=${day(0)}&end_date=${day(3)}&time_zone=UTC`});
    expect(result.statusCode,result.body).toBe(200);
    return result.json().items;
  };
  expect(await calendar()).toMatchObject([{id:request.data.task_id}]);
  await scanPhdApplicationReminders(config);
  const alerts=new OperationalAlertService(db.pool);
  const emit = (title:string,payload:Record<string,unknown>,sourceTaskId?:string) => alerts.emit({
    spaceId:space,projectId:project,userId:user,kind:sourceTaskId?'phd_application_reminder':'phd_opportunity_update',
    title,message:'Private notice body',dedupeKey:randomUUID(),payload,sourceTaskId,
  });
  const shots = process.env.APPLICATIONS_VISUAL_OUT ?? '/tmp/rainver-applications-visual';
  await mkdir(shots, { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  const standalone = `${base}/spaces/${space}/apply/projects/${project}/board`;
  const full = `${base}/spaces/${space}/projects/${project}/plugins/phd_application/board`;
  const { chromium } = await import(pathToFileURL(join(webRoot, 'node_modules/playwright-core/index.mjs')).href);
  let web: Awaited<ReturnType<typeof serveBuiltWeb>> | undefined;
  let browser: any;
  try {
    web = await serveBuiltWeb(port, api, {
      ...signedInPerson(() => ({ userId: signedInUser, spaceId: space, spaceType: 'household', role: signedInUser === user ? 'owner' : 'member' })),
      // This server has no Gmail module; the Gmail owner contract runs in gmailApplicationUpdatesDb.
      '/api/v1/sources/gmail/digests': () => ({ body: { digests: [] } }),
    });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
    page.setDefaultTimeout(60000);
    page.setDefaultNavigationTimeout(60000);
    const pageErrors: string[] = [];
    page.on('pageerror', (e: Error) => { pageErrors.push(e.message); });
    const prefs = (locale: string, theme: string) => page.evaluate(([l, t]: string[]) => { localStorage.setItem('rainver:locale', l!); localStorage.setItem('rainver:theme', t!); }, [locale, theme]);
    await page.addInitScript(() => {
      if (!localStorage.getItem('rainver:locale')) localStorage.setItem('rainver:locale', 'en');
      if (!localStorage.getItem('rainver:theme')) localStorage.setItem('rainver:theme', 'dark');
    });
    const shoot = (name: string) => page.screenshot({ path: join(shots, `standalone-${name}.png`), fullPage: true, animations: 'disabled' });
    const noOverflow = async () => expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth <= (globalThis as any).window.innerWidth)).toBe(true);
    const formatted = (date: string, locale: string) => page.evaluate(([d, l]: string[]) =>
      new Intl.DateTimeFormat(l, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)), [date, locale]);
    // Today, the whole list, what is waiting and unread reminders are tabs of the one overview.
    const list = (name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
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
      { locale: 'en', theme: 'dark', width: 1280, open: 'Open in Rainver', nav: ['Overview', 'Applications', 'Opportunities', 'Supervisors', 'Materials'], deadlines: 'Deadlines', back: 'Back to list' },
      { locale: 'zh-CN', theme: 'light', width: 390, open: '在 Rainver 中打开', nav: ['工作台', '申请总表', '申请机会', '导师联系', '申请材料'], deadlines: '截止日', back: '返回列表' },
    ]) {
      if (copy.locale==='zh-CN') {
        for (const title of ['Official PhD deadline changed','PhD opportunity closed or withdrawn']) await emit(title,{application_id:record});
        for (const title of ['Application verification delayed','Official page check incomplete','Official page check restored']) await emit(title,{search_schedule:true});
        await emit('Private notice title',{application_id:randomUUID()});
      }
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
      await page.waitForURL(standalone.replace(/board$/, 'summary'));
      await page.getByRole('heading',{name:copy.locale==='en'?'Priorities':'优先处理',exact:true}).waitFor();
      await page.getByText(/ETH Zurich/).first().waitFor();
      if (copy.locale==='zh-CN') {
        await list('未读提醒');
        const unread=page.getByRole('region',{name:'未读提醒'});
        for (const label of ['官网截止时间已变更','官网已关闭或撤回该机会','调查等待时间过长','官网核实未完成','官网核实已恢复'])
          await unread.getByText(label,{exact:true}).waitFor();
        expect(await unread.locator('time').count()).toBeGreaterThanOrEqual(5);
        expect(await unread.innerText()).not.toMatch(/Private notice|Official page|Official PhD/);
        await list('今天');
      }
      await shoot('desk-'+copy.locale);
      expect(await shellChrome()).toBe(0);
      const navigation = page.locator('[data-plugin-standalone] header nav');
      expect(await navigation.getByRole('link').allTextContents()).toEqual(copy.nav);
      const open = page.getByRole('link', { name: copy.open, exact: true });
      expect(await open.getAttribute('href')).toBe(`/spaces/${space}/projects/${project}`);
      if (copy.width < 768) await touchTargets();
      await noOverflow();
      if (copy.locale === 'en') {
        await list('Unread reminders');
        const read = page.getByRole('button',{name:/Mark read/}).first();
        await read.click();
        await read.waitFor({state:'hidden'});
        expect(await state()).toMatchObject({state:'action',status:'inbox'});
        await page.getByRole('button',{name:'Pause for 24 hours'}).click();
        await page.getByRole('button',{name:'Resume',exact:true}).click();
        await page.getByRole('button',{name:'Pause for 24 hours'}).waitFor();
      }
      if (copy.locale==='en') {
        await list('Today');
        const first=page.getByRole('region',{name:'Priorities',exact:true}).getByRole('listitem').first();
        await first.getByRole('button',{name:/Snooze this/}).click();
        await first.getByRole('button',{name:'Resume this item'}).click();
        await first.getByRole('button',{name:/Snooze this/}).waitFor();
        await first.getByRole('button',{name:'Record sent'}).press('Enter');
        const evidence=page.getByLabel('Evidence of sending or receipt');
        await evidence.fill('Uploaded transcript');
        const focus=()=>page.evaluate(()=>(globalThis as any).window.dispatchEvent(new Event('focus')));
        const save=page.getByRole('button',{name:'Apply changes'});
        const summary='**/queries/plugin.phd_application.application.summary*';
        const offline=(route:any)=>route.abort();
        await page.route(summary,offline);
        await focus();
        await page.locator('button:disabled').filter({hasText:'Apply changes'}).waitFor();
        await page.unroute(summary,offline);
        expect(await evidence.inputValue()).toBe('Uploaded transcript');
        const urgent=await ok('actions/task.create',{project_id:project,title:'Call admissions first',priority:'urgent',due_at:day(-1)});
        await focus();
        // The overdue Task re-sorts the list behind the open draft, which belongs to no row. The
        // page behind a dialog has no roles, so the row is found by its markup.
        await page.locator('section li[data-tone]').first().getByText('Call admissions first').first().waitFor();
        expect(await evidence.inputValue()).toBe('Uploaded transcript');
        await page.locator('button:enabled').filter({hasText:'Apply changes'}).waitFor();
        await ok('actions/plugin.phd_application.item.update',{project_id:project,application_id:record,item_id:request.data.item_id,
          expected_revision:request.data.revision,evidence:'Changed in another tab'});
        await focus();
        await page.getByText(/This item changed or is no longer editable/).waitFor();
        expect(await evidence.inputValue()).toBe('Uploaded transcript');
        expect(await save.isDisabled()).toBe(true);
        expect(await state()).toMatchObject({state:'action',status:'inbox'});
        await shoot('draft-conflict');
        await page.getByRole('button',{name:'Discard draft'}).click();
        await emit('Project task due',{},urgent.data.task_id);
        await ok('actions/task.set_status',{task_id:urgent.data.task_id,status:'cancelled'});
        await focus();
        await list('Unread reminders');
        await page.getByText('Project task reminder',{exact:true}).waitFor({timeout:10000}).catch(async(error:Error)=>{throw new Error(await page.locator('body').innerText(),{cause:error});});
        await page.getByRole('button',{name:/Mark read/}).first().click();
        await expect.poll(async()=>(await db.pool.query("SELECT status FROM activity_records WHERE source_task_id=$1",[urgent.data.task_id])).rows[0].status, saved).toBe('archived');
        await list('Today');
        await first.getByRole('button',{name:'Record sent'}).click();
        await evidence.fill('Uploaded transcript');
        await page.getByRole('button',{name:'Apply changes'}).click();
        await expect.poll(state, saved).toMatchObject({state:'waiting',status:'done'});
        expect(await calendar()).toEqual([]);
        await open.click();
        await page.locator('[data-project-navigation]:visible').waitFor();
        await list('Waiting');
        await page.getByRole('button',{name:'Confirm received'}).waitFor();
        await shoot('parent-en');
        await page.getByRole('button',{name:'Confirm received'}).click();
        await page.getByLabel('Evidence of sending or receipt').fill('Registrar confirmed receipt');
        await page.getByRole('button',{name:'Apply changes'}).click();
        await expect.poll(state, saved).toMatchObject({state:'done',status:'done'});
        const independent = await ok('actions/task.create', {project_id:project, title:'Call the registrar'});
        // Back leaves the Project's Waiting list, then the Project for the standalone entry.
        await page.goBack();
        await page.goBack();
        await page.locator('[data-plugin-standalone]').waitFor();
        await page.reload();
        await page.getByRole('button',{name:'Record portal receipt'}).waitFor();
        const call = page.getByRole('link',{name:'Call the registrar',exact:true});
        await call.waitFor();
        await page.getByRole('button',{name:'Complete',exact:true}).click();
        await expect.poll(async () => (await db.pool.query('SELECT status FROM tasks WHERE id=$1',
          [independent.data.task_id])).rows[0]?.status, saved).toBe('done');
        await call.waitFor({state:'hidden'});
        expect(await page.getByRole('button',{name:'Confirm received'}).count()).toBe(0);
        expect(await calendar()).toEqual([]);
      }
      await navigation.getByRole('link',{name:copy.nav[1],exact:true}).click();
      await page.waitForURL(standalone);
      await page.locator('h3 a').filter({hasText:'PhD in Computer Science'}).waitFor();
      if (copy.locale==='en') {
        const search=page.getByRole('searchbox');
        await search.fill('unknown school');
        await page.getByText('No matching applications').waitFor();
        await search.fill('ETH');
        await page.locator('h3 a').filter({hasText:'PhD in Computer Science'}).waitFor();
      }
      await shoot(`entry-${copy.locale}`);

      // List → detail stays in the standalone entry.
      await page.locator('h3 a').filter({ hasText: 'PhD in Computer Science' }).click();
      await page.waitForURL(`${standalone}?record=${record}`);
      await page.getByRole('link', { name: copy.back, exact: true }).waitFor();
      expect(await shellChrome()).toBe(0);
      if (copy.locale === 'en') {
        await page.getByRole('button',{name:'Snooze this item for 24 hours'}).first().click();
        await page.getByRole('button',{name:'Resume this item'}).click();
        await page.getByRole('button',{name:'Snooze this item for 24 hours'}).first().waitFor();
        await page.getByRole('button', { name: 'Edit deadline Application', exact: true }).click();
        await page.getByRole('button', { name: 'Due date', exact: true }).first().click();
        const target = page.locator(`[data-date="${day(23)}"]`);
        if (!await target.count()) await page.getByRole('button', { name: 'Next month', exact: true }).click();
        await target.click();
        await page.getByRole('button', { name: 'Save', exact: true }).first().click();
        await expect.poll(deadlineOn, saved).toBe(day(23));
        // Until it closes, the editor shows the new date a second time.
        await page.getByRole('button', { name: 'Due date', exact: true }).waitFor({ state: 'hidden' });
      }
      const standaloneDeadlines = page.getByRole('region', { name: copy.deadlines, exact: true });
      await standaloneDeadlines.getByText(await formatted(day(23), copy.locale), { exact: false }).waitFor();
      const portalTask = async () => (await db.pool.query(`
        SELECT i.task_id,i.state,t.status FROM plugin_phd_application.application_items i
        LEFT JOIN tasks t ON t.id=i.task_id WHERE i.application_id=$1 AND i.kind='application'`, [record])).rows[0];
      if (copy.locale === 'en') {
        await standaloneDeadlines.getByRole('button', { name: 'Edit deadline Application', exact: true }).click();
        await standaloneDeadlines.getByRole('button', { name: 'Create linked task', exact: true }).click();
        await expect.poll(portalTask, saved).toMatchObject({task_id: expect.any(String), status: 'inbox'});
        // The page has read the revision the new Task left before the next edit uses it. The transcript
        // has such a link already, so only the new Task's own link shows that.
        await standaloneDeadlines.locator(`a[href$="/tasks/${(await portalTask()).task_id}"]`).waitFor();
        await standaloneDeadlines.getByRole('button', {name: 'Remove deadline Application', exact: true}).click();
        await expect.poll(portalTask, saved).toMatchObject({state: 'cancelled', status: 'cancelled'});
        await standaloneDeadlines.getByText('Cancelled', {exact: true}).waitFor();
      }
      await noOverflow();
      if (copy.locale!=='en') await standaloneDeadlines.getByRole('button',{name:/仅此事项/}).first().waitFor();
      await shoot(`detail-${copy.locale}`);

      // The same application, with the change, in the full Project.
      await page.getByRole('link', { name: copy.open, exact: true }).click();
      await page.waitForURL(`${full}?record=${record}`);
      await page.locator('[data-project-navigation]:visible').waitFor();
      expect(await shellChrome()).toBeGreaterThan(0);
      const fullDeadlines = page.getByRole('region', { name: copy.deadlines, exact: true });
      await fullDeadlines.getByText(await formatted(day(23), copy.locale), { exact: false }).waitFor();
      if (copy.locale === 'en') {
        const original = await portalTask();
        await fullDeadlines.getByRole('button', {name: 'Edit deadline Application', exact: true}).click();
        await fullDeadlines.getByRole('button', {name: 'Reopen', exact: true}).click();
        await expect.poll(portalTask, saved).toMatchObject({task_id: original.task_id, state: 'action', status: 'inbox'});
        await fullDeadlines.getByText('Action needed', {exact: true}).first().waitFor();
      }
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

    // A recorded submission blocks a misleading return to preparation in the real editor.
    await prefs('en', 'dark');
    await page.setViewportSize({ width: 1280, height: 900 });
    // The page reads twice: at first, and once more when it hears the Project's changes. The second
    // must be over before the revision moves below, or it would bring the new one to the draft.
    let summaryReads = 0;
    page.on('response', (response: any) => { if (response.url().includes('/queries/plugin.phd_application.application.summary')) summaryReads++; });
    await page.goto(standalone.replace(/board$/,'summary'));
    await expect.poll(() => summaryReads, saved).toBeGreaterThanOrEqual(2);
    const receipt=page.getByRole('button',{name:'Record portal receipt'});
    await receipt.click();
    const proof=page.getByLabel('Evidence of sending or receipt');
    await proof.fill('Stale receipt');
    const current=async()=>(await db.pool.query('SELECT status,revision,result_note FROM plugin_phd_application.applications WHERE id=$1',[record])).rows[0];
    const revision=(await current()).revision;
    // Hold the page's reads, so that after the conflict a quick retry cannot capture the stale revision again.
    const summaryRead = '**/queries/plugin.phd_application.application.summary*';
    const release = Promise.withResolvers<void>();
    const holdSummary = async (route: any) => {
      await release.promise;
      await route.continue();
    };
    await page.route(summaryRead, holdSummary);
    try {
      // Race the browser after it has captured the target, without publishing a refresh.
      await db.pool.query('UPDATE plugin_phd_application.applications SET revision=revision+1 WHERE id=$1',[record]);
      await page.getByRole('button',{name:'Apply changes'}).click();
      await page.getByText(/changed elsewhere|no longer editable/).first().waitFor();
      expect(await proof.inputValue()).toBe('Stale receipt');
      expect(await current()).toMatchObject({revision:revision+1,result_note:null});
      await page.getByRole('button',{name:'Discard draft'}).click();
      expect(await receipt.isDisabled()).toBe(true);
      await shoot('receipt-refresh');
    } finally {
      release.resolve();
      // Removing the page's last route lets its requests go on by themselves, so the held ones finish first.
      await page.unrouteAll({ behavior: 'wait' });
    }
    await receipt.click();
    await proof.fill('Portal submitted receipt');
    await page.getByRole('button',{name:'Apply changes'}).click();
    await expect.poll(current, saved).toMatchObject({status:'submitted',result_note:'Portal submitted receipt'});
    await receipt.waitFor({state:'hidden'});
    await page.getByRole('link',{name:'Open in Rainver',exact:true}).click();
    await page.locator('[data-project-navigation]:visible').waitFor();
    // Submitted, it has left Today and waits for the institution.
    await page.getByRole('heading',{name:'Priorities',exact:true}).waitFor();
    expect(await receipt.count()).toBe(0);
    await list('Waiting');
    await page.getByText(/ETH Zurich/).first().waitFor();
    await page.goto(`${standalone}?record=${record}`);
    const submitted = page.getByRole('region', {name: 'Deadlines', exact: true});
    await submitted.getByRole('button', {name: 'Edit deadline Application', exact: true}).click();
    await submitted.getByRole('button', {name: 'Save', exact: true}).waitFor();
    expect(await submitted.getByRole('button', {name: 'Reopen', exact: true}).count()).toBe(0);
    await page.locator('summary').filter({hasText: 'Progress and result'}).click();
    await page.getByRole('button', {name: 'Record', exact: true}).click();
    await page.getByText(/A recorded submission prevents returning to preparation/).waitFor();
    await shoot('recorded-submission-en');
    expect((await db.pool.query('SELECT status FROM plugin_phd_application.applications WHERE id=$1', [record])).rows)
      .toEqual([{status: 'submitted'}]);

    const independent = await ok('actions/task.create',{project_id:project,title:'Check referee availability'});
    const desk=standalone.replace(/board$/,'summary');
    await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`,[randomUUID(),space,project,outsider]);
    signedInUser=outsider;
    for (const destination of [desk,base+'/spaces/'+space+'/projects/'+project]) {
      await page.goto(destination);
      await page.getByRole('heading',{name:'Priorities',exact:true}).waitFor();
      await page.getByRole('link',{name:'Check referee availability',exact:true}).waitFor();
      expect(await page.getByRole('button',{name:'Complete',exact:true}).count()).toBe(0);
      expect(await page.getByRole('button',{name:'Record portal receipt'}).count()).toBe(0);
      await list('Waiting');
      await page.getByText('ETH Zurich',{exact:false}).first().waitFor();
    }
    const write = await post('actions/task.set_status',{task_id:independent.data.task_id,status:'done'});
    expect([403,404]).toContain(write.status);
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[project,outsider]);
    signedInUser=user;
    await page.goto(desk);
    await page.getByRole('button',{name:'Complete',exact:true}).click();
    await expect.poll(async ()=>(await db.pool.query('SELECT status FROM tasks WHERE id=$1',[independent.data.task_id])).rows[0].status, saved).toBe('done');

    // Unbinding drops the Project chrome on recheck.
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
    const item = (await db.pool.query(`SELECT id,revision FROM plugin_phd_application.application_items WHERE application_id=$1`, [record])).rows[0];
    const refused = await post('actions/plugin.phd_application.item.update', { project_id: project, application_id: record, item_id: item.id, expected_revision: item.revision, due_on: day(30) });
    expect(refused.status).toBe(404);
    expect(await deadlineOn()).toBe(day(23));
    expect(pageErrors).toEqual([]);
  } finally {
    await browser?.close();
    await web?.close();
    await app.close();
  }
}, 240000);
