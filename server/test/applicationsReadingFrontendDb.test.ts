import { it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { RainverPlugin } from '@rainver/protocol';
import { useTestDatabase } from './support/testDatabase.js';
import { seedSpaceOwnerProject, seedMainlineRoomsForAllProjects } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { loadConfig } from '../src/config.js';
import { projectsModule } from '../src/modules/projects/index.js';
import { pluginsModule } from '../src/modules/plugins/index.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { proposalsModule, __setProposalIdentityForTests } from '../src/modules/proposals/index.js';
import { informationDigestModule } from '../src/modules/informationDigest/index.js';
import { sourcesModule } from '../src/modules/sources/index.js';
import { roomsModule } from '../src/modules/rooms/index.js';
import { agentsModule } from '../src/modules/agents/index.js';
import { projectFoldersModule } from '../src/modules/projectFolders/index.js';
import { knowledgeModule } from '../src/modules/knowledge/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { PluginHost } from '../src/modules/plugins/host/index.js';
import { BUILT_IN_PLUGINS } from '../src/modules/plugins/builtInPlugins.js';
import { migrateOperationPlugin } from '../src/modules/plugins/operationMigrations.js';

/**
 * Project materials reading in a PhD Application Project, in the Project and in `/apply`: the Materials entry's
 * Reading tab shows the Project's one material list (the host's core list over the core Reading API) and the public
 * pages the package verified for its opportunities, each linked to its original page and back to its opportunity
 * record. Turning the package off removes the entry and its reading; turning it on again restores both. The core
 * Project Reading page is checked in both themes too. Real server, PostgreSQL and the Vite web app in Chromium;
 * screenshots go to APPLICATIONS_VISUAL_OUT.
 */
const db = useTestDatabase(import.meta.filename);
afterEach(() => { __setAuthIdentityForTests(null); __setProposalIdentityForTests(null); });

it('reads Project materials and verified public pages from the PhD Materials entry, in the Project and /apply, and hides them while the package is off', async () => {
  const plugin = BUILT_IN_PLUGINS.find(p => p.id === 'phd_application') as RainverPlugin;
  const space = randomUUID(), user = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project, projectName: 'PhD applications 2027', spaceType: 'personal' });
  await seedMainlineRoomsForAllProjects(db.pool);
  const port = await new Promise<number>(resolve => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const address = s.address() as { port: number }; s.close(() => resolve(address.port)); });
  });
  const config = loadConfig({ ...process.env, SERVER_DEBUG: 'false', SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: await mkdtemp(join(tmpdir(), 'rainver-phd-reading-')), PUBLIC_BASE_URL: `http://127.0.0.1:${port}` });
  const app = buildModuleServer(config, [projectsModule, pluginsModule, systemActionsModule, proposalsModule, informationDigestModule, sourcesModule, roomsModule, agentsModule, projectFoldersModule, knowledgeModule]);
  new PluginHost([plugin]).activate(app, config);
  __setAuthIdentityForTests(request => ({ spaceId: String(request.headers['x-rainver-space-id'] ?? request.headers['x-space-id'] ?? space), userId: user }));
  __setProposalIdentityForTests(() => ({ spaceId: space, userId: user }));
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${api}/api/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-space-id': space, 'idempotency-key': randomUUID() }, body: JSON.stringify(body) });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as { data: Record<string, any> };
  };
  await migrateOperationPlugin(db.pool, plugin);
  await post(`plugins/${plugin.id}/enable`, {});
  await post('actions/official_plugin.project_binding.bind', { plugin_id: plugin.id, project_id: project });
  // A Project material and an opportunity whose public pages the package verified (quotes with evidence references).
  await db.pool.query(`INSERT INTO source_items(id,space_id,project_id,owner_user_id,created_by_user_id,visibility,item_type,title,canonical_uri,source_uri,content_state,retention_policy,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES($1,$2,$3,$4,$4,'space_shared','external_url','Doctoral funding call 2027',$5,$5,'metadata_only','full_text',now(),now(),now(),now())`, [randomUUID(), space, project, user, 'https://uni.test/funding-call']);
  const opportunity = randomUUID(), ref = randomUUID(), quote = (excerpt: string) => ({ url: 'https://uni.test/phd/systems', excerpt, evidence_ref: ref });
  await db.pool.query(`INSERT INTO plugin_phd_application.opportunities(space_id,user_id,project_id,id,identity,evidence) VALUES($1,$2,$3,$4,'systems-2027',$5::jsonb)`, [space, user, project, opportunity, JSON.stringify({
    institution: 'Example University', title: 'PhD position in verified systems', reference: 'SYS-2027', round: '2027 intake',
    source: 'https://uni.test/phd/systems', fit: 'strong', fit_reason: 'Matches verified compilers',
    verification: { checked_at: '2026-12-01T09:00:00.000Z', status: { state: 'open', evidence: quote('Applications are open until March') },
      eligibility: quote('Applicants need an MSc in computer science'), funding: quote('Fully funded for four years'),
      deadline: { kind: 'fixed', at: '2027-03-01T00:00:00.000Z', evidence: quote('Deadline 1 March 2027') }, conflicts: [] },
  })]);

  const web = join(import.meta.dirname, '../../apps/web'), shots = process.env.APPLICATIONS_VISUAL_OUT ?? '/tmp/rainver-applications-visual';
  await mkdir(shots, { recursive: true });
  const vite = spawn(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: web, env: { PATH: process.env.PATH, API_URL: api }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let viteLog = '';
  vite.stdout.on('data', d => { viteLog += d; });
  vite.stderr.on('data', d => { viteLog += d; });
  const base = `http://127.0.0.1:${port}`;
  const { chromium } = await import(pathToFileURL(join(web, 'node_modules/playwright-core/index.mjs')).href);
  let browser: any;
  try {
    await expect.poll(async () => { try { return (await fetch(base)).status; } catch { return 0; } }, { timeout: 30000 }).toBe(200);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(60000);
    page.setDefaultNavigationTimeout(60000);
    const pageErrors: string[] = [];
    page.on('pageerror', (e: Error) => { pageErrors.push(e.message); });
    await page.route('**/api/v1/me', (route: any) => route.fulfill({ json: { id: user, email: 'fixture@test.invalid', display_name: 'Fixture person', default_space_id: space, created_at: new Date().toISOString(), avatar_url: null, last_login_at: null } }));
    await page.route('**/api/v1/me/spaces', (route: any) => route.fulfill({ json: [{ id: space, name: 'Test Space', type: 'personal', role: 'owner', status: 'active' }] }));
    await page.addInitScript(() => {
      if (!localStorage.getItem('rainver:locale')) localStorage.setItem('rainver:locale', 'en');
      if (!localStorage.getItem('rainver:theme')) localStorage.setItem('rainver:theme', 'dark');
    });
    const theme = (value: string) => page.evaluate((t: string) => localStorage.setItem('rainver:theme', t), value);
    const shoot = (name: string) => page.screenshot({ path: join(shots, `reading-${name}.png`), fullPage: true });
    const noOverflow = async () => expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth <= (globalThis as any).window.innerWidth)).toBe(true);
    const projectEntry = `${base}/spaces/${space}/projects/${project}/plugins/phd_application/materials`;
    const standaloneEntry = `${base}/spaces/${space}/apply/projects/${project}/materials`;
    const expectReading = async () => {
      await page.getByRole('tab', { name: 'Reading', exact: true }).click();
      await page.getByRole('heading', { name: 'Verified public pages', exact: true }).waitFor();
      await page.getByRole('link', { name: 'https://uni.test/phd/systems', exact: true }).waitFor();
      // The core list: the Project's material with why it is here, from the same Reading API as Project Reading.
      const row = page.getByRole('listitem').filter({ hasText: 'Doctoral funding call 2027' });
      await row.waitFor();
      await row.getByText('Project material', { exact: true }).waitFor();
      expect(new URL(page.url()).searchParams.get('view')).toBe('reading');
    };

    // In the Project: dark, then light; the record link opens the opportunity record in the package.
    await page.goto(projectEntry);
    await expectReading();
    await noOverflow();
    await shoot('project-dark-en');
    await page.getByRole('link', { name: 'Open record', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(`/spaces/${space}/projects/${project}/plugins/phd_application/opportunities?opportunity=${opportunity}`);
    await theme('light');
    await page.goto(projectEntry + '?view=reading');
    await expectReading();
    await shoot('project-light-en');

    // In /apply: the same tab and data, phone width, both themes.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(standaloneEntry);
    await expectReading();
    await noOverflow();
    await shoot('apply-phone-light-en');
    await theme('dark');
    await page.goto(standaloneEntry + '?view=reading');
    await expectReading();
    await noOverflow();
    await shoot('apply-phone-dark-en');
    await page.getByRole('link', { name: 'Open record', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/spaces/${space}/apply/projects/${project}/opportunities`);

    // Turned off: neither entry shows the reading; turned on again: both do.
    await post(`plugins/${plugin.id}/disable`, {});
    for (const entry of [projectEntry, standaloneEntry]) {
      await page.goto(entry + '?view=reading');
      await page.waitForTimeout(1500);
      expect(await page.getByRole('heading', { name: 'Verified public pages', exact: true }).count()).toBe(0);
      expect(await page.getByText('Doctoral funding call 2027').count()).toBe(0);
    }
    await shoot('apply-disabled-dark-en');
    await post(`plugins/${plugin.id}/enable`, {});
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const entry of [projectEntry, standaloneEntry]) {
      await page.goto(entry + '?view=reading');
      await page.getByRole('heading', { name: 'Verified public pages', exact: true }).waitFor();
      await page.getByText('Doctoral funding call 2027').first().waitFor();
    }

    // The core Project Reading page lists the same material, in both themes.
    for (const value of ['dark', 'light']) {
      await theme(value);
      await page.goto(`${base}/spaces/${space}/projects/${project}/sources?tab=materials`);
      await page.getByText('Doctoral funding call 2027').first().waitFor();
      await noOverflow();
      await shoot(`project-reading-${value}-en`);
    }
    expect(pageErrors).toEqual([]);
  } catch (error) {
    console.error(viteLog.slice(-4000));
    throw error;
  } finally {
    await browser?.close();
    vite.kill();
    await app.close();
  }
}, 300000);
