import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { registerProjectDocumentFiles } from '../src/modules/artifacts/documentFiles.js';
import { importableArtifacts } from '../src/modules/artifacts/fileImport.js';
import { artifactsModule } from '../src/modules/artifacts/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { FILE_COPY_JOB, runCopy } from '../src/modules/files/copies.js';
import { drawCovers, FILE_COVER_JOB } from '../src/modules/files/covers.js';
import { FILE_IMPORT_JOB, runImport } from '../src/modules/files/imports.js';
import { filesModule } from '../src/modules/files/index.js';
import { fileUseSites } from '../src/modules/files/useSites.js';
import { INGEST_VERIFY_JOB, verifyIngest } from '../src/modules/files/verification.js';
import { informationDigestModule } from "../src/modules/informationDigest/routeModule.js";
import { projectsModule } from '../src/modules/projects/index.js';
import { readerModule } from "../src/modules/reader/routeModule.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { fetchLargePdf } from '../src/modules/sources/linkDownload.js';
import { registerSourceItemFiles } from '../src/modules/sources/originalFiles.js';
import { lockSourceRetrievalRelease } from '../src/modules/sources/retrievalReleaseLocks.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { seedSpaceOwnerProject } from './support/domainSeeds.js';
import { claimJobForHandler } from './support/jobClaim.js';
import { startMockUpstream } from './support/mockUpstream.js';
import { buildModuleServer } from './support/moduleServer.js';
import { fixtureServerGuard } from './support/outboundGuard.js';
import { resetTables } from './support/resetTables.js';
import { useTestDatabase } from './support/testDatabase.js';

/**
 * Adding material in the built app against the real routes, jobs, storage and PostgreSQL: a batch of files with a dropped
 * connection, a failure tried again and duplicates settled at the end; an upload that goes on after the page was loaded
 * again; links; and what Rainver holds already. Only the account, the shell's other data and the outside server are fixtures.
 */
const webRequire = createRequire(resolve('../apps/web/package.json'));
const db = useTestDatabase(import.meta.filename);
const shots = process.env.ADD_MATERIAL_SCREENSHOTS ?? '/tmp/rainver-add-material';
const MB = 1024 ** 2, PART = 8 * MB;
const rows = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows;

let browser: any, preview: any, model: Buffer;
beforeAll(async () => {
  registerSourceItemFiles();
  registerProjectDocumentFiles();
  await mkdir(shots, { recursive: true });
  ({ preview } = await import(pathToFileURL(webRequire.resolve('vite')).href));
  browser = await webRequire('playwright-core').chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const page = await browser.newPage();
  await page.setContent('<h1 style="font-size:60px">Tide pools</h1><p style="font-size:24px">A synthetic paper with a first page that a cover can show.</p>');
  model = await page.pdf({ format: 'A4' });
  await page.close();
});
afterAll(async () => { fileUseSites.__resetForTests(); await browser?.close(); });

/** A real PDF that is like no other, of about the given size. */
const paper = (mark: string, bytes = 0) => Buffer.concat([model, Buffer.from(`\n%${mark}\n`), Buffer.alloc(bytes, 'x'), Buffer.from('\n%%EOF\n')]);

const en = {
  add: 'Add material', add5: 'Add 5 files', retry: 'Try flaky.pdf again', settle: '2 files are there already, or have the name of one that is', decide: 'What happens to survey.pdf', version: 'Add as a new version of “survey.pdf”',
  go: 'Continue', close: 'Close', added: 'Added', all: 'All material', link: 'Link', address: 'Address', addLink: 'Add link', page: 'Saved as an article', held: 'Rainver', outputs: 'Agent outputs', look: 'Look in',
  addOne: 'Add 1 file', again: 'Choose slow.pdf again', quota: 'It does not fit into your free space.', notPdf: 'Reading takes PDF files only.', shared: 'Everyone in the Project', stopped: '1 not added', title: 'Title of plain.pdf', existing: 'Uses the file that was there', versioned: 'Added as a new version',
};
const zh: typeof en = {
  add: '添加资料', add5: '添加 5 个文件', retry: '重试 flaky.pdf', settle: '2 个文件已经存在，或与已有文件同名', decide: '如何处理 survey.pdf', version: '添加为“survey.pdf”的新版本',
  go: '继续', close: '关闭', added: '已添加', all: '全部资料', link: '链接', address: '网址', addLink: '添加链接', page: '已保存为文章', held: 'Rainver 中', outputs: 'Agent 的产出', look: '查找位置',
  addOne: '添加 1 个文件', again: '重新选择 slow.pdf', quota: '剩余容量放不下。', notPdf: '阅读只接受 PDF 文件。', shared: '项目中的所有人', stopped: '1 个未添加', title: 'plain.pdf 的标题', existing: '使用已有的文件', versioned: '已添加为新版本',
};

it.each([['en', 'light', 1280], ['en', 'dark', 390], ['zh-CN', 'dark', 1280], ['zh-CN', 'light', 390]] as const)('adds material (%s, %s, %s)', async (locale, theme, width) => {
  const say = locale === 'en' ? en : zh, phone = width < 768;
  // The storage of each case is new, which is taken for one that is not mounted while files are known.
  await resetTables(db.pool, ['file_ingests', 'file_uses', 'file_versions', 'files', 'file_blob_locations', 'file_blobs'], { cascade: true });
  const personal = randomUUID(), team = randomUUID(), owner = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space: personal, owner, project: randomUUID(), spaceName: 'Personal Studio' });
  await rows("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Research Team', 'team', now(), now())", [team]);
  await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), team, owner]);
  await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Tidal ecology', 'active', now(), now())", [project, team, owner]);

  const home = await mkdtemp(join(tmpdir(), 'rainver-add-material-')), device = join(home, 'device');
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, FILE_STORAGE_DEFAULT_QUOTA_BYTES: String(80 * MB) });
  await mkdir(device);
  const onDevice = async (name: string, bytes: Buffer) => {
    const path = join(device, name);
    await writeFile(path, bytes);
    await utimes(path, 1_700_000_000, 1_700_000_000);
    return path;
  };
  const upstream = await startMockUpstream((request, response) => {
    const body = request.url === '/tides.pdf' ? paper('from a link') : Buffer.from('<html><title>A post</title><p>Text</p></html>');
    response.writeHead(200, { 'content-type': request.url === '/tides.pdf' ? 'application/pdf' : 'text/html', 'content-length': body.length });
    response.end(body);
  });

  const app = buildModuleServer(config, [systemActionsModule, filesModule, sourcesModule, readerModule, artifactsModule, projectsModule, informationDigestModule]);
  __setAuthIdentityForTests(request => ({ userId: owner, spaceId: String(request.headers['x-rainver-space-id'] ?? (request.query as { space_id?: string }).space_id ?? personal) }));
  const backend = await app.listen({ host: '127.0.0.1', port: 0 });
  const web = await preview({ root: resolve('../apps/web'), configFile: false, preview: { host: '127.0.0.1', port: 0, proxy: { '/api/v1': { target: backend } } } });
  const base = `http://127.0.0.1:${web.httpServer.address().port}`;
  Object.assign(config, { frontendUrl: base });

  // The queue's worker for what files need.
  const signal = new AbortController().signal, handlers: Record<string, (job: Awaited<ReturnType<typeof claimJobForHandler>>) => Promise<unknown>> = {
    [INGEST_VERIFY_JOB]: job => verifyIngest(config, job),
    [FILE_IMPORT_JOB]: job => runImport(config, job, signal, lockSourceRetrievalRelease, { fetchLink: fetchLargePdf(fixtureServerGuard), artifacts: importableArtifacts }),
    [FILE_COPY_JOB]: job => runCopy(config, job, signal, lockSourceRetrievalRelease),
    [FILE_COVER_JOB]: job => drawCovers(config, job, signal),
  };
  let working = true;
  const failures: string[] = [], refusals: string[] = [];
  const worker = (async () => {
    while (working) {
      const [job] = await rows("SELECT id, job_type FROM jobs WHERE status = 'pending' AND job_type = ANY($1) ORDER BY created_at LIMIT 1", [Object.keys(handlers)]);
      if (!job) { await new Promise(done => { setTimeout(done, 50); }); continue; }
      await handlers[job.job_type]!(await claimJobForHandler(db.pool, job.id)).catch((error: Error) => failures.push(`${job.job_type}: ${error.message}`));
      await rows("UPDATE jobs SET status = 'completed' WHERE id = $1", [job.id]);
    }
  })();

  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, serviceWorkers: 'block' });
  try {
    await context.addInitScript(([lang, look]: string[]) => { localStorage.setItem('rainver:locale', lang!); localStorage.setItem('rainver:theme', look!); }, [locale, theme]);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (error: Error) => failures.push(error.message));
    page.on('response', (answer: any) => { if (answer.status() >= 400 && answer.status() !== 404) refusals.push(`${answer.status()} ${answer.request().method()} ${answer.url().replace(base, '')}`); });
    /** Offsets that parts of each file were sent from, and what goes wrong with a request. */
    const parts: number[] = [];
    let breaks: (request: { method: string; path: string; offset: number; body: any }) => 'lost' | 'refused' | undefined = () => undefined;
    await page.route('**/api/v1/**', async (route: any) => {
      const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v1', ''), method = request.method();
      const offset = Number(request.headers()['upload-offset'] ?? -1), body = path.startsWith('/actions/') ? request.postDataJSON() : null;
      const broken = breaks({ method, path, offset, body });
      if (broken) return broken === 'lost' ? route.abort('connectionreset') : route.fulfill({ status: 503, json: { error: { code: 'operation_temporarily_unavailable', message: 'Try again' } } });
      if (method === 'PATCH') parts.push(offset);
      if (path === '/me') return route.fulfill({ json: { id: owner, display_name: 'Ada', email: 'ada@example.test', default_space_id: personal, is_instance_admin: false } });
      if (path === '/me/spaces') return route.fulfill({ json: [{ id: personal, name: 'Personal Studio', type: 'personal', role: 'owner' }, { id: team, name: 'Research Team', type: 'team', role: 'owner' }] });
      if (path === '/plugins/effective') return route.fulfill({ json: { plugins: {} } });
      if (/^\/(files|actions|queries|reader|sources|artifacts|projects|spaces|me\/reading|me\/files)(\/|$)/.test(path)) return route.continue();
      return route.fulfill({ status: 404, json: { detail: 'Outside this fixture' } });
    });
    const shot = async (name: string) => {
      await page.waitForFunction(() => (globalThis as any).document.getAnimations().every((each: any) => each.playState !== 'running' || each.effect.getTiming().iterations === Infinity));
      expect(await page.evaluate(() => { const root = (globalThis as any).document.documentElement; return root.scrollWidth <= root.clientWidth + 1; }), `${name} overflows`).toBe(true);
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-${name}.png` });
    };
    const dialog = page.getByTestId('add-material'), button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const row = (name: string) => dialog.getByTestId('add-row').filter({ hasText: name });
    const choose = (...paths: string[]) => dialog.getByTestId('add-files').setInputFiles(paths);
    const option = async (label: string, name: string) => { await button(label).click(); await page.getByRole('option', { name, exact: true }).click(); };
    const entry = page.getByRole('button', { name: say.add, exact: true }).filter({ visible: true });

    // A batch: one connection is lost, one file is refused once, two are there already.
    await page.goto(`${base}/spaces/${personal}/library/reading`);
    await entry.first().waitFor();
    await shot('reading-empty');
    await entry.first().click();
    await dialog.waitFor();
    await choose(await onDevice('survey.pdf', paper('first edition')), await onDevice('kept.pdf', paper('kept')));
    await dialog.getByRole('button', { name: locale === 'en' ? 'Add 2 files' : '添加 2 个文件', exact: true }).click();
    await row('kept.pdf').getByText(say.added, { exact: true }).waitFor();
    await row('survey.pdf').getByText(say.added, { exact: true }).waitFor();
    await button(say.close).first().click();
    await dialog.waitFor({ state: 'hidden' });

    await entry.first().click();
    let lost = 0, refused = 0;
    breaks = ({ method, path, offset, body }) => {
      if (method === 'PATCH' && offset === PART && !lost++) return 'lost';
      if (path === '/actions/file.upload.begin' && body.file_name === 'flaky.pdf' && !refused++) return 'refused';
      return undefined;
    };
    parts.length = 0;
    await choose(await onDevice('large.pdf', paper('large', 18 * MB)), await onDevice('plain.pdf', paper('plain')), await onDevice('flaky.pdf', paper('flaky')),
      await onDevice('survey.pdf', paper('second edition')), await onDevice('copy of kept.pdf', paper('kept')), await onDevice('notes.txt', Buffer.from('text')), await onDevice('huge.pdf', paper('huge', 75 * MB)));
    await dialog.getByText(say.quota).waitFor();
    await dialog.getByText(say.notPdf).waitFor();
    await dialog.getByRole('textbox', { name: say.title }).fill('A plain paper');
    await shot('chosen');
    // The list scrolls above the buttons, and nothing of it shows below them.
    const body = dialog.getByTestId('add-body');
    await body.evaluate((box: any) => { box.scrollTop = 20; });
    expect(await body.evaluate((box: any) => [box.scrollTop, box.parentElement.scrollHeight - box.parentElement.clientHeight])).toEqual([20, 0]);
    expect((await body.boundingBox()).y + (await body.boundingBox()).height).toBeLessThanOrEqual((await button(say.close).first().boundingBox()).y);
    await shot('chosen-scrolled');
    if (phone) {
      await page.setViewportSize({ width: 320, height: 700 });
      await shot('chosen-320');
      const box = await button(say.close).last().boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(43.5);
      await page.setViewportSize({ width, height: 844 });
    }
    await button(say.add5).click();
    await dialog.getByRole('progressbar').first().waitFor();
    await shot('sending');
    await button(say.retry).waitFor();
    await dialog.getByText(say.settle).waitFor({ timeout: 30_000 });
    expect(lost).toBeGreaterThan(1);
    // The part that was lost is sent again from where it began, and nothing before it.
    expect(parts.filter(offset => offset > 0)).toEqual([PART, 2 * PART]);
    await shot('decide');
    await button(say.retry).click();
    await dialog.getByText(say.settle).waitFor();
    await row('flaky.pdf').getByText(say.added, { exact: true }).waitFor();
    await option(say.decide, say.version);
    await shot('decided');
    await button(say.go).click();
    await row('survey.pdf').getByText(say.versioned).waitFor();
    await row('copy of kept.pdf').getByText(say.existing).waitFor();
    await shot('done');
    await button(say.close).first().click();
    const held = await rows(`SELECT i.title, count(v.id)::int AS versions FROM source_items i JOIN file_uses u ON u.source_item_id = i.id JOIN file_versions v ON v.file_id = u.file_id
      WHERE i.space_id = $1 AND i.owner_user_id = $2 GROUP BY i.id, i.title ORDER BY i.title`, [personal, owner]);
    expect(held).toEqual([{ title: 'A plain paper', versions: 1 }, { title: 'flaky.pdf', versions: 1 }, { title: 'kept.pdf', versions: 1 }, { title: 'large.pdf', versions: 1 }, { title: 'survey.pdf', versions: 2 }]);

    // Among all material, with the picture of its first page, and not among what is still to read.
    expect(await page.locator('[data-reading-row]').count()).toBe(0);
    await page.getByRole('button', { name: say.all, exact: true }).click();
    await page.getByRole('link', { name: 'A plain paper', exact: true }).waitFor();
    await expect.poll(async () => { await page.reload(); await page.getByRole('link', { name: 'A plain paper', exact: true }).waitFor(); await page.waitForTimeout(500); return page.getByTestId('file-cover').locator('img').count(); }, { timeout: 30_000 }).toBe(5);
    await shot('reading-all');

    // The page is loaded again in the middle of an upload.
    const slow = await onDevice('slow.pdf', paper('slow', 12 * MB));
    breaks = ({ method, offset }) => method === 'PATCH' && offset === PART ? 'lost' : undefined;
    parts.length = 0;
    await entry.first().click();
    await choose(slow);
    await button(say.addOne).click();
    await expect.poll(async () => (await rows("SELECT received_bytes FROM file_ingests WHERE file_name = 'slow.pdf' AND user_id = $1", [owner]))[0]?.received_bytes, { timeout: 15_000 }).toBe(String(PART));
    page.once('dialog', (asked: any) => void asked.accept());
    await page.reload();
    await page.getByRole('button', { name: say.stopped, exact: true }).filter({ visible: true }).first().click();
    await button(say.again).waitFor();
    await shot('interrupted');
    breaks = () => undefined;
    await choose(slow);
    await row('slow.pdf').getByText(say.added, { exact: true }).waitFor();
    expect(parts).toEqual([0, PART]);
    expect(await rows("SELECT state FROM file_ingests WHERE file_name = 'slow.pdf' AND user_id = $1", [owner])).toEqual([{ state: 'committed' }]);

    // A link to a PDF, and one to a page.
    await dialog.getByRole('tab', { name: say.link, exact: true }).click();
    for (const path of ['/tides.pdf', '/post']) {
      await dialog.getByLabel(say.address, { exact: true }).fill(`${upstream.baseUrl}${path}`);
      await button(say.addLink).click();
    }
    await row('tides.pdf').getByText(say.added, { exact: true }).waitFor();
    await row('/post').getByText(say.page).waitFor();
    await shot('links');
    await button(say.close).first().click();

    // A Project of another Space: shared there, from the own Reading and from what an Agent produced.
    const output = randomUUID(), path = `${team}/${output}.pdf`;
    await mkdir(dirname(join(config.artifactStorageRoot, path)), { recursive: true });
    await writeFile(join(config.artifactStorageRoot, path), paper('an output'));
    await rows(`INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, exportable, storage_path, mime_type, created_at, updated_at)
      VALUES ($1, $2, 'document', 'Agent report', '[]', $3, $4, 'private', true, $5, 'application/pdf', now(), now())`, [output, team, owner, project, path]);
    await page.goto(`${base}/spaces/${team}/projects/${project}/sources`);
    await entry.first().waitFor();
    await shot('project');
    await entry.first().click();
    await dialog.getByText('Tidal ecology', { exact: false }).waitFor();
    await dialog.getByText(say.shared, { exact: true }).waitFor();
    await dialog.getByRole('tab', { name: say.held, exact: true }).click();
    await dialog.getByRole('checkbox', { name: /A plain paper/ }).check();
    await shot('held');
    await button(say.addOne).click();
    await row('A plain paper').getByText(say.added, { exact: true }).waitFor();
    await option(say.look, say.outputs);
    await dialog.getByRole('checkbox', { name: /Agent report/ }).check();
    await button(say.addOne).click();
    await row('Agent report').getByText(say.added, { exact: true }).waitFor();
    await shot('project-done');
    await button(say.close).first().click();
    expect((await rows('SELECT visibility FROM source_items WHERE space_id = $1 AND project_id = $2', [team, project])).map(({ visibility }) => visibility)).toEqual(['space_shared', 'space_shared']);
    await page.goto(`${base}/spaces/${team}/projects/${project}/sources?tab=materials`);
    await page.getByRole('link', { name: /Agent report/ }).waitFor();
    await shot('project-materials');
    expect(failures).toEqual([]);
  } catch (error) {
    // What the page showed when it went wrong, with what the server refused.
    for (const page of context.pages()) await page.screenshot({ path: `${shots}/failed-${locale}-${width}.png` }).catch(() => undefined);
    console.error('Add material failed', locale, width, failures, refusals);
    throw error;
  } finally {
    working = false;
    await worker;
    await context.close();
    await new Promise<void>(done => { web.httpServer.close(() => done()); });
    __setAuthIdentityForTests(null);
    await app.close();
    await upstream.close();
    await rm(home, { recursive: true, force: true });
  }
});
