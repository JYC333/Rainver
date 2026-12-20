// Run from a built Host package with an unpacked official extension in a
// disposable directory. Never use an existing browser profile for this test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserFixture } from './browserFixture.mjs';
import { connectionProgram } from '../dist/browserTask.js';
import { executeBrowser, runProgram } from '../dist/browserHost.js';

const { CHROMIUM_EXECUTABLE: chrome, PLAYWRIGHT_EXTENSION_DIR: extension, DISPLAY, XAUTHORITY } = process.env;
assert(chrome && extension && DISPLAY && XAUTHORITY);
const manifest = createRequire(import.meta.url).resolve('@playwright/mcp/package.json');
const { chromium } = createRequire(manifest)('playwright');
const home = await mkdtemp(join(tmpdir(), 'rainver-extension-'));
const profile = join(home, 'profile');
const env = { HOME: home, DISPLAY, XAUTHORITY, PATH: '/usr/bin:/bin' };
const client = new Client({ name: 'Rainver-test', version: '1.0.0' });
const fixture = await browserFixture(home);
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: chrome,
    env,
    headless: false,
    ignoreHTTPSErrors: true,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--disable-background-networking',
      '--host-resolver-rules=MAP fixture.test ~NOTFOUND',
    ],
  });
  const page = context.pages()[0];
  await page.goto(fixture.origin + '/work/editor');
  const original = await context.newPage();
  await original.setContent('<title>Original tab</title>Original');
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 5000 }));
  assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), '0.7.0');
  const group = 'Rainver-' + randomUUID();
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      cwd: home,
      env: { ...env, NODE_EXTRA_CA_CERTS: fixture.cert },
      stderr: 'ignore',
      args: [
        join(import.meta.dirname, '../dist/browserMcp.js'),
        'extension://chrome/Default?' + new URLSearchParams({ executablePath: chrome, userDataDir: profile }),
        group,
      ],
    }),
  );
  const settings = {
    browser: 'chrome',
    origin: fixture.origin,
    edit: true,
    navigate: true,
    capture: true,
    unknown_effects: false,
    share_counts: false,
  };
  const base = {
    kind: 'execute',
    agent: randomUUID(),
    task: randomUUID(),
    host: randomUUID(),
    grant: randomUUID(),
    launch: randomUUID(),
    summary: false,
    command: { action: 'inspect' },
    expires: Date.now() + 30000,
    settings,
  };
  const call = (command) => executeBrowser(client, { ...base, command });
  const approval = context.waitForEvent('page', { timeout: 8000 });
  const reading = runProgram(client, connectionProgram('connect'));
  reading.catch(() => {});
  const approve = await approval;
  await approve.waitForURL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html**', {
    timeout: 5000,
  });
  assert(!new URL(approve.url()).searchParams.has('token'));
  assert(approve.url().startsWith('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html'));
  await approve.getByText('Selected non-root page', { exact: true }).first().click({ timeout: 4000 });
  if (process.env.BROWSER_CONFIRMATION_SHOT)
    await approve.screenshot({ path: process.env.BROWSER_CONFIRMATION_SHOT });
  await approve.getByText('Allow', { exact: true }).click({ timeout: 4000 });
  assert.equal((await reading).status, 'connected');
  const selected = { ...base, grant: randomUUID(), task: randomUUID(),
    settings: { ...settings, existing_tab: true, unknown_effects: true } };
  const onSelected = (command) => executeBrowser(client, { ...selected, command });
  const existing = await onSelected({ action: 'inspect' });
  assert.equal(existing.page.title, 'Selected non-root page');
  const push = await onSelected({ action: 'prepare', kind: 'click', label: 'Push state' });
  assert.equal((await onSelected({ action: 'click', target: push.target })).status, 'acted');
  assert.equal(new URL(page.url()).pathname, '/work/pushed');
  assert.equal((await executeBrowser(client, { ...selected, grant: randomUUID(), task: randomUUID() })).status, 'page_changed');
  assert.equal((await runProgram(client, connectionProgram('stop', selected.grant))).status, 'released');
  assert(!page.isClosed());
  assert.equal((await runProgram(client, connectionProgram('resume', selected.grant))).status, 'authorization_resumed');
  assert.equal((await onSelected({ action: 'inspect' })).page.title, 'Selected non-root page');
  await runProgram(client, connectionProgram('finish', selected.grant, selected.task));
  assert(!page.isClosed());
  const result = await call({ action: 'inspect' });
  assert.match(result.page.text, /Rainver Fixture/);
  const taskPage = context.pages().find((p) => p !== page && p.url().startsWith(fixture.origin));
  assert(taskPage);
  assert.deepEqual(
    await worker.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title)),
    [group],
  );
  assert.equal(await original.evaluate(() => document.visibilityState), 'visible');
  assert.deepEqual(
    (await call({ action: 'list_controls' })).controls.map((c) => c.label),
    ['Draft'],
  );
  const shot = await call({ action: 'capture' });
  assert.equal(shot.masked, 2);
  const prepared = await call({ action: 'prepare', kind: 'insert_text', label: 'Draft' });
  assert.equal(prepared.status, 'prepared');
  assert.equal(
    (await call({ action: 'insert_text', text: 'Synthetic edit', target: prepared.target })).status,
    'acted',
  );
  assert.match(await taskPage.locator('div').innerText(), /Synthetic edit/);
  assert.equal((await call({ action: 'inspect' })).status, 'page');
  await taskPage.keyboard.press('ArrowRight');
  assert.equal((await call({ action: 'inspect' })).status, 'page_changed');
  await taskPage.goto(fixture.origin + '/work/editor');
  assert.equal((await runProgram(client, connectionProgram('resume', base.grant))).status, 'resumed');
  assert.equal((await call({ action: 'list_controls' })).status, 'page_changed');
  assert.equal((await call({ action: 'inspect' })).page.title, 'Selected non-root page');
  const another = { ...base, launch: randomUUID(), task: randomUUID(), command: { action: 'inspect' } };
  assert.equal((await executeBrowser(client, another)).status, 'page');
  assert.equal(context.pages().filter((p) => p !== page && p.url().startsWith(fixture.origin)).length, 2);
  await runProgram(client, connectionProgram('finish', base.grant, another.task));
  await runProgram(client, connectionProgram('finish', base.grant, base.task));
  assert(!taskPage.isClosed());
  assert.equal(context.pages().filter((p) => p !== page && p.url().startsWith(fixture.origin)).length, 1);
  assert.equal(await original.title(), 'Original tab');
  assert.equal(await original.evaluate(() => document.visibilityState), 'visible');
  if (process.env.BROWSER_LOSS_CHECK) {
    const closed = new Promise((resolve) => {
      client.onclose = resolve;
    });
    await context.close();
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('MCP remained live')), 5000).unref()),
    ]);
    await assert.rejects(runProgram(client, connectionProgram('monitor')));
    console.log('Browser loss closed the stdio connection and monitor could not relaunch');
  } else await client.close();
  if (!process.env.BROWSER_LOSS_CHECK) assert(!page.isClosed() && !original.isClosed());
  console.log(
    'Official extension confirmed, grouped, inspected, masked, edited and disconnected with both tabs retained',
  );
} finally {
  await client.close();
  fixture.close();
  await context?.close();
  await rm(home, { recursive: true, force: true });
}
