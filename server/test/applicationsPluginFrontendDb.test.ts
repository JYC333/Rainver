import {notifyProjectChanged} from '../src/modules/projects/liveUpdates.js';
import {scanPhdSearchSchedules} from '../src/modules/plugins/phdSearchSchedule.js';
import {seedPhdSearchRuntime} from './support/phdSearchRuntime.js';
import {OperationalAlertService} from '../src/modules/notifications/operationalAlerts.js';
import {tasksModule} from '../src/modules/tasks/index.js';
import {activityModule} from '../src/modules/activity/index.js';
import {registerAutomationsProjectIntegration} from '../src/modules/automations/projectIntegration.js';
import {scanPhdApplicationReminders} from '../src/modules/plugins/phdApplicationReminders.js';
import { agentRolesModule } from '../src/modules/agentRoles/index.js';
import { agentsModule } from '../src/modules/agents/index.js';
import { projectFoldersModule } from '../src/modules/projectFolders/index.js';
import { projectWorkModule } from '../src/modules/projectWork/index.js';
import { agentAttentionModule } from '../src/modules/agentAttention/index.js';
import { focusAreasModule } from '../src/modules/focusAreas/index.js';
import { runtimeContextModule } from '../src/modules/runtimeContext/index.js';
import { roomsModule } from '../src/modules/rooms/index.js';
import { it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { RainverPlugin } from '@rainver/protocol';
import { useTestDatabase } from './support/testDatabase.js';
import { requireCurrentWebDist, webRoot } from './support/webDist.js';
import { seedSpaceOwnerProject, seedMainlineRoomsForAllProjects, seedConversationMessages } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { loadConfig } from '../src/config.js';
import { projectsModule } from '../src/modules/projects/index.js';
import { pluginsModule } from '../src/modules/plugins/index.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { proposalsModule, __setProposalIdentityForTests } from '../src/modules/proposals/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { PluginHost } from '../src/modules/plugins/host/index.js';
import { BUILT_IN_PLUGINS } from '../src/modules/plugins/builtInPlugins.js';
import { migrateOperationPlugin } from '../src/modules/plugins/operationMigrations.js';
import { insertInitialNoteRevision } from '../src/modules/knowledge/noteRevisionService.js';
import { markdownToPm } from '../src/modules/knowledge/noteDocument.js';

/**
 * Visual and behavioural acceptance of the bundled application management
 * package in its parent Project surface: the Project overview card beside the
 * Project goal, the Project-navigation entry, and the Area destination, against
 * the real server, PostgreSQL and the normal (non-fixture) web bundle in
 * Chromium. Screenshots go to APPLICATIONS_VISUAL_OUT (default /tmp).
 */
const db = useTestDatabase(import.meta.filename);
afterEach(() => {
  __setAuthIdentityForTests(null);
  __setProposalIdentityForTests(null);
});
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

it('renders the Applications overview card, navigation entry and Area, and writes through the Operation Core from the UI', async () => {
  await requireCurrentWebDist();
  const plugin = BUILT_IN_PLUGINS.find(p => p.id === 'phd_application') as RainverPlugin;
  expect(plugin?.operationManifest).toBeTruthy();
  const space = randomUUID(), user = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project, projectName: 'PhD applications 2027', spaceType: 'team' });
  await db.pool.query(`UPDATE projects SET goal=$2 WHERE id=$1`, [project, 'Apply to four PhD programs in systems for Fall 2027']).catch(() => {});
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query("UPDATE projects SET settings_json=$2 WHERE id=$1", [project, {overview_template: 'phd_application'}]);
  const port = await new Promise<number>(resolve => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const address = s.address() as { port: number }; s.close(() => resolve(address.port)); });
  });
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, PUBLIC_BASE_URL: `http://127.0.0.1:${port}` });
  const app = buildModuleServer(config, [projectsModule, activityModule, pluginsModule, systemActionsModule, proposalsModule, roomsModule, agentsModule, agentRolesModule, runtimeContextModule, projectFoldersModule, projectWorkModule, agentAttentionModule, focusAreasModule, tasksModule]);
  new PluginHost([plugin]).activate(app, config);
  registerAutomationsProjectIntegration();
  let signedInUser = user;
  __setAuthIdentityForTests(request => ({ spaceId: String(request.headers['x-rainver-space-id'] ?? request.headers['x-space-id'] ?? space), userId: signedInUser }));
  __setProposalIdentityForTests(() => ({ spaceId: space, userId: user }));
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${api}/api/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-space-id': space, 'idempotency-key': randomUUID() }, body: JSON.stringify(body) });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as { data: Record<string, any>; proposal_id?: string };
  };
  await migrateOperationPlugin(db.pool, plugin);
  await post(`plugins/${plugin.id}/enable`, {});
  await post('actions/official_plugin.project_binding.bind', { plugin_id: plugin.id, project_id: project });
  // One application recorded beforehand, as an Agent or another tab would have, so the overview has content.
  const seeded = await post('actions/plugin.phd_application.application.create', {
    project_id: project, institution: 'ETH Zurich', program: 'PhD in Computer Science', department: 'Systems Group', intake: 'Fall 2027',
    source: { label: 'Department call', url: 'https://example.edu/phd' }, items: [{ kind: 'application', due_on: day(21) }, { kind: 'funding', due_on: day(45) }],
  });
  const material = await post('actions/plugin.phd_application.material.add', {
    project_id: project, application_id: seeded.data.application_id, kind: 'other', required: false,
  });
  await post('actions/plugin.phd_application.material.update', {
    project_id: project, material_id: material.data.material_id, required: true,
  });
  const contact = await post('actions/plugin.phd_application.contact.create', { project_id: project, application_ids: [seeded.data.application_id], name: 'Prof. Ada Example', role: 'supervisor', email: 'ada@example.edu', affiliation: 'Systems Group' });
  await post('actions/plugin.phd_application.contact.log_event', { project_id: project, contact_id: contact.data.contact_id, occurred_on: day(-2), channel: 'email', direction: 'outbound', summary: 'Sent CV and a short research statement', response: 'awaiting', next_step: 'Follow up in two weeks' });

  const shots = process.env.APPLICATIONS_VISUAL_OUT ?? '/tmp/rainver-applications-visual';
  await mkdir(shots, { recursive: true });
  const base = `http://127.0.0.1:${port}`;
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
    // The Gmail owner and grant contract runs in gmailApplicationUpdatesDb.
    // This browser server has no Gmail module or live mailbox.
    const gmailDigests = '**/api/v1/sources/gmail/digests*';
    await page.route(gmailDigests, (route: any) => route.fulfill({json: {digests: []}}));
    // Full verification runs this browser beside the database suites.
    page.setDefaultTimeout(60000);
    page.setDefaultNavigationTimeout(60000);
    const pageErrors: string[] = [];
    page.on('pageerror', (e: Error) => { pageErrors.push(e.message); });
    page.on('response', async (r: any) => { if ((r.url().includes('/actions/plugin.phd_application') || r.url().includes('/actions/activity.archive')) && r.status() >= 400) console.error('Operation response', r.status(), await r.text()); });
    await page.context().route('**/api/v1/me', (route: any) => route.fulfill({ json: { id: signedInUser, email: 'fixture@test.invalid', display_name: 'Fixture person', default_space_id: space, created_at: new Date().toISOString(), avatar_url: null, last_login_at: null } }));
    await page.context().route('**/api/v1/me/spaces', (route: any) => route.fulfill({ json: [{ id: space, name: 'Test Space', type: 'team', role: signedInUser === user ? 'owner' : 'member', status: 'active' }] }));
    const prefs = async (locale: string, theme: string) => page.evaluate(([l, t]: string[]) => { localStorage.setItem('rainver:locale', l!); localStorage.setItem('rainver:theme', t!); }, [locale, theme]);
    await page.addInitScript(() => {
      if (!localStorage.getItem('rainver:locale')) localStorage.setItem('rainver:locale', 'en');
      if (!localStorage.getItem('rainver:theme')) localStorage.setItem('rainver:theme', 'dark');
    });
    const pulse = `${base}/spaces/${space}/projects/${project}`;
    const area = `${pulse}/plugins/phd_application/board`;
    const shoot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`), fullPage: true, animations: 'disabled' });
    // Today shows the first few priorities; the whole list, what is waiting and reminders are its other tabs.
    const prioritiesRegion = () => page.getByRole('region', {name: 'PhD overview', exact: true}).getByRole('region', {name: 'Priorities', exact: true});
    const overviewList = async (name: 'Today' | 'All to do' | 'Waiting' | 'Unread reminders') => {
      await page.getByRole('tab', {name: new RegExp(`^${name}`)}).click();
      return page.getByRole('tabpanel', {name: new RegExp(`^${name}`)});
    };
    const rowOf = (link: any) => link.locator('xpath=ancestor::*[self::li or self::section][1]');
    /** Every row of a list: long lists hold the rest behind "N more". */
    const expandRows = async (list: any) => {
      await list.getByRole('listitem').first().waitFor();
      const more = list.getByRole('button', {name: /^\d+ more$/});
      while (await more.count()) await more.first().click();
    };
    const revealIn = async (list: any, name: string | RegExp) => {
      const link = list.getByRole('link', {name, exact: true});
      await expandRows(list);
      await link.waitFor();
      return link;
    };
    const revealOverviewAction = async (name: string | RegExp) => revealIn(await overviewList('All to do'), name);
    const disclose = async (name: string) => {
      const button = page.getByRole('button', {name: new RegExp(`^${name}(\\s*\\d+)?$`)});
      if (await button.getAttribute('aria-expanded') === 'false') await button.click();
      return button.locator('..');
    };
    const noOverflow = async () => expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth <= (globalThis as any).window.innerWidth)).toBe(true);
    await page.goto(pulse);
    for (const copy of [
      {locale: 'en', theme: 'dark', width: 1280, deadline: /Submit the application · ETH Zurich · PhD in Computer Science/, detail: 'Application history', change: 'Correspondence recorded', booleanChange: 'No → Yes'},
      {locale: 'zh-CN', theme: 'light', width: 390, deadline: /ETH Zurich · PhD in Computer Science/, detail: '申请历史', change: '已记录往来', booleanChange: '否 → 是'},
    ]) {
      await prefs(copy.locale, copy.theme);
      await page.setViewportSize({width: copy.width, height: 900});
      await page.goto(pulse);
      const overview = page.getByRole('region', {name: copy.locale === 'en' ? 'PhD overview' : '博士申请概览', exact: true});
      const link = overview.getByRole('link', {name: copy.deadline}).first();
      await link.scrollIntoViewIfNeeded();
      await noOverflow();
      if (copy.width < 768) {
        const setupControls = overview.getByTestId('plugin-agent-setup').getByRole('button');
        await expect.poll(async () => (await setupControls.count())).toBeGreaterThanOrEqual(3);
        for (const control of await setupControls.all()) expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      await shoot(`history-overview-${copy.locale}`);
      await link.click();
      const history = page.getByRole('region', {name: copy.detail, exact: true});
      await history.getByText(copy.change, {exact: false}).waitFor();
      await history.getByText(copy.booleanChange, {exact: false}).waitFor();
      expect(await history.innerText()).not.toMatch(/ada@example.edu|Sent CV/);
      expect(await history.innerText()).not.toContain(user);
      await noOverflow();
      await shoot(`history-detail-${copy.locale}`);
    }
    await prefs('en', 'dark');
    await page.setViewportSize({width: 1280, height: 900});
    const reminderProject = (await post('actions/project.create', {name: 'Reminder acceptance'})).data.id;
    await post('actions/official_plugin.project_binding.bind', {plugin_id: plugin.id, project_id: reminderProject});
    const reminders = await post('actions/plugin.phd_application.application.create', {
      project_id: reminderProject, institution: 'Example College', program: 'Reminder fixture',
      items: [{kind: 'interview', due_on: day(1)}],
    });
    await scanPhdApplicationReminders(config, new Date(day(1) + 'T00:00:00Z'));
    const noticeLink = page.getByRole('link', {name: 'PhD interview coming up', exact: true});
    const reminderPulse = `${base}/spaces/${space}/projects/${reminderProject}`;
    const destination = `${reminderPulse}/plugins/phd_application/board?record=${reminders.data.application_id}`;
    await page.goto(reminderPulse);
    const pulseNotice = page.getByTestId('attention-gate').getByRole('link', {name: 'PhD interview coming up', exact: true});
    await pulseNotice.scrollIntoViewIfNeeded();
    await noOverflow();
    await shoot('reminder-pulse');
    await pulseNotice.click();
    await page.waitForURL(destination);
    await page.getByText('Reminder fixture', {exact: true}).first().waitFor();
    await page.goto(`${base}/spaces/${space}/activity?status=all&project_id=${reminderProject}`);
    await noticeLink.waitFor();
    await noOverflow();
    await shoot('reminder-inbox');
    await page.getByRole('link', {name: 'Open destination', exact: true}).click();
    await page.waitForURL(destination);
    await page.getByText('Reminder fixture', {exact: true}).first().waitFor();

    const reminderTask = await post('actions/task.create', {project_id: reminderProject, title: 'Follow up with the PhD office'});
    const emptyReminderBatch = await post('actions/plugin.phd_application.opportunity_search.save', {
      project_id: reminderProject, criteria: ['Public funding'], sources: ['https://example.edu/call'], coverage_gaps: [], results: [],
    });
    const reminderTitle = 'Funded PhD match';
    const reminderSource = 'https://example.edu/call';
    const reminderEvidence = {url: reminderSource, excerpt: 'Official requirements for the funded PhD position', evidence_ref: randomUUID()};
    const reminderVerification = {checked_at: new Date().toISOString(), status: {state: 'open', evidence: reminderEvidence},
      eligibility: reminderEvidence, funding: reminderEvidence, deadline: {kind: 'rolling', evidence: reminderEvidence}, conflicts: []};
    const reminderBatch = await post('actions/plugin.phd_application.opportunity_search.save', {
      project_id: reminderProject, criteria: ['Public funding'], sources: [reminderSource], coverage_gaps: [],
      results: [{title: reminderTitle, institution: 'Example University', reference: 'RS-1', round: 'Fall 2027',
        source: reminderSource, fit: 'strong', fit_reason: 'Relevant funded research'}],
    });
    // Restore historical evidence without depending on a live public source.
    await db.pool.query(`UPDATE plugin_phd_application.opportunity_searches SET evidence=
      jsonb_set(evidence-'outcome'-'checked_sources'-'unconfirmed_coverage', '{results,0,verification}', $2::jsonb)
      WHERE id=$1`, [reminderBatch.data.batch_id, JSON.stringify(reminderVerification)]);
    await db.pool.query(`UPDATE plugin_phd_application.opportunities SET evidence=evidence||$2::jsonb
      WHERE project_id=$1 AND evidence->>'reference'='RS-1'`, [reminderProject, JSON.stringify({verification: reminderVerification})]);
    const alerts = new OperationalAlertService(db.pool);
    await alerts.emit({spaceId: space, projectId: reminderProject, userId: user, kind: 'phd_application_reminder',
      dedupeKey: randomUUID(), title: 'Follow-up Task due', message: 'Task reminder', sourceTaskId: reminderTask.data.task_id});
    await alerts.emit({spaceId: space, projectId: reminderProject, userId: user, kind: 'phd_opportunity_update',
      dedupeKey: randomUUID(), title: 'Search batch available', message: reminderTitle, payload: {batch_id: reminderBatch.data.batch_id}});
    await alerts.emit({spaceId: space, projectId: reminderProject, userId: user, kind: 'phd_opportunity_update',
      dedupeKey: randomUUID(), title: 'Empty search batch', message: reminderTitle, payload: {batch_id: emptyReminderBatch.data.batch_id}});
    const reminderInbox = `${base}/spaces/${space}/activity?status=all&project_id=${reminderProject}`;
    await page.goto(reminderInbox);
    await page.getByRole('link', {name: 'Follow-up Task due', exact: true}).click();
    await page.waitForURL(`${reminderPulse}/tasks/${reminderTask.data.task_id}`);
    await page.getByText('Follow up with the PhD office', {exact: true}).first().waitFor();
    await page.goto(reminderInbox);
    const snapshotRead = page.waitForResponse((response: any) => response.url().includes('source_type=operational_alert'));
    await page.getByRole('link', {name: 'Search batch available', exact: true}).click();
    await page.waitForURL(base + reminderBatch.data.href);
    await page.getByRole('heading', {name: 'Search results', exact: true}).waitFor();
    const reminderStatus = async (title: string) => (await db.pool.query(
      'SELECT status FROM activity_records WHERE project_id=$1 AND title=$2',
      [reminderProject, title],
    )).rows[0]?.status;
    await page.getByRole('link', {name: reminderTitle, exact: true}).scrollIntoViewIfNeeded();
    const snapshot = await snapshotRead;
    expect(snapshot.ok(), await snapshot.text()).toBe(true);
    expect(await snapshot.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({title: 'Search batch available', content: reminderTitle, target_path: expect.stringContaining('batch=')}),
    ]));
    await expect.poll(() => reminderStatus('Search batch available')).toBe('archived');
    await page.goto(base + emptyReminderBatch.data.href);
    await page.getByRole('heading', {name: 'Search results', exact: true}).waitFor();
    expect(await reminderStatus('Empty search batch')).toBe('raw');
    expect(await reminderStatus('Follow-up Task due')).toBe('raw');

    await alerts.emit({spaceId: space, projectId: reminderProject, userId: user, kind: 'phd_opportunity_update',
      dedupeKey: randomUUID(), title: 'Search batch in list', message: reminderTitle, payload: {batch_id: reminderBatch.data.batch_id}});
    await page.goto(`${reminderPulse}/plugins/phd_application/opportunities`);
    await page.getByRole('heading', {name: 'Opportunity results'}).waitFor();
    await page.getByRole('link', {name: reminderTitle, exact: true}).scrollIntoViewIfNeeded();
    await expect.poll(() => reminderStatus('Search batch in list')).toBe('archived');
    expect(await reminderStatus('Empty search batch')).toBe('raw');
    expect(await reminderStatus('Follow-up Task due')).toBe('raw');


    const nav = (name: string) => page.getByRole('navigation', { name }).getByRole('link', { name: name === 'Project navigation' ? 'Applications' : '申请总表', exact: true });

    await post(`plugins/${plugin.id}/disable`, {});
    await page.goto(reminderInbox);
    await noticeLink.click();
    await page.waitForURL((url: URL) => /^\/spaces\/[^/]+\/activity\/[^/]+$/.test(url.pathname));
    await page.getByRole('heading', {name: 'PhD interview coming up', exact: true}).waitFor();
    await post(`plugins/${plugin.id}/enable`, {});
    for (const [locale, theme, width, action, name] of [
      ['en', 'dark', 1280, 'PhD application', 'Project name'],
      ['zh-CN', 'light', 390, '博士申请', '项目名称'],
      ['en', 'light', 1280, 'PhD application', 'Project name'],
      ['zh-CN', 'dark', 390, '博士申请', '项目名称'],
    ] as const) {
      await page.goto(`${base}/spaces/${space}/projects`);
      await prefs(locale, theme);
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      const createTitle = locale === 'en' ? 'New project' : '新建项目';
      const newProject = page.getByRole('button', { name: createTitle, exact: true });
      await newProject.scrollIntoViewIfNeeded();
      await noOverflow();
      await shoot(`creation-entry-${locale}-${theme}-${width}`);
      await newProject.click();
      const dialog = page.getByRole('dialog', { name: createTitle });
      const types = dialog.getByRole('group', { name: locale === 'en' ? 'Project type' : '项目类型' });
      const standard = types.getByRole('button', {name: locale === 'en' ? 'Standard project' : '普通项目'});
      await standard.waitFor();
      expect(await standard.getAttribute('aria-pressed')).toBe('true');
      expect(await dialog.getByRole('textbox').count()).toBe(1);
      await shoot(`creation-type-${locale}-${theme}-${width}`);
      await types.getByRole('button', {name: action, exact: true}).click();
      await dialog.getByLabel(name, { exact: false }).fill('Doctoral opportunity search');
      expect(await dialog.getByRole('textbox').count()).toBe(1);
      await noOverflow();
      await shoot(`creation-dialog-${locale}-${theme}-${width}`);
      if (locale === 'en' && theme === 'dark') {
        await dialog.getByRole('button', { name: 'Create project', exact: true }).click();
        await page.getByRole('heading', { name: 'Priorities', exact: true }).waitFor();
        await page.getByText('Nothing needs handling right now.', { exact: true }).waitFor();
        await page.getByText('Nothing is scheduled in the next 7 days.', { exact: true }).waitFor();
        await page.getByText('No later dates are recorded.', { exact: true }).waitFor();
        // An empty week stays compact; a day chosen from the keyboard shows its own heading and empty state.
        await disclose('By day, next 7 days');
        expect(await page.getByText('Nothing scheduled', { exact: true }).count()).toBe(0);
        const emptyDay = page.getByRole('group', { name: 'Next 7 days', exact: true }).getByRole('button').nth(3);
        await emptyDay.focus();
        await page.keyboard.press('Enter');
        expect(await emptyDay.getAttribute('aria-pressed')).toBe('true');
        const emptySection = page.locator(`[id="${await emptyDay.getAttribute('aria-controls')}"]`);
        await emptySection.getByRole('heading', { level: 3 }).waitFor();
        await emptySection.getByText('Nothing scheduled', { exact: true }).waitFor();
        await shoot('dedicated-empty-overview-day-located');
        await page.getByText('No open opportunities outside your applications.', { exact: true }).waitFor();
        // A Team Space has no Calendar, so the agenda offers no Calendar entry.
        expect(await page.getByRole('link', { name: 'Open in Calendar' }).count()).toBe(0);
        await noOverflow();
        await shoot('dedicated-empty-overview');
        await page.getByRole('button', {name: 'Find opportunities with the assistant'}).click();
        await page.getByText(/^New messages go to /).waitFor();
        await noOverflow();
        await shoot('dedicated-assistant-chat');
        const chatPage = page.url();
        const dedicatedProject = new URL(chatPage).pathname.split('/').pop()!;
        const {rows: [assistant]} = await db.pool.query<{id: string}>(`
          SELECT a.id FROM agents a JOIN project_agent_links l ON l.agent_id=a.id AND l.space_id=a.space_id
          WHERE a.space_id=$1 AND l.project_id=$2 AND a.source_role_id='phd_application.assistant'`, [space, dedicatedProject]);

        const dedicatedBase = `${base}/spaces/${space}/projects/${dedicatedProject}`;
        await page.goto(`${dedicatedBase}/plugins/phd_application/contacts`);
        await page.getByRole('button', { name: 'Add contact', exact: true }).click();
        await page.getByLabel('Name', { exact: true }).fill('Prof. Before Application');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        const standalone = page.getByRole('listitem').filter({ hasText: 'Prof. Before Application' });
        await standalone.getByRole('button', { name: 'History (0)', exact: true }).click();
        await standalone.getByLabel('What happened', { exact: true }).fill('Discussed labs before applying');
        await standalone.getByRole('button', { name: 'Record contact', exact: true }).click();
        await standalone.locator('ol').getByText('Discussed labs before applying', { exact: true }).waitFor();
        expect((await db.pool.query('SELECT count(*)::int AS n FROM plugin_phd_application.applications WHERE project_id=$1', [dedicatedProject])).rows[0].n).toBe(0);
        await shoot('standalone-supervisor-desktop-dark-en');

        const officialUrl = 'https://example.edu/call';
        const dedicated = await post('actions/plugin.phd_application.opportunity_search.save', {
          project_id: dedicatedProject, criteria: ['Systems'], sources: [officialUrl], coverage_gaps: [],
          results: [{institution: 'Example University', title: 'Systems call', reference: 'SYS27', round: '2027',
            source: officialUrl, fit: 'possible', fit_reason: 'Systems research'}],
        });
        const verified = {url: officialUrl, excerpt: 'Open and funded; applications close this week.', evidence_ref: randomUUID()};
        await db.pool.query(`UPDATE plugin_phd_application.opportunities SET evidence=evidence||$2::jsonb WHERE project_id=$1`, [
          dedicatedProject, JSON.stringify({ fit: 'strong', verification: {
            checked_at: new Date().toISOString(), status: {state: 'open', evidence: verified}, eligibility: verified,
            funding: verified, deadline: {kind: 'fixed', at: new Date(Date.now() + 3 * 86_400_000).toISOString(), evidence: verified}, conflicts: [],
          } }),
        ]);
        await page.goto(dedicatedBase);
        const dedicatedOverview = page.getByRole('region', {name: 'PhD overview', exact: true});
        await prioritiesRegion().getByText(/Verified strong match/).waitFor();
        // The verified strong match closing within 7 days is promoted as the first thing to do; New opportunities keeps its own entry.
        await prioritiesRegion().getByRole('listitem').first()
          .getByRole('link', {name: 'Decide whether to apply · Systems call', exact: true}).waitFor();
        // Coming up counts what Priorities already shows instead of repeating it; its day view keeps every date.
        const comingUp = dedicatedOverview.getByRole('region', {name: 'Coming up', exact: true});
        await comingUp.getByText(/1 more/).waitFor();
        expect(await comingUp.getByRole('link', {name: /Systems call/}).count()).toBe(0);
        await disclose('By day, next 7 days');
        await comingUp.getByRole('link', {name: 'Decide whether to apply · Systems call', exact: true}).waitFor();
        await disclose('New opportunities');
        expect(await dedicatedOverview.getByText('Recurring opportunity search is paused.').count()).toBe(0);
        await shoot('overview-urgent-first-desktop');
        await dedicatedOverview.getByRole('link', {name: 'Systems call', exact: true}).click();
        await page.getByRole('heading', {name: 'Systems call', exact: true}).waitFor();
        await page.goto(base + dedicated.data.href);
        await page.locator('summary').getByText('Recurring search', {exact: true}).click();
        await page.getByRole('button', {name: 'Schedule this search'}).click();
        const zone = page.getByRole('textbox', {name: /Time zone/});
        const confirm = page.getByRole('button', {name: 'Confirm schedule'});
        await page.getByText('Set up a host-bound runtime-native execution profile for this assistant before scheduling.').waitFor();
        expect(await confirm.isDisabled()).toBe(true);
        await shoot('recurring-search-readiness');
        await seedPhdSearchRuntime(db.pool, space, assistant!.id);
        await page.getByRole('button', {name: 'Check readiness again'}).click();
        await page.getByText('An unattended search runtime is configured.', {exact: false}).waitFor();
        await zone.fill('Invalid/Zone');
        await confirm.click();
        await page.getByText('Choose a valid IANA time zone.').waitFor();
        await zone.fill('Europe/London');
        await confirm.click();
        await page.getByText(/Active · Mondays at 09:00 · Europe/).waitFor();
        await noOverflow();
        await shoot('recurring-search-active');
        const exploratoryBatch = await post('actions/plugin.phd_application.opportunity_search.save', {
          project_id: dedicatedProject, scope_kind: 'exploratory', criteria: ['Explore public UK systems calls'], sources: [officialUrl],
          coverage_gaps: [], results: [],
        });
        await page.setViewportSize({width: 390, height: 844});
        await page.goto(base + exploratoryBatch.data.href);
        await page.locator('summary').getByText('Recurring search', {exact: true}).click();
        await page.getByRole('button', {name: 'Schedule this search'}).click();
        expect(await page.getByRole('button', {name: 'Search scope'}).textContent()).toContain('Bounded exploration');
        await page.getByText('Search scope · Focused search → Bounded exploration').waitFor();
        await page.getByText('Search scope · Focused search → Bounded exploration').scrollIntoViewIfNeeded();
        await noOverflow();
        await shoot('recurring-search-scoped-batch-phone');
        await page.getByRole('button', {name: 'Cancel', exact: true}).click();
        await page.setViewportSize({width: 1280, height: 900});
        const draftResponse = await app.inject({
          method: 'GET',
          url: `/api/v1/queries/plugin.phd_application.opportunity_schedule.draft?input=${encodeURIComponent(JSON.stringify({
            project_id: dedicatedProject, scope_kind: 'exploratory', criteria: ['Explore systems and security', 'UK funding'],
          }))}`,
        });
        expect(draftResponse.statusCode).toBe(200);
        const draftHref = draftResponse.json().data.href;
        const {rows: [conversation]} = await db.pool.query<{id: string; room_id: string}>(
          "SELECT id,room_id FROM sessions WHERE space_id=$1 AND project_id=$2 AND room_id IS NOT NULL ORDER BY created_at DESC,id LIMIT 1",
          [space, dedicatedProject]);
        expect(conversation?.id).toBeTruthy();
        const messageId = randomUUID();
        await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,created_at)
          VALUES($1,$2,$3,$4,'assistant',$5,'{}',1,'/',now())`,
        [messageId, space, conversation!.id, assistant!.id, `[Review the recurring search plan](${draftHref})`]);
        await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1', [conversation!.id, messageId]);
        await page.goto(`${dedicatedBase}/rooms?room=${conversation!.room_id}&conversation=${conversation!.id}`);
        const chatLink = page.getByRole('button', {name: 'Review the recurring search plan'});
        await chatLink.waitFor();
        await page.getByText(/^Route not found/).waitFor({state: 'hidden'});
        await noOverflow();
        await shoot('recurring-search-conversation');
        const [reviewPage] = await Promise.all([page.context().waitForEvent('page'), chatLink.click()]);
        await reviewPage.getByRole('heading', {name: 'Review search plan'}).waitFor();
        await reviewPage.getByText('Proposed criteria, in order', {exact: true}).locator('..')
          .getByText('Explore systems and security', {exact: true}).waitFor();
        await reviewPage.getByText('Current criteria, in order', {exact: true}).locator('..')
          .getByText('Systems', {exact: true}).waitFor();
        await reviewPage.getByText('Search scope · Focused search → Bounded exploration').waitFor();
        await reviewPage.getByRole('textbox', {name: /Time zone/}).fill('Asia/Shanghai');
        await reviewPage.screenshot({path: join(shots, 'recurring-search-diff-desktop.png'), fullPage: true, animations: 'disabled'});
        await reviewPage.getByRole('button', {name: 'Confirm schedule'}).click();
        await reviewPage.getByText(/Active · Mondays at 09:00 · Asia/).waitFor();
        await reviewPage.getByText('An immediate search was requested.').waitFor();
        await reviewPage.close();
        await page.goto(dedicatedBase + '/plugins/phd_application/opportunities');
        await page.getByRole('link', {name: 'Search directions', exact: true}).waitFor();
        expect(await page.getByRole('button', {name: 'Pause search'}).count()).toBe(0);
        await noOverflow();
        await shoot('search-directions-entry-desktop');
        await page.getByRole('link', {name: 'Search directions', exact: true}).click();
        await page.getByRole('heading', {name: 'Search directions', exact: true}).waitFor();
        await page.getByText('Explore systems and security', {exact: true}).waitFor();
        await page.getByText('An immediate search was requested.').waitFor();
        await page.getByRole('button', {name: 'Pause search'}).click();
        await page.getByText(/Paused · Mondays at 09:00/).waitFor();
        await page.getByRole('button', {name: 'Resume search'}).click();
        await page.getByRole('button', {name: 'Run now'}).click();
        await page.getByText('An immediate search was requested.').waitFor();
        await page.getByRole('button', {name: 'Pause search'}).click();
        await page.getByText(/Paused · Mondays at 09:00/).waitFor();
        await shoot('recurring-search-paused');
        await page.goto(dedicatedBase);
        await page.getByText('Recurring opportunity search is paused.', {exact: true}).waitFor();
        await shoot('overview-search-paused-desktop');
        await page.getByRole('region', {name: 'PhD overview', exact: true}).getByRole('link', {name: 'Needs attention', exact: true}).click();
        await page.getByRole('button', {name: 'Resume search'}).waitFor();
        await prefs('zh-CN', 'light');
        await page.setViewportSize({width: 390, height: 844});
        await page.goto(base + draftHref);
        await page.getByRole('heading', {name: '确认搜索计划'}).waitFor();
        await page.getByRole('heading', {name: '确认搜索计划'}).scrollIntoViewIfNeeded();
        await shoot('recurring-search-review-phone-top');
        await page.getByRole('button', {name: '确认调度'}).scrollIntoViewIfNeeded();
        await noOverflow();
        await shoot('recurring-search-review-phone');
        await page.getByRole('textbox', {name: /时区/}).fill('Europe/London');
        await page.getByRole('button', {name: '确认调度'}).click();
        await page.getByText(/已启用 · 每周一 09:00 · Europe/).waitFor();
        await page.getByText('已请求立即搜索。').waitFor();
        await shoot('recurring-search-confirmed-phone');
        await page.getByRole('link', {name: '返回机会', exact: true}).click();
        await page.getByRole('link', {name: '搜索方向', exact: true}).waitFor();
        await noOverflow();
        await shoot('search-directions-entry-phone');
        await page.getByRole('link', {name: '搜索方向', exact: true}).click();
        await page.getByRole('heading', {name: '搜索方向', exact: true}).waitFor();
        await page.getByText(/已启用 · 每周一 09:00 · Europe/).waitFor();
        await noOverflow();
        await shoot('search-directions-management-phone');


        const due = (await db.pool.query<{next_run_at: Date}>(
          "SELECT next_run_at FROM scheduler_tasks WHERE task_type='phd_opportunity_search' AND metadata_json->>'project_id'=$1",
          [dedicatedProject])).rows[0]!.next_run_at;
        await scanPhdSearchSchedules(config, due);
        await db.pool.query("UPDATE runs SET status='failed',ended_at=$2 WHERE project_id=$1 AND trigger_origin='automation'",
          [dedicatedProject, new Date(+due + 1000)]);
        await scanPhdSearchSchedules(config, new Date(+due + 2000));
        await page.getByText('本轮结束时未保存结果。请检查助手的运行环境和公开网页访问。').waitFor();
        await noOverflow();
        await shoot('recurring-search-failed-phone');
        await page.goto(base + dedicated.data.href);
        await page.locator('summary').getByText('定时搜索', {exact: true}).click();
        const historyButton = page.getByRole('button', {name: '定时执行此搜索'});
        await historyButton.scrollIntoViewIfNeeded();
        await shoot('recurring-search-history-entry-phone');
        await historyButton.click();
        const phoneScope = page.getByRole('button', {name: '搜索范围'});
        const phoneCriteria = page.getByRole('textbox', {name: '实际搜索条件'});
        expect(await phoneScope.textContent()).toContain('聚焦搜索');
        expect(await phoneCriteria.inputValue()).toBe('Systems');
        await page.getByText('搜索范围 · 有明确范围的探索 → 聚焦搜索').waitFor();
        await page.getByText(/草案沿用历史批次的条件/).waitFor();
        const before = page.getByText('当前条件（按顺序）', {exact: true}).locator('..');
        const after = page.getByText('拟用条件（按顺序）', {exact: true}).locator('..');
        expect(await before.getByRole('listitem').allTextContents()).toEqual(['Explore systems and security', 'UK funding']);
        expect(await after.getByRole('listitem').allTextContents()).toEqual(['Systems']);
        const beforeBox = (await before.boundingBox())!;
        const afterBox = (await after.boundingBox())!;
        expect(afterBox.y).toBeGreaterThanOrEqual(beforeBox.y + beforeBox.height);
        await after.scrollIntoViewIfNeeded();
        await noOverflow();
        await shoot('recurring-search-history-diff-phone');
        await page.getByRole('button', {name: '取消', exact: true}).click();
        await page.getByRole('button', {name: '修改调度'}).click();
        expect(await phoneScope.textContent()).toContain('有明确范围的探索');
        await page.getByText(/写明拟探索的公开方向/).waitFor();
        await phoneCriteria.fill('UK funding\nExplore systems and security');
        expect(await after.getByRole('listitem').allTextContents()).toEqual(['UK funding', 'Explore systems and security']);
        await after.scrollIntoViewIfNeeded();
        await noOverflow();
        await shoot('recurring-search-exploration-diff-phone');
        await page.getByRole('button', {name: '取消', exact: true}).click();
        await prefs('en', 'dark');
        await page.setViewportSize({width: 1280, height: 900});
        await page.goto(base + dedicated.data.href);
        await page.locator('summary').getByText('Recurring search', {exact: true}).click();
        const criteriaField = page.getByRole('textbox', {name: 'Criteria used'});
        await page.getByRole('button', {name: 'Change schedule'}).click();
        expect(await criteriaField.inputValue()).toBe('Explore systems and security\nUK funding');
        await criteriaField.fill('UK funding\nExplore systems and security');
        const ordered = (label: string) => page.getByText(label, {exact: true}).locator('..').getByRole('listitem').allTextContents();
        expect(await ordered('Current criteria, in order')).toEqual(['Explore systems and security', 'UK funding']);
        expect(await ordered('Proposed criteria, in order')).toEqual(['UK funding', 'Explore systems and security']);
        await page.getByRole('button', {name: 'Cancel', exact: true}).click();
        await page.getByRole('button', {name: 'Schedule this search'}).click();
        expect(await criteriaField.inputValue()).toBe('Systems');
        await page.getByText(/This draft uses the historical batch’s criteria and scope\. Confirming replaces/).waitFor();
        await page.getByRole('button', {name: 'Cancel', exact: true}).click();
        await page.getByRole('link', {name: 'Systems call', exact: true}).click();
        await page.getByRole('button', {name: 'Prepare outreach', exact: true}).click();
        await page.getByRole('button', {name: 'Research with the assistant', exact: true}).click();
        await page.getByText(/^New messages go to .*PhD Application Assistant/).waitFor();
        await shoot('dedicated-outreach-assistant');
        for (const [outcome, label, gaps] of [
          ['search_limited', 'Search limited', []],
          ['coverage_incomplete', 'Coverage incomplete', ['A department was inaccessible']],
          ['completed', 'This search recorded zero results.', []],
        ] as const) {
          const empty = await post('actions/plugin.phd_application.opportunity_search.save', {
            project_id: dedicatedProject, criteria: ['Funded systems'], sources: [officialUrl], coverage_gaps: gaps, results: [],
          });
          expect(empty.data.outcome).toBe('search_limited');
          if (outcome !== 'search_limited') {
            // Browser rendering fixtures. Trusted settlement is exercised through
            // the real Run tool and extractor in applicationsPluginDb.test.ts.
            await db.pool.query(`UPDATE plugin_phd_application.opportunity_searches
              SET evidence=(evidence-'unconfirmed_coverage')||$2::jsonb WHERE id=$1`, [empty.data.batch_id, JSON.stringify({
              outcome, coverage_gaps: gaps, checked_sources: [{url: officialUrl, evidence_ref: randomUUID(), captured_at: new Date().toISOString()}],
            })]);
          }
          await page.goto(dedicatedBase + '/plugins/phd_application/opportunities?view=history');
          const entry = page.getByRole('link', {name: new RegExp(`Funded systems.*${outcome === 'completed' ? '0 results' : label}`) }).first();
          await entry.waitFor();
          expect(await entry.getAttribute('href')).toContain(empty.data.batch_id);
          expect(await entry.textContent()).toContain(outcome === 'search_limited' ? '0 unverified leads' : '0 results');
          if (outcome === 'search_limited') await shoot('recurring-search-limited-list-desktop');
          await entry.click();
          await page.getByRole('heading', {name: /Search results/}).waitFor();
          await page.getByText(label, {exact: true}).waitFor();
          if (outcome !== 'completed') expect(await page.getByText('This search recorded zero results.', {exact: true}).count()).toBe(0);
          if (gaps.length) {
            await page.getByText('Criteria, sources and coverage', {exact: true}).click();
            await page.getByText(gaps[0], {exact: true}).waitFor();
          }
          await noOverflow();
          await shoot(`recurring-search-${outcome}-desktop`);
          if (outcome === 'search_limited') {
            await page.getByText(/Retry with a public official vacancy page/).waitFor();
            await prefs('zh-CN', 'light');
            await page.setViewportSize({width: 390, height: 844});
            await page.goto(dedicatedBase + '/plugins/phd_application/opportunities?view=history');
            const limitedLink = page.getByRole('link', {name: /Funded systems.*0 条未核实线索.*搜索受限/});
            await limitedLink.waitFor();
            await shoot('recurring-search-limited-list-phone');
            await limitedLink.click();
            await page.getByText(/请用公开的官方职位页面或 PDF 重试/).waitFor();
            await page.getByText('搜索受限', {exact: true}).waitFor();
            await page.getByText('搜索条件、来源和覆盖缺口', {exact: true}).click();
            await page.getByText('原文未确认', {exact: false}).waitFor();
            await page.getByText('部分页面或候选项目的核验项缺少可确认的原文。', {exact: true}).waitFor();
            await noOverflow();
            await shoot('recurring-search-limited-phone');
            await prefs('en', 'dark');
            await page.setViewportSize({width: 1280, height: 900});
          }
        }
      }
    }
    await prefs('en', 'dark');
    await page.setViewportSize({ width: 1280, height: 900 });

    const existingOpportunities = pulse + '/plugins/phd_application/opportunities';
    await page.goto(existingOpportunities);
    await page.getByRole('button', {name: 'Set up', exact: true}).click();
    const setup = page.getByTestId('plugin-agent-setup');
    await setup.getByRole('button', {name: 'Set up', exact: true}).click();
    const placed = setup.getByText(/PhD Application Assistant works in /);
    const share = page.getByRole('button', {name: 'Share in this Room', exact: true});
    await placed.or(share).first().waitFor();
    if (await share.isVisible()) await share.click();
    await placed.waitFor();
    const {rows: [existingPlacement]} = await db.pool.query<{room_id: string; agent_id: string}>(`
      SELECT r.id AS room_id,a.id AS agent_id FROM rooms r
      JOIN room_agent_members m ON m.room_id=r.id AND m.space_id=r.space_id AND m.status='active'
      JOIN agents a ON a.id=m.agent_id AND a.space_id=r.space_id AND a.source_role_id='phd_application.assistant'
      WHERE r.project_id=$1 AND r.space_id=$2 AND r.is_mainline AND r.status='active'`, [project, space]);
    expect(existingPlacement).toBeDefined();
    const {data: {session_id: existingSession}} = await post('actions/room.conversation.create', {room_id: existingPlacement!.room_id});
    const existingDraft = await app.inject({
      method: 'GET',
      url: `/api/v1/queries/plugin.phd_application.opportunity_schedule.draft?input=${encodeURIComponent(JSON.stringify({
        project_id: project, scope_kind: 'specific', criteria: ['Systems PhDs in Europe'],
      }))}`,
    });
    expect(existingDraft.statusCode).toBe(200);
    await seedConversationMessages(db.pool, {space, session: existingSession, messages: [{
      id: randomUUID(), role: 'assistant', senderAgentId: existingPlacement!.agent_id,
      content: `[Review the existing Project plan](${existingDraft.json().data.href})`,
    }]});
    await page.setViewportSize({width: 390, height: 844});
    await page.goto(existingOpportunities);
    await page.getByRole('button', {name: 'Find opportunities with the assistant', exact: true}).scrollIntoViewIfNeeded();
    await shoot('existing-project-opportunities-entry-phone');
    await page.getByRole('button', {name: 'Find opportunities with the assistant', exact: true}).click();
    await page.getByText(/^New messages go to .*PhD Application Assistant/).waitFor();
    await noOverflow();
    await shoot('existing-project-assistant-chat-phone');
    const [existingReview] = await Promise.all([
      page.context().waitForEvent('page'),
      page.getByRole('button', {name: 'Review the existing Project plan'}).click(),
    ]);
    await existingReview.setViewportSize({width: 390, height: 844});
    await existingReview.getByRole('heading', {name: 'Review search plan'}).waitFor();
    expect(await existingReview.getByRole('textbox', {name: 'Criteria used'}).inputValue()).toBe('Systems PhDs in Europe');
    expect(await existingReview.evaluate(() => (globalThis as any).document.documentElement.scrollWidth <= 390)).toBe(true);
    await existingReview.screenshot({path: join(shots, 'existing-project-plan-phone.png'), fullPage: true, animations: 'disabled'});
    await existingReview.close();
    await page.setViewportSize({width: 1280, height: 900});

    const source = 'https://example.edu/doctoral/opening';
    const evidence = {url: source, excerpt: 'Accepting applications for this intake'};
    const verification = {checked_at: new Date(Date.now() - 60_000).toISOString(), status: {state: 'open', evidence},
      eligibility: {...evidence, excerpt: 'Degree in computing'}, funding: {...evidence, excerpt: 'Three-year scholarship'},
      deadline: {kind: 'fixed', at: '2099-01-01T01:30:00+00:00', evidence: {...evidence, excerpt: 'Applications close January 1 at 01:30 UTC'}}, conflicts: []};
    const search = await post('actions/plugin.phd_application.opportunity_search.save', {
      project_id: project, criteria: ['Distributed systems'], sources: [source], coverage_gaps: [], results: [
        {institution: 'Example University', title: 'Distributed Systems PhD', reference: 'DS-10', round: 'Fall 2027',
          source, fit: 'strong', fit_reason: 'Systems research', verification},
      ],
    });
    // Restore the pre-reference record shape to cover the old batch UI.
    expect(search.data.outcome).toBe('search_limited');
    await db.pool.query(`UPDATE plugin_phd_application.opportunity_searches SET evidence=
      jsonb_set(evidence-'outcome'-'checked_sources'-'unconfirmed_coverage', '{results,0,verification}', $2::jsonb)
      WHERE id=$1`, [search.data.batch_id, JSON.stringify(verification)]);
    await db.pool.query(`UPDATE plugin_phd_application.opportunities SET evidence=evidence||$2::jsonb
      WHERE project_id=$1 AND evidence->>'reference'='DS-10'`, [project, JSON.stringify({verification, fit: 'strong'})]);
    await post('actions/task.create', { project_id: project, title: 'Confirm referee availability' });
    const opportunityListQuery = /\/queries\/plugin\.phd_application\.opportunity\.list(?:\?|$)/;
    await page.route(opportunityListQuery, (route: any) => route.fulfill({status: 503, json: {message: 'Fixture read unavailable'}}));
    await page.goto(pulse);
    await page.getByRole('link', { name: 'Confirm referee availability', exact: true }).waitFor();
    const overview = page.getByRole('region', {name: 'PhD overview', exact: true});
    const retryOverview = overview.getByRole('button', {name: 'Retry', exact: true});
    await retryOverview.waitFor();
    await noOverflow();
    await shoot('overview-retry');
    await page.unroute(opportunityListQuery);
    await retryOverview.click();
    await overview.getByRole('link', {name: 'Distributed Systems PhD'}).waitFor();
    await overview.getByRole('link', { name: 'View opportunities', exact: true }).click();
    await page.getByRole('button', {name: /^Needs verification \d+$/}).click();
    await page.getByText('Example University · Fall 2027').waitFor();
    await noOverflow();
    await shoot('desktop-opportunities-list');
    await page.getByRole('link', {name: 'Search history', exact: true}).click();
    await page.getByRole('link', { name: /Distributed systems.*1 result/ }).click();
    await page.waitForURL(base + search.data.href);
    const firstObservation = page.getByRole('link', {name: 'Distributed Systems PhD', exact: true});
    await firstObservation.waitFor();
    await page.getByText('Three-year scholarship', { exact: false }).waitFor();
    await noOverflow();
    await shoot('desktop-search-preview');
    await firstObservation.click();
    await page.getByText('Historical evidence', {exact: false}).first().waitFor();
    await page.getByText(/Dec 31, 2098, 5:30 PM/).waitFor();
    await page.getByRole('link', { name: 'Back to list', exact: true }).click();
    await firstObservation.waitFor();
    await page.getByRole('link', { name: 'Back to list', exact: true }).click();
    await page.getByRole('heading', { name: 'Recent searches', exact: true }).waitFor();
    await page.goto(`${pulse}/plugins/phd_application/opportunities?batch=${randomUUID()}`);
    await page.getByRole('alert').filter({hasText: 'This search batch could not be found.'}).waitFor();
    await page.getByRole('link', {name: 'Back to list', exact: true}).click();

    // Desktop, dark, English: the overview card in its parent Project surface, then the entry and destination.
    await page.goto(pulse);
    await prioritiesRegion().getByRole('link', { name: /Submit the application · ETH Zurich · PhD in Computer Science/ }).waitFor();
    await nav('Project navigation').waitFor();
    await shoot('desktop-parent-dark-en');
    // The Project navigation beside the overview opens its Area.
    expect(await nav('Project navigation').getAttribute('href')).toBe(new URL(area).pathname);
    await nav('Project navigation').click();
    await page.waitForURL(area);
    const selectDueDate = async (date: string) => {
      await page.getByRole('button', {name: 'Due date', exact: true}).first().click();
      const target = page.locator(`[data-date="${date}"]`);
      if (!await target.count()) await page.getByRole('button', {name: 'Next month', exact: true}).click();
      await target.click();
    };
    const expand = (name: string) => page.locator('summary').filter({hasText: name}).click();
    await page.getByRole('button', { name: 'New application', exact: true }).waitFor();
    // The applications entry has program and funding tabs; materials and contacts are separate entries.
    expect(await page.getByRole('tab').allTextContents()).toEqual(['Programs', 'Scholarships & funding']);
    expect(await page.getByRole('tab', { name: 'Programs', exact: true }).getAttribute('aria-selected')).toBe('true');
    const group = (name: string) => page.getByRole('region', { name, exact: true });
    await group('ETH Zurich').getByRole('heading', { name: 'PhD in Computer Science', exact: true }).waitFor();
    await shoot('desktop-area-dark-en');
    await noOverflow();

    // Create from the UI: the same declared operation an Agent calls.
    await page.getByRole('button', { name: 'New application', exact: true }).click();
    await page.getByLabel('University or institution', { exact: true }).fill('Imperial College London');
    await page.getByLabel('Program', { exact: true }).fill('PhD in Computing');
    await selectDueDate(day(14));
    await page.getByLabel('Also add to the Project Board as a Task', { exact: true }).check();
    await shoot('desktop-new-dark-en');
    await page.getByRole('button', { name: 'Create application', exact: true }).click();
    await page.getByRole('heading', { name: 'PhD in Computing', exact: true }).waitFor();
    expect(new URL(page.url()).searchParams.get('record')).toBeTruthy();
    expect(await page.getByRole('tablist').count()).toBe(0);
    await page.getByRole('heading', { name: 'Materials', exact: false }).first().waitFor();
    const created = (await db.pool.query(`SELECT id,status,track FROM plugin_phd_application.applications WHERE space_id=$1 AND institution='Imperial College London'`, [space])).rows;
    expect(created).toEqual([expect.objectContaining({ status: 'planning', track: 'phd' })]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM tasks WHERE space_id=$1 AND project_id=$2 AND title LIKE 'Submit application — Imperial%'`, [space, project])).rows[0].n).toBe(1);
    await shoot('desktop-detail-dark-en');
    const addDeadline = page.getByRole('region', {name: 'Deadlines', exact: true});
    expect(await addDeadline.getByRole('button', {name: 'Due date', exact: true}).count()).toBe(0);
    await expand('Add deadline');
    await addDeadline.getByRole('button', {name: 'Due date', exact: true}).waitFor();
    await expand('Add deadline');
    // A consequential decision is a proposal with a review link, not a direct write.
    const backIcon = page.getByRole('link', {name: 'Back to list', exact: true});
    expect(await backIcon.locator('svg[aria-hidden="true"]').count()).toBe(1);
    expect(await page.getByRole('button', {name: 'Propose decision', exact: true}).count()).toBe(0);
    await expand('Progress and result');
    await page.getByRole('button', { name: 'Propose decision', exact: true }).click();
    await page.getByRole('link', { name: 'Review proposal', exact: true }).waitFor();
    expect((await db.pool.query(`SELECT status FROM plugin_phd_application.applications WHERE id=$1`, [created[0].id])).rows[0].status).toBe('planning');
    // Mark a checklist item using the shared Select's keyboard controls.
    const cvStatus = page.getByRole('button', { name: 'Status of CV', exact: true }).first();
    await cvStatus.click();
    const readyOption = page.getByRole('option', { name: 'Ready', exact: true });
    await readyOption.waitFor();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    expect(await readyOption.evaluate((option: {ownerDocument: {activeElement: unknown}}) =>
      option === option.ownerDocument.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await db.pool.query(`SELECT status FROM plugin_phd_application.application_materials WHERE application_id=$1 AND kind='cv'`, [created[0].id])).rows[0]?.status).toBe('ready');
    await shoot('desktop-proposed-dark-en');
    await noOverflow();
    // The seeded application's detail shows its related contacts, kept in the contacts tab.
    await page.getByRole('link', {name: 'Back to list', exact: true}).click();
    await group('ETH Zurich').locator('h3 a').click();
    const related = page.getByRole('region', { name: 'Contacts', exact: true });
    await related.getByText('Prof. Ada Example', { exact: true }).waitFor();
    await related.getByRole('button', { name: 'History (1)', exact: true }).click();
    await related.getByText('Sent CV and a short research statement', { exact: true }).waitFor();
    await related.scrollIntoViewIfNeeded();
    await shoot('desktop-contacts-dark-en');
    const seededId = seeded.data.application_id as string;
    // Edit a deadline in place: kind, label and date through item.update.
    await page.getByRole('button', { name: 'Edit deadline Application', exact: true }).click();
    await page.getByLabel('Deadline label', { exact: true }).first().fill('Online portal closes');
    await selectDueDate(day(23));
    await shoot('desktop-deadline-edit-dark-en');
    await page.getByRole('button', { name: 'Save', exact: true }).first().click();
    await page.getByText('Online portal closes', { exact: false }).first().waitFor();
    expect((await db.pool.query(`SELECT label,to_char(due_on,'YYYY-MM-DD') AS due_on FROM plugin_phd_application.application_items WHERE application_id=$1 AND kind='application'`, [seededId])).rows).toEqual([{ label: 'Online portal closes', due_on: day(23) }]);

    // Funding created for this application from its detail opens in the funding tab, pre-linked; the detail shows the same record.
    await page.getByRole('button', { name: 'New funding for this application', exact: true }).click();
    expect(await page.getByRole('tab', { name: 'Scholarships & funding', exact: true }).getAttribute('aria-selected')).toBe('true');
    await page.getByLabel('Funding name', { exact: true }).fill('Excellence Scholarship');
    await page.getByLabel('Funder', { exact: true }).fill('ETH Foundation');
    expect(await page.getByLabel('ETH Zurich · PhD in Computer Science', { exact: true }).isChecked()).toBe(true);
    await shoot('desktop-funding-new-dark-en');
    await page.getByRole('button', { name: 'Create application', exact: true }).click();
    await page.getByRole('region', { name: 'Applies to', exact: true }).getByText('ETH Zurich · PhD in Computer Science', { exact: true }).waitFor();
    const funding = (await db.pool.query(`SELECT id,submission FROM plugin_phd_application.applications WHERE space_id=$1 AND track='funding'`, [space])).rows;
    expect(funding).toEqual([{ id: expect.any(String), submission: 'separate' }]);
    expect((await db.pool.query(`SELECT application_id FROM plugin_phd_application.application_funding_links WHERE funding_id=$1`, [funding[0].id])).rows).toEqual([{ application_id: seededId }]);
    await shoot('desktop-funding-detail-dark-en');
    await noOverflow();
    await page.getByRole('region', { name: 'Applies to', exact: true }).getByRole('button', { name: 'Open', exact: true }).click();
    await page.waitForURL((url: URL) => url.searchParams.get('record') === seededId);
    const linkedFunding = page.getByRole('region', { name: 'Funding', exact: true });
    await linkedFunding.getByText('Excellence Scholarship · ETH Foundation', { exact: true }).waitFor();
    await linkedFunding.scrollIntoViewIfNeeded();
    await shoot('desktop-program-funding-dark-en');

    // Detail stays open across edits and returns to the updated list.
    const card = (name: string) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
    const backToList = page.getByRole('link', {name: 'Back to list', exact: true});
    await backToList.click();
    await card('PhD in Computing').locator('h3 a').click();
    await expand('Application details');
    const imperialFacts = page.getByRole('region', { name: 'Application details', exact: true });
    await imperialFacts.getByLabel('University or institution', { exact: true }).fill('Imperial College');
    await imperialFacts.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await db.pool.query(`SELECT institution FROM plugin_phd_application.applications WHERE id=$1`, [created[0].id])).rows[0].institution).toBe('Imperial College');
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    await page.reload();
    await expand('Application details');
    await imperialFacts.getByLabel('University or institution', { exact: true }).waitFor();
    expect(await imperialFacts.getByLabel('University or institution', { exact: true }).inputValue()).toBe('Imperial College');
    await backToList.click();
    await group('Imperial College').getByRole('heading', { name: 'PhD in Computing', exact: true }).waitFor();
    expect(await group('Imperial College London').count()).toBe(0);
    await page.getByRole('tab', { name: 'Scholarships & funding', exact: true }).click();
    const filterBy = async (name: string) => { await page.getByRole('button', { name: 'Filter funding', exact: true }).click(); await page.getByRole('option', { name, exact: true }).click(); };
    const scholarship = card('Excellence Scholarship');
    await filterBy('Linked to a program');
    await scholarship.locator('h3 a').first().click();
    const appliesTo = page.getByRole('region', { name: 'Applies to', exact: true });
    // Unlinked under "Linked to a program": no longer matches, still open with the feedback.
    await appliesTo.getByRole('button', { name: 'Unlink ETH Zurich · PhD in Computer Science', exact: true }).click();
    await appliesTo.getByText('Not linked to a program application (independent funding).', { exact: true }).waitFor();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    await shoot('desktop-funding-filter-open-dark-en');
    // Linked again under "Independent": the same, in the other direction.
    // Room below the shared Select's trigger for its menu, as above.
    const linkTo = appliesTo.getByRole('button', { name: 'Link a program application', exact: true });
    await linkTo.evaluate((el: any) => el.scrollIntoView({ block: 'start' }));
    await linkTo.click();
    await page.getByRole('option', { name: 'ETH Zurich · PhD in Computer Science', exact: true }).click();
    await appliesTo.getByRole('button', { name: 'Link', exact: true }).click();
    await appliesTo.getByText('ETH Zurich · PhD in Computer Science', { exact: true }).waitFor();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    expect((await db.pool.query(`SELECT application_id FROM plugin_phd_application.application_funding_links WHERE funding_id=$1`, [funding[0].id])).rows).toEqual([{ application_id: seededId }]);
    await backToList.click();
    await filterBy('All funding');
    await scholarship.waitFor();
    await page.getByRole('tab', { name: 'Programs', exact: true }).click();
    await card('PhD in Computer Science').locator('h3 a').click();

    // The contacts tab: a supervisor linked to several applications, with history, edited and made Project-level.
    await related.getByRole('button', { name: 'Open in contacts', exact: true }).click();
    await page.waitForURL((url: URL) => url.pathname.endsWith('/plugins/phd_application/contacts'));
    const all = page.getByRole('region', { name: 'Contacts in this Project', exact: true });
    const ada = all.getByRole('listitem').filter({ hasText: 'Prof. Ada Example' }).first();
    await ada.getByText('Sent CV and a short research statement', { exact: true }).waitFor();
    await ada.getByRole('button', { name: 'Edit Prof. Ada Example', exact: true }).click();
    await ada.getByLabel('Note', { exact: true }).fill('Prefers short emails');
    await ada.getByLabel('Excellence Scholarship · ETH Foundation', { exact: true }).check();
    await shoot('desktop-contact-edit-dark-en');
    await ada.getByRole('button', { name: 'Save', exact: true }).click();
    const links = async () => (await db.pool.query(`SELECT application_id FROM plugin_phd_application.application_contact_links WHERE contact_id=$1 ORDER BY application_id`, [contact.data.contact_id])).rows.map(r => r.application_id);
    await expect.poll(links).toEqual([seededId, funding[0].id].sort());
    expect((await db.pool.query(`SELECT note FROM plugin_phd_application.application_contacts WHERE id=$1`, [contact.data.contact_id])).rows[0].note).toBe('Prefers short emails');
    await ada.getByRole('button', { name: 'Edit Prof. Ada Example', exact: true }).click();
    for (const name of ['ETH Zurich · PhD in Computer Science', 'Excellence Scholarship · ETH Foundation']) await ada.getByLabel(name, { exact: true }).uncheck();
    await ada.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(links).toEqual([]);
    await all.getByText('Project level (no application)', { exact: true }).first().waitFor();
    await all.getByRole('button', { name: 'Add contact', exact: true }).click();
    await all.getByLabel('Name', { exact: true }).fill('Graduate funding office');
    await all.getByRole('button', { name: 'Save', exact: true }).click();
    await all.getByText('Graduate funding office', { exact: true }).waitFor();
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_phd_application.application_contact_links l JOIN plugin_phd_application.application_contacts c ON c.id=l.contact_id WHERE c.space_id=$1 AND c.name='Graduate funding office'`, [space])).rows[0].n).toBe(0);
    const unused = all.getByRole('listitem').filter({hasText: 'Graduate funding office'}).first();
    await unused.getByRole('button', {name: 'Delete Graduate funding office', exact: true}).click();
    await unused.getByText(/Permanently delete/).waitFor();
    await unused.getByRole('button', {name: 'Delete', exact: true}).click();
    await unused.waitFor({state: 'detached'});
    const duplicateName = 'Ada Example (duplicate)';
    const duplicate = await post('actions/plugin.phd_application.contact.create', {
      project_id: project, application_ids: [seededId], name: duplicateName, role: 'supervisor', email: 'ada@example.edu',
    });
    await post('actions/plugin.phd_application.contact.log_event', {
      project_id: project, contact_id: duplicate.data.contact_id, occurred_on: day(-3), channel: 'email',
      direction: 'inbound', summary: 'Replied about the project', response: 'positive',
    });
    await page.reload();
    const duplicateCard = all.getByRole('listitem').filter({hasText: duplicateName}).first();
    await duplicateCard.getByRole('button', {name: `Merge ${duplicateName}`, exact: true}).click();
    await duplicateCard.getByRole('button', {name: 'Contact to keep', exact: true}).click();
    await page.getByRole('option', {name: /Prof\. Ada Example/}).press('Enter');
    await shoot('desktop-contact-merge-dark-en');
    await prefs('zh-CN', 'light');
    await page.setViewportSize({width: 390, height: 844});
    await page.reload();
    await page.getByRole('button', {name: `合并 ${duplicateName}`, exact: true}).click();
    await noOverflow();
    await shoot('mobile-contact-merge-light-zh');
    await prefs('en', 'dark');
    await page.setViewportSize({width: 1280, height: 900});
    await page.reload();
    await duplicateCard.getByRole('button', {name: `Merge ${duplicateName}`, exact: true}).click();
    await duplicateCard.getByRole('button', {name: 'Contact to keep', exact: true}).click();
    await page.getByRole('option', {name: /Prof\. Ada Example/}).click();
    await duplicateCard.getByRole('button', {name: 'Confirm merge', exact: true}).click();
    await duplicateCard.waitFor({state: 'detached'});
    await ada.getByText('Replied about the project', {exact: true}).waitFor();
    await expect.poll(links).toEqual([seededId]);
    await shoot('desktop-project-contacts-dark-en');
    await noOverflow();

    // The material library: an existing Note registered, with its use by an application's tailored material.
    const cvNote = randomUUID(), at = new Date().toISOString(), doc = markdownToPm('Master CV: systems research, teaching.');
    await db.pool.query(`INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,primary_project_id,created_at,updated_at) VALUES($1,$2,'note','Master CV','private',$3,NULL,now(),now())`, [cvNote, space, user]);
    await db.pool.query(`INSERT INTO notes(object_id,space_id,content_json,content_format,content_schema_version,plain_text) VALUES($1,$2,$3::jsonb,'prosemirror_json',1,'Master CV: systems research, teaching.')`, [cvNote, space, JSON.stringify(doc)]);
    await insertInitialNoteRevision(db.pool, { spaceId: space, noteId: cvNote, doc, at, userId: user });
    const statement = (await db.pool.query(`SELECT id FROM plugin_phd_application.application_materials WHERE application_id=$1 AND kind='statement'`, [seededId])).rows[0].id;
    await post('actions/plugin.phd_application.material.add_source', { project_id: project, material_id: statement, note_id: cvNote });
    await page.getByRole('navigation', { name: 'Project navigation' }).getByRole('link', { name: 'Materials', exact: true }).click();
    await page.getByRole('tab', { name: 'Material library', exact: true }).click();
    await page.getByLabel('Note ID', { exact: true }).fill(cvNote);
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await page.getByRole('heading', { name: 'Master CV', exact: true }).waitFor();
    await page.getByText('ETH Zurich · PhD in Computer Science — Statement of purpose: source pinned at version 1', { exact: true }).waitFor();
    expect((await db.pool.query(`SELECT note_id,kind FROM plugin_phd_application.application_library_items WHERE space_id=$1`, [space])).rows).toEqual([{ note_id: cvNote, kind: 'cv' }]);
    await shoot('desktop-library-dark-en');
    await noOverflow();
    await nav('Project navigation').click();
    await group('ETH Zurich').locator('h3 a').click();

    // Archive the open seeded application: its details become read-only and only Restore remains.
    const factsOf = () => page.getByRole('region', { name: 'Application details', exact: true });
    const deadlinesOf = () => page.getByRole('region', { name: 'Deadlines', exact: true });
    const materialsOf = () => page.getByRole('region', { name: 'Materials', exact: true });
    const archivedNow = async () => (await db.pool.query(`SELECT archived_at IS NOT NULL AS archived FROM plugin_phd_application.applications WHERE id=$1`, [seededId])).rows[0].archived;
    // With archived applications shown, the detail stays mounted across archiving: a deadline
    // editor and a material link editor are open when the application is archived.
    await deadlinesOf().getByRole('button', { name: /^Edit deadline / }).first().click();
    await deadlinesOf().getByRole('button', { name: 'Save', exact: true }).waitFor();
    await materialsOf().getByRole('button', { name: /^(Link|Change link)$/ }).first().click();
    await materialsOf().getByLabel('Artifact or Task ID', { exact: true }).waitFor();
    await expand('Application details');
    await factsOf().getByRole('button', { name: 'Archive', exact: true }).click();
    await expect.poll(archivedNow).toBe(true);
    await factsOf().getByText('This application is archived and read-only. Restore it to change its details.', { exact: true }).waitFor();
    expect(await factsOf().getByRole('button', { name: 'Save', exact: true }).count()).toBe(0);
    // The editors opened before archiving are closed and cannot be reopened.
    expect(await deadlinesOf().getByRole('button', { name: 'Save', exact: true }).count()).toBe(0);
    expect(await materialsOf().getByLabel('Artifact or Task ID', { exact: true }).count()).toBe(0);
    expect(await materialsOf().getByRole('button', { name: /^(Save|Unlink)$/ }).count()).toBe(0);
    expect(await deadlinesOf().getByRole('button', { name: /^Edit deadline / }).first().isDisabled()).toBe(true);
    expect(await materialsOf().getByRole('button', { name: /^(Link|Change link)$/ }).first().isDisabled()).toBe(true);
    for (const label of ['University or institution', 'Program', 'Department or group', 'Intake', 'Notes']) expect(await factsOf().getByLabel(label, { exact: true }).isDisabled(), label).toBe(true);
    await factsOf().scrollIntoViewIfNeeded();
    await shoot('desktop-archived-detail-dark-en');
    await noOverflow();
    await factsOf().getByRole('button', { name: 'Restore', exact: true }).click();
    await expect.poll(archivedNow).toBe(false);
    await factsOf().getByLabel('University or institution', { exact: true })
      .and(factsOf().locator('input:enabled')).waitFor();
    await factsOf().getByRole('button', { name: 'Save', exact: true }).waitFor();

    // Phone, light, Simplified Chinese: entry in the Project navigation, overview and Area.
    await page.setViewportSize({ width: 390, height: 844 });
    await prefs('zh-CN', 'light');
    await page.goto(pulse);
    await page.getByText('近期日程', { exact: true }).waitFor();
    await page.getByText('近期日程', { exact: true }).scrollIntoViewIfNeeded();
    await shoot('phone-overview-light-zh');
    await noOverflow();
    await page.getByRole('button', { name: /^项目导航/ }).click();
    await nav('Project 导航').waitFor();
    await shoot('phone-parent-light-zh');
    await nav('Project 导航').click();
    await page.getByRole('button', { name: '新建申请', exact: true }).waitFor();
    await shoot('phone-area-light-zh');
    await noOverflow();
    expect((await page.getByRole('button', { name: '新建申请', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.locator('h3 a').first().click();
    await page.getByRole('heading', { name: '截止日', exact: true }).waitFor();
    await shoot('phone-detail-light-zh');
    await noOverflow();
    await page.goto(base + search.data.href);
    await page.getByRole('link', {name: 'Distributed Systems PhD', exact: true}).click();
    await page.getByText('Three-year scholarship', { exact: false }).waitFor();
    await page.getByText('历史证据', {exact: true}).first().waitFor();
    await page.getByText(/2098年12月31日/).waitFor();
    await shoot('phone-search-preview-light-zh');
    await noOverflow();

    // The remaining theme/locale/width combinations.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(pulse);
    await page.getByText('近期日程', { exact: true }).waitFor();
    await shoot('desktop-parent-light-zh');
    await page.goto(area);
    await page.getByRole('button', { name: '新建申请', exact: true }).waitFor();
    await shoot('desktop-area-light-zh');
    await prefs('en', 'dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(area);
    await page.getByRole('button', { name: 'New application', exact: true }).waitFor();
    await page.locator('h3 a').first().click();
    await page.getByRole('heading', { name: 'Deadlines', exact: true }).waitFor();
    await shoot('phone-detail-dark-en');
    await noOverflow();
    await page.goto(pulse);
    await page.getByRole('heading', { name: 'Priorities', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Priorities', exact: true }).scrollIntoViewIfNeeded();
    await shoot('phone-overview-dark-en');
    await noOverflow();

    // The offer card links the same Board Task that the response deadline created.
    const offer = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Offer University', program: 'Offer fixture',
      items: [{ kind: 'decision', due_on: day(28) }], create_tasks: true,
    });
    const offerId = offer.data.application_id;
    await post('actions/plugin.phd_application.application.update_status', { project_id: project, application_id: offerId, status: 'offer' });
    const offerDetail = `${area}?record=${offerId}`;
    await page.goto(offerDetail);
    await page.getByText('Offer awaiting your reply', { exact: true }).waitFor();
    const offerTaskId = offer.data.task_ids[0];
    expect(await page.getByRole('link', { name: 'Open linked task', exact: true }).getAttribute('href')).toBe(new URL(`${pulse}/tasks/${offerTaskId}`).pathname);
    await shoot('offer-awaiting-phone-dark-en');
    const proposal = await post('actions/plugin.phd_application.application.propose_status', {
      project_id: project, application_id: offerId, status: 'accepted', result_note: 'Accepted on the institution portal',
    });
    await post('actions/proposal.accept', { proposal_id: proposal.proposal_id });
    await page.reload();
    await page.getByText('Confirmed result: Accepted', { exact: true }).waitFor();
    await page.getByText('Accepted on the institution portal', { exact: true }).waitFor();
    expect(await page.getByText('Offer awaiting your reply', { exact: true }).count()).toBe(0);
    expect((await db.pool.query(`SELECT task_id FROM plugin_phd_application.application_items WHERE application_id=$1 AND kind='offer_reply'`, [offerId])).rows)
      .toEqual([{ task_id: offerTaskId }]);

    // Disable and re-enable announced in this tab (as the Plugins page does): the Project entry follows
    // without a reload, focus change or poll.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(pulse);
    await nav('Project navigation').waitFor();
    await post(`plugins/${plugin.id}/disable`, {});
    await page.evaluate(() => (globalThis as any).window.dispatchEvent(new (globalThis as any).CustomEvent('rainver:plugin-state-changed')));
    await expect.poll(async () => nav('Project navigation').count(), { timeout: 10000 }).toBe(0);
    await post(`plugins/${plugin.id}/enable`, {});
    await page.evaluate(() => (globalThis as any).window.dispatchEvent(new (globalThis as any).CustomEvent('rainver:plugin-state-changed')));
    await nav('Project navigation').waitFor({ timeout: 10000 });

    // The funding editor explains the guard without presenting inferred history as an approval.
    const requested = await post('actions/plugin.phd_application.application.propose_status', {
      project_id: project, application_id: funding[0].id, status: 'submitted',
    });
    await post('actions/proposal.accept', { proposal_id: requested.proposal_id });
    for (const copy of [
      { locale: 'en', tab: 'Scholarships & funding', details: 'Application details', mode: 'How you apply',
        automatic: 'Considered automatically', save: 'Save',
        error: 'You can’t switch to automatic consideration. This funding has a recorded submission, or its older history cannot rule one out.' },
      { locale: 'zh-CN', tab: '奖学金与资助', details: '申请详情', mode: '申请方式',
        automatic: '随院校申请自动参评', save: '保存', error: '无法改为自动参评。这项资助已有提交记录，或旧版历史无法排除曾经提交。' },
    ]) {
      await prefs(copy.locale, copy.locale === 'en' ? 'dark' : 'light');
      await page.setViewportSize(copy.locale === 'en' ? { width: 1280, height: 900 } : { width: 390, height: 844 });
      await page.goto(area);
      await page.getByRole('tab', { name: copy.tab, exact: true }).click();
      await scholarship.locator('h3 a').first().click();
      await expand(copy.details);
      const facts = page.getByRole('region', { name: copy.details, exact: true });
      await facts.getByRole('button', { name: copy.mode, exact: true }).press('ArrowDown');
      await page.getByRole('option', { name: copy.automatic, exact: true }).press('Enter');
      await facts.getByRole('button', { name: copy.save, exact: true }).click();
      const alert = page.getByText(copy.error, { exact: true });
      await alert.scrollIntoViewIfNeeded();
      expect(await alert.getAttribute('role')).toBe('alert');
      await noOverflow();
      await shoot(`funding-submission-guard-${copy.locale}`);
    }
    await post('actions/plugin.phd_application.contact.update', {
      project_id: project, contact_id: contact.data.contact_id, application_ids: [seededId],
    });
    const outreachTask = 'Prepare outreach · Distributed Systems PhD · Example University';
    const secondObservation = 'Distributed Systems PhD (second observation)';
    const historicalFunding = 'Four-year historical scholarship';
    await db.pool.query(`UPDATE plugin_phd_application.opportunity_searches SET evidence=jsonb_set(evidence, '{results}',
      (evidence->'results') || jsonb_build_array(jsonb_set(
        (evidence->'results'->0) || jsonb_build_object('title', $2::text),
        '{verification,funding,excerpt}', to_jsonb($3::text))))
      WHERE id=$1`, [search.data.batch_id, secondObservation, historicalFunding]);
    await page.goto(base + search.data.href);
    const opportunityInBatch = page.getByRole('link', {name: secondObservation, exact: true});
    const previewUrl = new URL((await opportunityInBatch.getAttribute('href'))!, base).href;
    const previewParams = new URL(previewUrl).searchParams;
    expect(previewParams.get('index')).toBe('1');
    // Keep this browser fixture focused on projections and live refresh. The
    // authenticated original-read and save path is covered by the server suite.
    const updateCurrentEvidence = async (observed: object) => {
      await db.pool.query(`UPDATE plugin_phd_application.opportunities
        SET evidence=jsonb_set(evidence, '{verification}', (evidence->'verification')||$2::jsonb),updated_at=now()
        WHERE project_id=$1 AND evidence->>'reference'='DS-10'`, [project, JSON.stringify(observed)]);
      await notifyProjectChanged(db.pool, space, project);
    };
    const recordOpportunityStatus = (state: 'open' | 'closed', age: number, excerpt: string) =>
      updateCurrentEvidence({checked_at: new Date(Date.now() - age).toISOString(), status: {state, evidence: {url: source, excerpt}}});
    await recordOpportunityStatus('closed', 20_000, 'This recruitment round was withdrawn');
    for (const copy of [
      {locale: 'en', theme: 'dark', width: 1280, notice: 'The current opportunity is closed or withdrawn.', prepare: 'Prepare outreach'},
      {locale: 'zh-CN', theme: 'light', width: 390, notice: '当前机会已关闭或撤回。', prepare: '准备套磁'},
    ]) {
      await prefs(copy.locale, copy.theme);
      await page.setViewportSize({width: copy.width, height: 900});
      await page.goto(previewUrl);
      await page.getByText(copy.notice, {exact: true}).waitFor();
      expect(await page.getByRole('button', {name: copy.prepare, exact: true}).count()).toBe(0);
      await noOverflow();
      await shoot(`outreach-closed-historical-preview-${copy.locale}`);
    }
    await recordOpportunityStatus('open', 5_000, 'This recruitment round has reopened');
    const viewports = [
      {locale: 'en', theme: 'dark', width: 1280, prepare: 'Prepare outreach', title: 'Supervisor outreach'},
      {locale: 'zh-CN', theme: 'light', width: 390, prepare: '准备套磁', title: '导师套磁'},
      {locale: 'en', theme: 'light', width: 1280, prepare: 'Prepare outreach', title: 'Supervisor outreach'},
      {locale: 'zh-CN', theme: 'dark', width: 390, prepare: '准备套磁', title: '导师套磁'},
    ];
    await prefs('zh-CN', 'light');
    await page.setViewportSize({width: 390, height: 900});
    await page.goto(previewUrl);
    await page.getByRole('button', {name: '准备套磁', exact: true}).waitFor();
    await noOverflow();
    await shoot('outreach-entry-mobile-before-conversion');
    for (const [index, copy] of viewports.entries()) {
      await prefs(copy.locale, copy.theme);
      await page.setViewportSize({width: copy.width, height: 900});
      await page.goto(previewUrl);
      const entry = index === 0 ? page.getByRole('button', {name: copy.prepare, exact: true})
        : page.getByRole('link', {name: copy.locale === 'en' ? 'Open application' : '打开申请', exact: true});
      await entry.waitFor();
      await page.getByText(historicalFunding, {exact: false}).first().waitFor();
      await noOverflow();
      await shoot(`outreach-entry-${copy.locale}-${copy.theme}`);
      if (index === 0) {
        const sent = page.waitForRequest((request: any) => request.url().endsWith('/actions/plugin.phd_application.opportunity.prepare_outreach'));
        await entry.focus();
        await page.keyboard.press('Enter');
        expect((await sent).postDataJSON()).toMatchObject({
          batch_id: search.data.batch_id, batch_result_index: 1, opportunity_id: previewParams.get('opportunity'),
        });
      } else await entry.click();
      await page.getByRole('heading', {name: copy.title, exact: true}).waitFor();
      await page.getByRole('link', {name: outreachTask, exact: true}).waitFor();
      await noOverflow();
      await shoot(`outreach-detail-${copy.locale}-${copy.theme}`);
    }
    const outreachDetailUrl = page.url();
    await prefs('en', 'dark');
    await page.setViewportSize({width: 1280, height: 900});
    await page.goto(pulse);
    const overviewTask = await revealOverviewAction(outreachTask);
    const taskPath = await overviewTask.getAttribute('href');
    expect(taskPath).toContain('/tasks/');
    await rowOf(overviewTask).getByText(/Inbox/).waitFor();
    await page.getByRole('navigation', {name: 'Project navigation'}).getByRole('link', {name: 'Tasks', exact: true}).click();
    await page.getByText(outreachTask, {exact: true}).first().waitFor();
    const taskId = taskPath!.split('/').pop()!;
    await page.goto(outreachDetailUrl);
    const outreachCard = page.getByRole('heading', {name: 'Supervisor outreach', exact: true}).locator('..');
    await outreachCard.getByRole('link', {name: outreachTask, exact: true}).waitFor();
    await post('actions/task.set_status', {task_id: taskId, status: 'done'});
    await outreachCard.getByText('Done', {exact: true}).waitFor();
    await page.getByText('Preparing', {exact: true}).first().waitFor();
    await page.getByRole('button', {name: /Notes and drafts.*Supervisor outreach draft/}).click();
    await page.getByRole('button', {name: 'Generate draft', exact: true}).waitFor();
    await shoot('outreach-draft-entry');
    await updateCurrentEvidence({checked_at: new Date().toISOString(), deadline: {
      kind: 'fixed', at: '2099-01-05T02:30:00Z', evidence: {...evidence, excerpt: 'Applications close January 5 at 02:30 UTC'},
    }});
    await outreachCard.locator('dl time[datetime="2099-01-05T02:30:00Z"]').waitFor();
    await outreachCard.locator('time[datetime="2099-01-01T01:30:00+00:00"]').waitFor();
    expect(await outreachCard.getByRole('link', {name: 'Official deadline source'}).getAttribute('href')).toBe(source);
    await outreachCard.locator('dl').scrollIntoViewIfNeeded();
    await shoot('outreach-official-deadline-changed');
    await page.goto(pulse);
    const revisedDeadlineLink = await revealOverviewAction(/Submit the application · Example University · Distributed Systems PhD/);
    await rowOf(revisedDeadlineLink).getByText(/Official application deadline/).waitFor();
    await shoot('overview-official-deadline-changed');
    await revisedDeadlineLink.click();
    await outreachCard.locator('dl time[datetime="2099-01-05T02:30:00Z"]').waitFor();
    const outreachId = new URL(page.url()).searchParams.get('record');
    const submission = async () => (await db.pool.query(`SELECT id,revision,due_on,source_kind FROM plugin_phd_application.application_items
      WHERE application_id=$1 AND identity_key='submission'`, [outreachId])).rows[0];
    const primary = await submission();
    await post('actions/plugin.phd_application.item.update', {project_id: project, application_id: outreachId,
      item_id: primary.id, expected_revision: primary.revision, due_on: day(8)});
    await page.reload();
    await deadlinesOf().getByRole('button', {name: 'Edit deadline Application', exact: true}).click();
    const followDate = deadlinesOf().getByRole('button', {name: /Follow official date/});
    await followDate.scrollIntoViewIfNeeded();
    await shoot('outreach-follow-official-date');
    await followDate.click();
    await expect.poll(submission).toMatchObject({due_on: null, source_kind: 'official'});
    await followDate.waitFor({state: 'hidden'});
    await recordOpportunityStatus('closed', 1_000, 'The advertised position has been withdrawn');
    await outreachCard.getByText('The current opportunity is closed or withdrawn.', {exact: true}).waitFor();
    await outreachCard.getByRole('link', {name: outreachTask, exact: true}).waitFor();
    await outreachCard.getByText('The current opportunity is closed or withdrawn.', {exact: true}).scrollIntoViewIfNeeded();
    await shoot('outreach-current-closure-application');
    await deadlinesOf().getByRole('button', {name: 'Edit deadline Application', exact: true}).click();
    await deadlinesOf().getByRole('button', {name: 'Save', exact: true}).waitFor();
    expect(await deadlinesOf().getByRole('button', {name: 'Reopen', exact: true}).count()).toBe(0);

    await page.goto(pulse);
    await (await revealOverviewAction('Confirm referee availability')).waitFor();
    expect(await overviewTask.count()).toBe(0);

    const past = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Overdue programme',
      items: [{kind: 'application', due_on: day(-2)}],
    });
    const rescheduled = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Rescheduled programme', checklist: 'empty',
    });
    const linkedDeadline = await post('actions/plugin.phd_application.item.create', {
      project_id: project, application_id: rescheduled.data.application_id,
      kind: 'application', label: 'Send application', due_on: day(-3), create_task: true,
    });
    await post('actions/plugin.phd_application.item.update', {
      project_id: project, application_id: rescheduled.data.application_id, item_id: linkedDeadline.data.item_id,
      expected_revision: linkedDeadline.data.revision, due_on: day(4),
    });
    await post('actions/task.create', {project_id: project, title: 'Send application — Fixture University, Rescheduled programme', due_at: day(4)});
    const interview = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Interview programme',
    });
    await post('actions/plugin.phd_application.application.update_status', {
      project_id: project, application_id: interview.data.application_id, status: 'interview',
    });
    const meeting = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Past meeting programme',
      items: [{kind: 'meeting', label: 'Panel meeting', due_on: day(-2)}], create_tasks: true,
    });
    await post('actions/plugin.phd_application.application.update_status', {
      project_id: project, application_id: meeting.data.application_id, status: 'interview',
    });
    const passive = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Waiting programme',
      items: [{kind: 'application', due_on: day(-3)}, {kind: 'references', due_on: day(3)}],
      create_tasks: true,
    });
    await post('actions/plugin.phd_application.item.create', {
      project_id: project, application_id: passive.data.application_id, kind: 'decision', due_on: day(4), waiting: true, evidence: 'The institution will respond on this date.',
    });
    await post('actions/plugin.phd_application.application.record_submission', {
      project_id: project, application_id: passive.data.application_id, evidence: 'Fixture portal receipt',
    });
    const offerRecord = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Offer reply programme',
      items: [{kind: 'decision', label: 'Reply to the offer', due_on: day(2)}], create_tasks: true,
    });
    await post('actions/plugin.phd_application.application.update_status', {
      project_id: project, application_id: offerRecord.data.application_id, status: 'offer',
    });
    // The Board omits a cancelled Task; its deadline must not come back as open work.
    const cancelledRecord = await post('actions/plugin.phd_application.application.create', {
      project_id: project, institution: 'Fixture University', program: 'Cancelled programme', checklist: 'empty',
      items: [{kind: 'application', due_on: day(2)}], create_tasks: true,
    });
    await post('actions/task.set_status', {task_id: cancelledRecord.data.task_ids[0], status: 'cancelled'});
    // A cross-day Task checked on a fixed browser clock (below): midday in Los Angeles on the fixture date
    // (20:00 UTC is 12:00 PST / 13:00 PDT), its start a minute earlier and its due two days later, each with
    // its own time. The real clock never decides which local day they fall on.
    const fixtureDay = day(0);
    const fixedMidday = Date.parse(`${fixtureDay}T20:00:00.000Z`);
    const crossStart = new Date(fixedMidday - 60_000).toISOString();
    const crossDue = new Date(fixedMidday + 2 * 86_400_000).toISOString();
    await post('actions/task.create', {project_id: project, title: 'Cross-day draft', start_after: crossStart, due_at: crossDue});
    const reply = await post('actions/plugin.phd_application.contact.create', {
      project_id: project, name: 'Prof. Lin Fixture', role: 'supervisor', application_ids: [past.data.application_id],
    });
    await post('actions/plugin.phd_application.contact.log_event', {
      project_id: project, contact_id: reply.data.contact_id, occurred_on: day(-1),
      channel: 'email', direction: 'inbound', summary: 'Email received', response: 'none',
    });
    const automaticOnly = await post('actions/plugin.phd_application.contact.create', {
      project_id: project, name: 'Prof. Automatic Fixture', role: 'supervisor',
    });
    for (const id of [reply.data.contact_id, contact.data.contact_id, automaticOnly.data.contact_id]) {
      await post('actions/plugin.phd_application.contact.log_event', {
        project_id: project, contact_id: id, occurred_on: day(0), channel: 'email',
        direction: 'inbound', summary: 'Automatic email reply received', response: 'none',
      });
    }
    // More recent replies than fit in the Overview and an old reply that must stay in Contacts.
    for (let index = 0; index < 6; index++) {
      const older = await post('actions/plugin.phd_application.contact.create', {
        project_id: project, name: `Reply fixture ${index}`, role: 'supervisor',
      });
      await post('actions/plugin.phd_application.contact.log_event', {
        project_id: project, contact_id: older.data.contact_id, occurred_on: day(index === 5 ? -30 : -index - 2),
        channel: 'email', direction: 'inbound', summary: 'Email received', response: 'replied',
      });
    }
    await page.unroute(gmailDigests);
    let mailState: 'paused' | 'failed' | 'empty' | 'historical' | 'review' = 'paused';
    await page.route(gmailDigests, (route: any) => {
      if (mailState === 'failed') return route.fulfill({status: 503, json: {error: {code: 'unavailable'}}});
      return route.fulfill({json: {digests: signedInUser === user && mailState !== 'empty' ? [{
        id: randomUUID(), connection_id: randomUUID(), project_id: project, project_name: 'PhD applications 2027',
        session_id: randomUUID(), agent_id: randomUUID(), kind: 'application', local_time: null, time_zone: null, status: mailState === 'paused' ? 'paused' : 'active',
        mail_items: {pending: 0, review: mailState === 'review' ? 1 : 0, failed: 7}, review_available: mailState === 'review' || undefined,
        covered_until: new Date().toISOString(), next_run_at: null, retry_at: null, last_delivered_at: null,
        failure_count: 1, last_error_code: mailState === 'paused' ? 'gmail_digest_reconfirm_required' : null,
        last_delivery: null, created_at: new Date().toISOString(),
      }] : []}});
    });
    const phd = page.getByRole('region', {name: 'PhD overview', exact: true});
    const agenda = phd.getByRole('region', {name: 'Coming up', exact: true});
    // The day view holds every dated entry, Done ones and those already among Priorities included.
    const byDay = agenda.locator('ol');
    await page.goto(pulse);
    const nowCard = await overviewList('All to do');
    const overdue = await revealOverviewAction(/Submit the application · Fixture University · Overdue programme/);
    await rowOf(overdue).getByText(/^Overdue by \d+ days?$/).waitFor();
    await rowOf(overdue).getByText(/was due/).waitFor();
    const offerReply = await revealOverviewAction(/Offer awaiting your reply · Fixture University · Offer reply programme/);
    await rowOf(offerReply).getByRole('link', {name: 'Open linked task', exact: true}).waitFor();
    expect(await nowCard.getByRole('link', {name: /^Reply to the offer — Fixture University, Offer reply programme/}).count()).toBe(0);
    await phd.getByText('Gmail sync is interrupted.', {exact: false}).waitFor();
    const rescheduledRow = await revealOverviewAction(/Send application · Fixture University · Rescheduled programme/);
    expect(await rowOf(rescheduledRow).getByText(/^Overdue/).count()).toBe(0);
    await rowOf(rescheduledRow).getByRole('link', {name: 'Open linked task', exact: true}).waitFor();
    const independentName = /Send application — Fixture University, Rescheduled programme/;
    const independent = await revealOverviewAction(independentName);
    expect(await nowCard.getByRole('link', {name: independentName}).count()).toBe(1);
    expect(await rowOf(independent).getByText(/^Overdue/).count()).toBe(0);
    // The rescheduled date is on the rolling 7-day agenda; the original overdue date is not shown anywhere.
    await overviewList('Today');
    await disclose('By day, next 7 days');
    const agendaRescheduled = byDay.getByRole('link', {name: /Send application · Fixture University · Rescheduled programme/});
    await agendaRescheduled.waitFor();
    const days = agenda.getByRole('group', {name: 'Next 7 days', exact: true}).getByRole('button');
    expect(await days.count()).toBe(7);
    await days.nth(5).click();
    expect(await days.nth(5).getAttribute('aria-pressed')).toBe('true');
    await noOverflow();
    await shoot('overview-agenda-day-selected-desktop');
    // Cancelling the Task removes work from every section but preserves the application's history.
    const cancelledLinks = phd.getByRole('link', {name: /Cancelled programme/, includeHidden: true});
    const history = await disclose('Recent application changes');
    expect(await cancelledLinks.count()).toBe(1);
    expect(await history.getByRole('link', {name: /Cancelled programme/}).getAttribute('href')).toContain('history=');
    // Keyboard on a phone: Enter on a day locates its section with a heading.
    await page.setViewportSize({width: 390, height: 844});
    const lastDay = days.nth(6);
    await lastDay.focus();
    await page.keyboard.press('Enter');
    expect(await lastDay.getAttribute('aria-pressed')).toBe('true');
    const lastSection = await lastDay.getAttribute('aria-controls');
    // Located and unobstructed: the day's heading is the topmost element at its own position (not under the phone navigation).
    await page.waitForFunction((id: string) => {
      const heading = (globalThis as any).document.getElementById(id)?.querySelector('h3');
      const box = heading?.getBoundingClientRect();
      if (!box || box.top < 0 || box.bottom > (globalThis as any).window.innerHeight) return false;
      return heading.contains((globalThis as any).document.elementFromPoint(box.left + 4, box.top + box.height / 2));
    }, lastSection);
    await agenda.locator(`[id="${lastSection}"]`).getByRole('heading', {level: 3}).waitFor();
    await noOverflow();
    await shoot('overview-agenda-keyboard-phone');
    await page.setViewportSize({width: 1280, height: 900});
    // An interview without a confirmed meeting date waits for it; it is not work to do now.
    const waitingList = await overviewList('Waiting');
    const candidate = await revealIn(waitingList, 'Fixture University · Interview programme');
    await rowOf(candidate).getByText('Interview: meeting date not yet confirmed', {exact: false}).waitFor();
    const meetingRow = rowOf(await revealOverviewAction(/Panel meeting · Fixture University · Past meeting programme/));
    expect(await nowCard.getByRole('link', {name: /Interview programme/}).count()).toBe(0);
    await meetingRow.getByText('Confirm attendance', {exact: true}).waitFor();
    expect(await meetingRow.getByText(/^Overdue/).count()).toBe(0);
    await meetingRow.scrollIntoViewIfNeeded();
    await shoot('meeting-attendance-desktop');
    await page.setViewportSize({width: 390, height: 844});
    await meetingRow.scrollIntoViewIfNeeded();
    await noOverflow();
    await shoot('meeting-attendance-phone');
    await meetingRow.getByRole('button', {name: 'Mark attended'}).click();
    await page.setViewportSize({width: 1280, height: 900});
    await meetingRow.waitFor({state: 'hidden'});
    // The list stays in the address, so a reload opens it again.
    await page.reload();
    await expandRows(nowCard);
    expect(await phd.getByRole('link', {name: /Panel meeting.*Past meeting programme/}).count()).toBe(0);
    await post('actions/task.set_status', {task_id: linkedDeadline.data.task_id, status: 'done'});
    await rescheduledRow.waitFor({state: 'hidden'});
    // The separate Task remains actionable.
    await (await revealOverviewAction(independentName)).waitFor();
    expect(await nowCard.getByRole('link', {name: /Submit the application · Fixture University · Waiting programme/}).count()).toBe(0);
    // Completed work leaves the list and stays on its agenda day marked done.
    await overviewList('Today');
    await disclose('By day, next 7 days');
    await rowOf(agendaRescheduled).getByText('Done', {exact: true}).waitFor();
    await overviewList('Waiting');
    await expandRows(waitingList);
    await waitingList.getByRole('listitem').filter({hasText: /Waiting for a response · follow up/}).getByRole('link', {name: 'Decision · Fixture University · Waiting programme', exact: true}).waitFor();
    await waitingList.getByRole('listitem').filter({hasText: /Submitted/}).filter({hasText: 'Waiting programme'}).waitFor();
    // Recorded reference and decision dates are on their agenda days.
    await overviewList('Today');
    await disclose('By day, next 7 days');
    const waitingDates = byDay.getByRole('link', {name: /Fixture University · Waiting programme$/});
    await waitingDates.nth(1).waitFor();
    expect(await waitingDates.count()).toBe(2);
    const {rows: [referencesTask]} = await db.pool.query<{task_id: string}>(
      `SELECT task_id FROM plugin_phd_application.application_items WHERE application_id=$1 AND kind='references'`, [passive.data.application_id]);
    await post('actions/task.set_status', {task_id: referencesTask!.task_id, status: 'cancelled'});
    await waitingDates.nth(1).waitFor({state: 'hidden'});
    await waitingDates.filter({hasText: 'Decision'}).waitFor();
    expect(await waitingDates.count()).toBe(1);
    await disclose('New opportunities');
    expect(await phd.getByRole('link', {name: 'Distributed Systems PhD', exact: true}).count()).toBe(0);
    const recentReplies = await disclose('Recent replies');
    const replyLink = phd.getByRole('link', {name: 'Prof. Lin Fixture'});
    await replyLink.waitFor();
    await replyLink.locator('..').getByText('Reply received', {exact: false}).waitFor();
    await overviewList('Waiting');
    const adaWaiting = rowOf(await revealIn(waitingList, 'Prof. Ada Example'));
    await adaWaiting.getByText('Awaiting reply · no follow-up date recorded', {exact: true}).waitFor();
    await adaWaiting.getByText(/Last contact .* \(Email\) · Next step: Follow up in two weeks/).waitFor();
    await shoot('overview-waiting-desktop');
    await overviewList('Today');
    await disclose('Recent replies');
    expect(await recentReplies.getByRole('listitem').count()).toBe(5);
    expect(await recentReplies.getByRole('link').first().textContent()).toBe('Prof. Lin Fixture');
    await shoot('overview-action-waiting-reply-desktop');
    await replyLink.scrollIntoViewIfNeeded();
    await shoot('overview-reply-entry-desktop');
    await replyLink.click();
    const correspondence = page.locator(`#plugin-phd-application-contact-${reply.data.contact_id}`);
    await correspondence.getByText('Email received', {exact: true}).waitFor();
    const automaticOnlyCard = page.locator(`#plugin-phd-application-contact-${automaticOnly.data.contact_id}`);
    await automaticOnlyCard.getByText('Automatic reply', {exact: true}).waitFor();
    expect(await automaticOnlyCard.getByText('Not contacted', {exact: true}).count()).toBe(0);
    const automaticReply = correspondence.getByText(/Automatic reply/);
    await automaticReply.waitFor();
    expect(await automaticReply.textContent()).not.toContain('They contacted');
    expect(await correspondence.getByText('No reply', {exact: false}).count()).toBe(0);
    await correspondence.scrollIntoViewIfNeeded();
    await shoot('overview-reply-destination-desktop');
    await page.goBack();
    await phd.getByRole('link', {name: 'View Gmail sync', exact: true}).click();
    await page.locator('#gmail-application-updates').waitFor();
    await page.goBack();
    await page.getByRole('navigation', {name: 'Project navigation'}).getByRole('link', {name: 'Updates', exact: true}).click();
    await page.waitForURL(`${pulse}/updates`);
    await page.setViewportSize({width: 390, height: 844});
    await prefs('zh-CN', 'light');
    await page.goto(pulse);
    await page.getByText('Gmail 同步中断', {exact: false}).waitFor();
    await page.getByText(/^逾期 \d+ 天$/).first().waitFor();
    await noOverflow();
    await shoot('overview-action-mail-phone');

    await prefs('en', 'light');
    mailState = 'failed';
    await page.goto(pulse);
    const mailLoadError = phd.getByText('Could not load Gmail automatic updates.', {exact: true});
    await mailLoadError.waitFor();
    mailState = 'empty';
    await mailLoadError.locator('..').getByRole('button', {name: 'Retry', exact: true}).click();
    await phd.getByText('Could not load Gmail automatic updates.', {exact: true}).waitFor({state: 'hidden'});
    mailState = 'historical';
    const readGmail = () => page.waitForResponse((response: any) => response.url().endsWith('/sources/gmail/digests'));
    await Promise.all([readGmail(), page.reload()]);
    await phd.getByRole('heading', {name: 'Priorities', exact: true}).waitFor();
    expect(await phd.getByRole('link', {name: 'View Gmail sync', exact: true}).count()).toBe(0);
    mailState = 'review';
    await page.reload();
    await phd.getByText('Gmail application updates have messages that need review.', {exact: true}).waitFor();
    await noOverflow();
    await shoot('overview-actionable-mail-phone');

    // In a Personal Space the agenda opens the system Calendar at the selected day (read-only navigation;
    // the Calendar page rechecks membership). The Space type is substituted in the browser only.
    await prefs('en', 'dark');
    await page.setViewportSize({width: 1280, height: 900});
    await page.route('**/api/v1/me/spaces', (route: any) => route.fulfill({ json: [{ id: space, name: 'Test Space', type: 'personal', role: 'owner', status: 'active' }] }));
    await page.route('**/api/v1/calendar/events*', (route: any) => route.fulfill({ json: { items: [], next_offset: null, next_cursor: null } }));
    await page.goto(pulse);
    await disclose('By day, next 7 days');
    const calendarDays = agenda.getByRole('group', {name: 'Next 7 days', exact: true}).getByRole('button');
    await calendarDays.nth(2).click();
    const calendarLink = agenda.getByRole('link', {name: 'Open in Calendar', exact: true});
    const calendarHref = await calendarLink.getAttribute('href');
    expect(calendarHref).toMatch(new RegExp(`^/spaces/${space}/calendar\\?date=\\d{4}-\\d{2}-\\d{2}$`));
    await agenda.scrollIntoViewIfNeeded();
    await shoot('overview-calendar-entry-desktop');
    await calendarLink.click();
    await page.waitForURL((url: URL) => url.pathname === `/spaces/${space}/calendar` && url.searchParams.get('date') === calendarHref!.split('date=')[1]);
    await page.getByRole('main').getByRole('heading', {name: 'Calendar', exact: true}).waitFor();
    await shoot('overview-calendar-destination-desktop');

    // A fixed browser clock: midday in Los Angeles on the fixture date, so the cross-day Task's start and due
    // sit on known local days. Then local midnight, advanced on its own: the timer moves the window and a
    // selected day that left it falls back to today, with the Calendar entry following; a page shown again
    // after midnight catches up the same way, and the entry opens the Calendar at the new day.
    const clockContext = await browser.newContext({viewport: {width: 1280, height: 900}, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block'});
    try {
      await clockContext.route('**/api/v1/me', (route: any) => route.fulfill({ json: { id: signedInUser, email: 'fixture@test.invalid', display_name: 'Fixture person', default_space_id: space, created_at: new Date().toISOString(), avatar_url: null, last_login_at: null } }));
      await clockContext.route('**/api/v1/me/spaces', (route: any) => route.fulfill({ json: [{ id: space, name: 'Test Space', type: 'personal', role: 'owner', status: 'active' }] }));
      await clockContext.route('**/api/v1/calendar/events*', (route: any) => route.fulfill({ json: { items: [], next_offset: null, next_cursor: null } }));
      await clockContext.route(gmailDigests, (route: any) => route.fulfill({json: {digests: []}}));
      await clockContext.addInitScript(() => { localStorage.setItem('rainver:locale', 'en'); localStorage.setItem('rainver:theme', 'dark'); });
      const clockPage = await clockContext.newPage();
      clockPage.on('pageerror', (e: Error) => { pageErrors.push(e.message); });
      await clockPage.clock.install({time: fixedMidday});
      await clockPage.goto(pulse);
      const clockAgenda = clockPage.getByRole('region', {name: 'PhD overview', exact: true}).getByRole('region', {name: 'Coming up', exact: true});
      await clockAgenda.getByRole('button', {name: 'By day, next 7 days', exact: true}).click();
      const clockDays = clockAgenda.getByRole('group', {name: 'Next 7 days', exact: true}).getByRole('button');
      const calendarDay = async () => (await clockAgenda.getByRole('link', {name: 'Open in Calendar', exact: true}).getAttribute('href'))!.split('date=')[1];
      const crossLink = clockPage.getByRole('link', {name: 'Cross-day draft', exact: true});
      const crossRows = clockAgenda.locator('li li').filter({has: crossLink});
      const crossToday = () => clockAgenda.getByRole('listitem', {name: /^Today · /}).locator('li').filter({has: crossLink});
      // A cross-day Task: today shows its passed start time, never the due time two days later.
      await crossToday().getByText('Starts', {exact: true}).waitFor();
      expect(await crossToday().locator('time').getAttribute('datetime')).toBe(crossStart);
      expect(await crossToday().getByText('Due', {exact: true}).count()).toBe(0);
      expect(await crossRows.count()).toBe(2);
      await crossRows.nth(1).getByText('Due', {exact: true}).waitFor();
      expect(await crossRows.nth(1).locator('time').getAttribute('datetime')).toBe(crossDue);
      await clockDays.first().click();
      const day0 = await calendarDay();
      expect(day0).toBe(fixtureDay);
      const nextDay = (value: string, count = 1) => new Date(Date.parse(`${value}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);
      // The next local civil midnight after the browser's current clock (or a given instant).
      const civilMidnight = (from?: number) => clockPage.evaluate((at: number | null) => {
        const next = at === null ? new Date() : new Date(at); next.setHours(24, 0, 0, 0); return next.getTime();
      }, from ?? null);
      const localDay = (at: number) => clockPage.evaluate((value: number) => {
        const d = new Date(value); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      }, at);
      // A day is not always 24 hours: from just after the 2026 fall-back midnight in Los Angeles, adding a
      // fixed day stays on 1 November, while the next civil midnight is 25 hours away on 2 November.
      const fallBack = Date.parse('2026-11-01T07:00:30.000Z');
      expect(await localDay(fallBack)).toBe('2026-11-01');
      expect(await localDay(fallBack + 86_400_000)).toBe('2026-11-01');
      expect(await localDay(await civilMidnight(fallBack))).toBe('2026-11-02');
      expect(await civilMidnight(fallBack) - (fallBack - 30_000)).toBe(25 * 3_600_000);
      const midnight = await civilMidnight();
      await clockPage.clock.setSystemTime(midnight - 30_000);
      await clockPage.evaluate(() => (globalThis as any).document.dispatchEvent(new (globalThis as any).Event('visibilitychange')));
      expect(await calendarDay()).toBe(day0);
      await clockPage.clock.fastForward(60_000);
      await clockPage.waitForFunction(([selector, expected]: string[]) =>
        (globalThis as any).document.querySelector(selector)?.getAttribute('href')?.endsWith(`date=${expected}`), ['a[href*="/calendar?date="]', nextDay(day0)]);
      expect(await clockDays.first().getAttribute('aria-pressed')).toBe('true');
      expect(await clockDays.first().getAttribute('aria-label')).toMatch(/^Today · /);
      // The start's day has left the window; only the due remains.
      await crossRows.nth(1).waitFor({state: 'detached'});
      await crossRows.first().getByText('Due', {exact: true}).waitFor();
      // The second crossing is recomputed from the browser's current clock, so a 23- or 25-hour day still
      // lands just after the following civil midnight.
      await clockPage.clock.setSystemTime(await civilMidnight() + 30_000);
      await clockPage.evaluate(() => (globalThis as any).document.dispatchEvent(new (globalThis as any).Event('visibilitychange')));
      await clockPage.waitForFunction(([selector, expected]: string[]) =>
        (globalThis as any).document.querySelector(selector)?.getAttribute('href')?.endsWith(`date=${expected}`), ['a[href*="/calendar?date="]', nextDay(day0, 2)]);
      expect(await clockDays.first().getAttribute('aria-pressed')).toBe('true');
      // The due day is now today.
      expect(await crossToday().locator('time').getAttribute('datetime')).toBe(crossDue);
      await clockAgenda.getByRole('link', {name: 'Open in Calendar', exact: true}).click();
      await clockPage.waitForURL((url: URL) => url.pathname === `/spaces/${space}/calendar` && url.searchParams.get('date') === nextDay(day0, 2));
      await clockPage.getByRole('main').getByRole('heading', {name: 'Calendar', exact: true}).waitFor();
    } finally {
      await clockContext.close();
    }
    await page.unroute('**/api/v1/calendar/events*');
    await page.unroute('**/api/v1/me/spaces');

    const reader = randomUUID();
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
      VALUES ($1,'Project reader','active',now(),now(),$2,'system')`, [reader, `${reader}@test.invalid`]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, reader]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, reader]);
    signedInUser = reader;
    await prefs('en', 'dark');
    await page.setViewportSize({width: 1280, height: 900});
    await page.goto(pulse);
    await page.getByRole('heading', {name: 'Priorities', exact: true}).waitFor();
    expect(await page.getByRole('button', {name: 'Find opportunities with the assistant'}).count()).toBe(0);
    await noOverflow();
    await disclose('Recent replies');
    await phd.getByRole('link', {name: 'Prof. Lin Fixture'}).waitFor();
    expect(await phd.getByText('Gmail sync is interrupted.', {exact: false}).count()).toBe(0);
    await shoot('viewer-overview');
    await page.goto(`${pulse}/plugins/phd_application/opportunities`);
    await page.getByRole('link', {name: 'Search history', exact: true}).waitFor();
    expect(await page.getByRole('link', {name: 'Search directions', exact: true}).count()).toBe(0);
    await page.getByRole('button', {name: /^Closed or ineligible \d+$/}).click();
    await page.getByRole('link', {name: 'Distributed Systems PhD', exact: true}).click();
    await page.getByRole('heading', {name: 'Distributed Systems PhD', exact: true}).waitFor();
    expect(await page.getByRole('button', {name: 'Find opportunities with the assistant'}).count()).toBe(0);
    await noOverflow();
    await shoot('viewer-opportunities');
    expect(await page.getByRole('button', {name: 'Prepare outreach', exact: true}).count()).toBe(0);
    await page.getByRole('link', {name: 'Open application', exact: true}).click();
    await page.getByRole('link', {name: outreachTask, exact: true}).waitFor();
    expect(await page.getByRole('button', {name: 'Research with the assistant', exact: true}).count()).toBe(0);
    signedInUser = user;
    await post(`plugins/${plugin.id}/disable`, {});
    signedInUser = reader;
    await page.goto(`${base}/spaces/${space}/projects`);
    await page.getByRole('button', {name: 'New project', exact: true}).click();
    const standardDialog = page.getByRole('dialog', {name: 'New project'});
    await standardDialog.getByRole('textbox', {name: /Name/}).waitFor();
    expect(await standardDialog.getByRole('group', {name: 'Project type', exact: true}).count()).toBe(0);
    await noOverflow();
    await shoot('member-disabled-creation');
    signedInUser = user;
    await post(`plugins/${plugin.id}/enable`, {});
    signedInUser = reader;
    for (const copy of [
      {locale: 'en', theme: 'dark', width: 1280, archive: 'Archive', details: 'Application details', deadline: 'Online portal closes'},
      {locale: 'zh-CN', theme: 'light', width: 390, archive: '归档', details: '申请详情', deadline: 'Online portal closes'},
    ]) {
      await prefs(copy.locale, copy.theme);
      await page.setViewportSize({width: copy.width, height: 900});
      await page.goto(area);
      const shared = group('ETH Zurich');
      await shared.locator('h3 a').click();
      await page.getByText(copy.deadline, {exact: false}).first().waitFor();
      await expand(copy.details);
      expect(await page.getByRole('button', {name: copy.archive, exact: true}).isDisabled()).toBe(true);
      await page.getByText('Prof. Ada Example', {exact: true}).waitFor();
      await noOverflow();
      await shoot(`shared-application-${copy.locale}`);
    }
    await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [project, reader]);
    await prefs('en', 'dark');
    await page.goto(area);
    await group('ETH Zurich').locator('h3 a').click();
    await expand('Application details');
    const facts = page.getByRole('region', {name: 'Application details'});
    await expect.poll(() => facts.getByRole('button', {name: 'Archive', exact: true}).isEnabled()).toBe(true);
    await facts.getByLabel('Notes', {exact: true}).fill('Updated by a Project editor');
    await facts.getByRole('button', {name: 'Save', exact: true}).click();
    await expect.poll(async () => (await db.pool.query('SELECT notes FROM plugin_phd_application.applications WHERE id=$1', [seededId])).rows[0].notes)
      .toBe('Updated by a Project editor');
    await shoot('shared-application-editor');
    signedInUser = user;
    await prefs('en', 'dark');

    await page.setViewportSize({width: 1280, height: 900});
    const ordinary = await post('actions/project.create', {name: 'Ordinary Project'});
    await post('actions/official_plugin.project_binding.bind', {plugin_id: plugin.id, project_id: ordinary.data.id});
    await page.goto(`${base}/spaces/${space}/projects/${ordinary.data.id}`);
    await page.getByRole('link', {name: 'Applications', exact: true}).waitFor();
    await page.getByRole('heading', {name: 'Overview', exact: true}).waitFor();
    expect(await page.getByRole('region', {name: 'PhD overview', exact: true}).count()).toBe(0);
    await noOverflow();
    await shoot('ordinary-bound-project');

    // Unbinding closes the Area in place and keeps the records.
    const applicationIds = () => db.pool.query(
      'SELECT id FROM plugin_phd_application.applications WHERE space_id=$1 AND project_id=$2 ORDER BY id',
      [space, project],
    ).then(result => result.rows);
    const beforeUnbind = await applicationIds();
    await post('actions/official_plugin.project_binding.unbind', { plugin_id: plugin.id, project_id: project });
    await page.goto(area);
    await page.getByText('This module is disabled or you no longer have access.', { exact: true }).waitFor();
    expect(await applicationIds()).toEqual(beforeUnbind);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser?.close();
    const httpServer = webServer?.httpServer;
    if (httpServer) await new Promise<void>(resolve => httpServer.close(() => resolve()));
    await app.close();
  }
});
