import { execFileSync } from 'node:child_process';
import { stageWindowsCli } from '../src/browserWindows.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserAllows, BrowserRequestSchema, BrowserSettingsSchema, type BrowserRequest } from '@rainver/protocol';
import { expect, it, vi } from 'vitest';
import { browserFixture } from './browserFixture.mjs';
import { connectionProgram } from '../src/browserTask.js';
import { browserRequest, executeBrowser, interruptBrowserRequests, runProgram, stopBrowsers } from '../src/browserHost.js';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, existsSync: (path: string) => path === '/opt/google/chrome/chrome' || fs.existsSync(path) };
});

const base: Extract<BrowserRequest, { kind: 'execute' }> = {
  kind: 'execute',
  agent: randomUUID(),
  task: randomUUID(),
  host: randomUUID(),
  grant: randomUUID(),
  launch: randomUUID(),
  summary: false,
  expires: Date.now() + 60000,
  command: { action: 'inspect' },
  settings: {
    browser: 'chrome',
    origin: 'https://fixture.test',
    edit: true,
    navigate: true,
    capture: true,
    unknown_effects: false,
    share_counts: false,
  },
};
it('has no caller script, URL, submit or shared read authority in edit mode', () => {
  for (const key of ['code', 'url', 'tool', 'filename', 'token'])
    expect(BrowserRequestSchema.safeParse({ ...base, [key]: 'x' }).success).toBe(false);
  expect(BrowserRequestSchema.safeParse({ ...base, command: { action: 'inspect', code: 'x' } }).success).toBe(
    false,
  );
  for (const action of ['click', 'click_point', 'insert_text_and_enter'] as const)
    expect(browserAllows(base.settings, action, false)).toBe(false);
  expect(browserAllows(base.settings, 'inspect', true)).toBe(false);
  expect(browserAllows({ ...base.settings, edit: false }, 'insert_text', false)).toBe(false);
  for (const start_path of ['//outside.test/', '/\\outside.test/', 'https://outside.test/', '/a/../b'])
    expect(BrowserSettingsSchema.safeParse({ ...base.settings, start_path }).success).toBe(false);
  expect(BrowserSettingsSchema.safeParse({ ...base.settings, start_path: '/work/editor' }).success).toBe(true);
  for (const restricted of [{ launch_browser: true }, { share_counts: true }, { scheduled: true }, { delegated: true },
    { sites: [{ origin: 'https://other.test', browser: 'chrome' }] }])
    expect(BrowserSettingsSchema.safeParse({ ...base.settings, existing_tab: true, ...restricted }).success).toBe(false);
});
it.skipIf(!process.env.CHROMIUM_EXECUTABLE)(
  'uses official stdio MCP in isolated Chromium for synthetic reads, private capture, rich text and takeover',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rainver-mcp-test-'));
    const site = await browserFixture(dir);
    const config = join(dir, 'mcp.json');
    await writeFile(config, JSON.stringify({ browser: { launchOptions: { args: ['--ignore-certificate-errors'] } } }));
    const request = { ...base, settings: { ...base.settings, origin: site.origin } };
    const client = new Client({ name: 'Rainver-test', version: '1.0.0' });
    const cli = join(createRequire(import.meta.url).resolve('@playwright/mcp/package.json'), '..', 'cli.js');
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            cli,
            '--config', config,
            '--isolated',
            '--ignore-https-errors',
            '--headless',
            '--executable-path',
            process.env.CHROMIUM_EXECUTABLE!,
            '--snapshot-mode',
            'none',
            '--no-webmcp',
            '--codegen',
            'none',
          ],
          cwd: dir,
          env: { NODE_EXTRA_CA_CERTS: site.cert },
        }),
      );
      const fixture = async (code: string) =>
        client.callTool({ name: 'browser_run_code_unsafe', arguments: { code } });
      expect(await runProgram(client, connectionProgram('connect'))).toMatchObject({ status: 'connected' });
      const call = (command: typeof base.command) => executeBrowser(client, { ...request, command });
      const page = await call({ action: 'inspect' });
      expect(page).toMatchObject({
        status: 'page',
        page: { links: [{ label: 'Next' }, { label: 'Redirect' }], text: expect.stringContaining('Fixture') },
      });
      expect(JSON.stringify(page)).not.toContain('hidden');
      const shared = await executeBrowser(client, {
        ...request,
        summary: true,
        settings: { ...request.settings, share_counts: true },
      });
      expect(shared).toMatchObject({
        status: 'page',
        page: { text: expect.stringMatching(/^\d+$/), title: '', links: [] },
      });
      expect(await call({ action: 'follow_link', link: 1 })).toEqual({ status: 'navigated' });
      expect(await call({ action: 'back' })).toEqual({ status: 'navigated' });
      expect(await call({ action: 'inspect' })).toMatchObject({ status: 'page' });
      const image = await call({ action: 'capture' });
      expect(image).toMatchObject({ status: 'image', masked: 2 });
      expect(await call({ action: 'list_controls' })).toMatchObject({
        status: 'controls',
        controls: [{ label: 'Draft' }],
      });
      expect(
        await executeBrowser(client, {
          ...base,
          command: { action: 'list_controls' },
          settings: { ...base.settings, origin: 'https://other.test' },
        }),
      ).toMatchObject({ status: 'page_changed' });
      const result = await call({ action: 'prepare', kind: 'insert_text', label: 'Draft' });
      if (result.status !== 'prepared') throw new Error('not prepared');
      const text = 'literal "); throw new Error("injection"); //';
      expect(await call({ action: 'insert_text', target: result.target, text })).toEqual({ status: 'acted', receipt: 'text_verified' });
      const check = await fixture("async page=>page.context().pages()[1].locator('div').innerText()");
      expect(JSON.stringify(check)).toContain('literal');
      expect(await call({ action: 'insert_text', target: result.target, text })).toMatchObject({
        status: 'target_expired',
      });
      const continued = await call({ action: 'prepare', kind: 'insert_text', label: 'Draft' });
      if (continued.status !== 'prepared') throw new Error('missing continuation target');
      expect(await call({ action: 'insert_text', target: continued.target, text: ' next' })).toEqual({
        status: 'acted', receipt: 'text_verified',
      });
      const next = await call({ action: 'prepare', kind: 'insert_text', label: 'Draft' });
      if (next.status !== 'prepared') throw new Error('missing next target');
      await fixture(`async page=>{
      const p=page.context().pages()[1];
      await p.evaluate(()=>document.addEventListener('input',()=>window.__rainverPause('keydown','a'),{once:true}));
    }`);
      expect(
        await executeBrowser(client, {
          ...request,
          settings: { ...request.settings, unknown_effects: true },
          command: { action: 'insert_text_and_enter', target: next.target, text: 'test' },
        }),
      ).toEqual({ status: 'effect_uncertain' });
      expect(
        JSON.stringify(await fixture("async p=>p.context().pages()[1].locator('div div').count()")),
      ).toContain('Result\\n0');
      expect(await call({ action: 'inspect' })).toMatchObject({ status: 'page_changed' });
      const other = { ...request, task: randomUUID(), agent: randomUUID(), launch: randomUUID() };
      expect(await executeBrowser(client, other)).toMatchObject({ status: 'page' });
      expect(
        await executeBrowser(client, { ...other, command: { action: 'follow_link', link: 2 } }),
      ).toMatchObject({ status: 'page_changed' });
      await runProgram(client, connectionProgram('stop', request.grant));
      expect(await runProgram(client, connectionProgram('monitor'))).toMatchObject({ active: 0, paused: 0 });

      const editor = { ...request, grant: randomUUID(), task: randomUUID(),
        settings: { ...request.settings, start_path: '/work/editor', unknown_effects: true, forms: true } };
      const edit = (command: typeof base.command) => executeBrowser(client, { ...editor, command, expires: Date.now() + 30000 });
      const prepare = async (label: string, kind: 'click' | 'insert_text') => {
        const prepared = await edit({ action: 'prepare', label, kind });
        if (prepared.status !== 'prepared') throw new Error('not prepared: ' + JSON.stringify(prepared));
        return prepared.target;
      };
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page', page: { title: 'Selected non-root page' } });
      for (const label of ['Push state', 'Replace state']) {
        const target = await prepare(label, 'click');
        expect(await edit({ action: 'click', target })).toEqual({ status: 'acted' });
        expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page' });
      }
      // A control that never comes to rest is clicked once where it is, and stops nothing.
      const drift = (animation: string) => fixture(`async anchor => anchor.context().pages()
        .find(x => x.url().endsWith('/work/replaced')).getByText('Moving').evaluate(e => { e.style.animation = '${animation}'; })`);
      await drift('drift .3s infinite alternate linear');
      const moving = await prepare('Moving', 'click');
      expect(await edit({ action: 'click', target: moving })).toEqual({ status: 'acted' });
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page' });
      expect(JSON.stringify(await fixture(`async anchor => anchor.context().pages()
        .find(x => x.url().endsWith('/work/replaced')).getByText('Moving').getAttribute('data-clicks')`)))
        .toContain('Result\\n\\"1\\"');
      await drift('none');
      // A screenshot or an aim that fails has done nothing, so the page stays usable.
      const broken = (code: string) => fixture(`async anchor => {
        const p = anchor.context().pages().find(x => x.url().endsWith('/work/replaced'));
        ${code}
      }`);
      await broken(`p.screenshot = async () => { throw new Error('timeout'); };`);
      expect(await edit({ action: 'capture' })).toEqual({ status: 'capture_refused', reason: 'capture_failed' });
      await broken(`await p.evaluate(() => Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }));`);
      expect(await edit({ action: 'capture' })).toEqual({ status: 'capture_refused', reason: 'tab_not_visible' });
      await broken(`delete p.screenshot; await p.evaluate(() => { delete document.visibilityState; });`);
      expect(await edit({ action: 'capture' })).toMatchObject({ status: 'image' });
      const unaimed = await prepare('Moving', 'click');
      await broken(`await p.evaluate(() => { document.elementFromPoint = () => { throw new Error('no'); }; });`);
      expect(await edit({ action: 'click', target: unaimed })).toEqual({ status: 'target_expired' });
      await broken(`await p.evaluate(() => { delete document.elementFromPoint; });`);
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page' });
      const covered = await prepare('Push state', 'click');
      await fixture(`async anchor => {
        const p = anchor.context().pages().find(x => x.url().endsWith('/work/replaced'));
        await p.evaluate(() => {
          const overlay = document.createElement('div');
          overlay.id = 'overlay';
          overlay.style = 'position:fixed;inset:0;z-index:999';
          document.body.append(overlay);
        });
      }`);
      expect(await edit({ action: 'click', target: covered })).toEqual({ status: 'page_changed' });
      await fixture(`async anchor => {
        const p = anchor.context().pages().find(x => x.url().endsWith('/work/replaced'));
        await p.locator('#overlay').evaluate(el => el.remove());
      }`);
      const prevented = await prepare('Prevented submission', 'click');
      expect(await edit({ action: 'click', target: prevented })).toEqual({ status: 'effect_uncertain' });
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page' });
      const textarea = await prepare('Form textarea', 'insert_text');
      expect(await edit({ action: 'insert_text_and_enter', target: textarea, text: 'draft' }))
        .toEqual({ status: 'effect_uncertain', receipt: 'text_verified' });
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page' });
      const hash = await prepare('Hash state', 'click');
      expect(await edit({ action: 'click', target: hash })).toEqual({ status: 'acted' });
      expect(await edit({ action: 'inspect' })).toMatchObject({ status: 'page', page: { links: [{ label: 'Local redirect' }] } });
      expect(await edit({ action: 'follow_link', link: 1 })).toEqual({ status: 'navigated' });
      expect(await edit({ action: 'back' })).toEqual({ status: 'navigated' });
      const returned = await fixture(`async anchor => [...anchor.context().__rainver.pages.values()].find(s => s.task === '${editor.task}').page.url()`);
      expect(JSON.stringify(returned.content)).toContain(site.origin + '/#/x');
      await runProgram(client, connectionProgram('stop', editor.grant));
      // Use a fresh grant and page after abandoning the SPA route.
      const formRun = { ...editor, grant: randomUUID(), task: randomUUID() };
      const form = (command: typeof base.command) => executeBrowser(client, { ...formRun, command, expires: Date.now() + 30000 });
      expect(await form({ action: 'inspect' })).toMatchObject({ status: 'page' });
      const prepared = await form({ action: 'prepare', label: 'Entry', kind: 'insert_text' });
      if (prepared.status !== 'prepared') throw new Error('missing form target');
      const target = prepared.target;
      expect(await form({ action: 'insert_text_and_enter', target, text: 'sample' })).toEqual({
        status: 'acted', receipt: 'text_verified',
      });
      expect(await form({ action: 'inspect' })).toMatchObject({ status: 'page', page: { text: expect.stringContaining('Form receipt') } });
      await runProgram(client, connectionProgram('finish', formRun.grant));

      const framed = { ...editor, grant: randomUUID(), task: randomUUID(), settings: { ...editor.settings, start_path: '/frame' } };
      expect(await executeBrowser(client, framed)).toEqual({ status: 'page_changed', reason: 'embedded_page' });
      for (const action of ['capture', 'list_controls'] as const)
        expect(await executeBrowser(client, { ...framed, command: { action } })).toEqual({ status: 'page_changed', reason: 'embedded_page' });
      expect(await runProgram(client, connectionProgram('resume', framed.grant))).toEqual({ status: 'resume_refused' });
      expect(await runProgram(client, connectionProgram('stop', framed.grant))).toEqual({ status: 'released' });

      const neighbor = { ...editor, task: randomUUID(), grant: randomUUID(),
        expires: Date.now() + 30000 };
      expect(await executeBrowser(client, neighbor)).toMatchObject({ status: 'page' });
      const slow = { ...neighbor, task: randomUUID(), grant: randomUUID(),
        settings: { ...neighbor.settings, start_path: '/slow' } };
      const navigation = executeBrowser(client, slow);
      await site.slowRequest;
      expect(await runProgram(client, connectionProgram('pause', slow.grant, slow.task, slow.launch), 2500))
        .toEqual({ status: 'released' });
      site.finishSlow();
      expect(await navigation).toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await executeBrowser(client, neighbor)).toMatchObject({ status: 'page' });
      await runProgram(client, connectionProgram('finish', neighbor.grant, neighbor.task));
      const missing = { ...editor, grant: randomUUID(), task: randomUUID(), settings: { ...editor.settings, start_path: '/missing' } };
      const tabCount = () => fixture('async anchor => anchor.context().pages().length');
      const beforeFailure = (await tabCount()).content;
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(await executeBrowser(client, { ...missing, expires: Date.now() + 30000 })).toEqual({ status: 'page_changed', reason: 'load_failed' });
        expect(await runProgram(client, connectionProgram('monitor'))).toMatchObject({ active: 0, paused: 0 });
        expect((await tabCount()).content).toEqual(beforeFailure);
      }
      const worker = { ...neighbor, grant: randomUUID(), task: randomUUID(), expires: Date.now() + 30000 };
      expect(await executeBrowser(client, worker)).toMatchObject({ status: 'page' });
      const registration = await fixture(`async anchor => {
        const p = [...anchor.context().__rainver.pages.values()].find(x => x.task === '${worker.task}').page;
        return p.evaluate(async () => {
          await navigator.serviceWorker.register('/worker.js');
          await navigator.serviceWorker.ready;
          return (await navigator.serviceWorker.getRegistrations()).length;
        });
      }`);
      expect(registration.isError, JSON.stringify(registration.content)).toBeFalsy();
      expect(registration.content).toContainEqual({ type: 'text', text: expect.stringContaining('### Result\n1') });
      expect(await executeBrowser(client, worker)).toEqual({ status: 'page_changed', reason: 'background_worker' });
      expect(await runProgram(client, connectionProgram('resume', worker.grant))).toEqual({ status: 'resume_refused' });

    } finally {
      site.close();
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(!process.env.CHROMIUM_EXECUTABLE)(
  'recovers an unused or released grant through Host controls and keeps a live unsafe page paused',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rainver-mcp-control-'));
    const site = await browserFixture(dir);
    const config = join(dir, 'mcp.json');
    await writeFile(config, JSON.stringify({ browser: { launchOptions: { args: ['--ignore-certificate-errors'] } } }));
    const cli = join(createRequire(import.meta.url).resolve('@playwright/mcp/package.json'), '..', 'cli.js');
    const connect = Client.prototype.connect;
    let mcp: Client | undefined;
    const replaceTransport = vi.spyOn(Client.prototype, 'connect').mockImplementation(async function (this: Client) {
      mcp = this;
      await connect.call(this, new StdioClientTransport({
        command: process.execPath,
        args: [cli, '--config', config, '--isolated', '--ignore-https-errors', '--headless',
          '--executable-path', process.env.CHROMIUM_EXECUTABLE!, '--snapshot-mode', 'none'],
        cwd: dir, env: { NODE_EXTRA_CA_CERTS: site.cert },
      }));
      await this.callTool({ name: 'browser_run_code_unsafe', arguments: {
        code: `async page => { await page.goto(${JSON.stringify(site.origin + '/work/editor')}); }`,
      } });
    });
    const request = { ...base, grant: randomUUID(), task: randomUUID(),
      settings: { ...base.settings, origin: site.origin, existing_tab: true } };
    const control = (kind: 'pause' | 'resume' | 'stop' | 'finish', revision?: number) =>
      browserRequest({ kind, host: request.host, grant: request.grant, revision });
    const inspect = (revision?: number) => browserRequest({ ...request, revision, expires: Date.now() + 30_000 });
    try {
      expect(await control('pause', 1)).toEqual({ status: 'released' });
      expect(await control('resume', 2)).toEqual({ status: 'authorization_resumed' });
      expect(await inspect(2)).toEqual({ status: 'waiting_for_browser' });
      expect(await browserRequest({ kind: 'connect', host: request.host, browser: 'chrome' })).toMatchObject({ status: 'connected' });
      expect(await inspect(1)).toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await inspect(2)).toMatchObject({ status: 'page', page: { title: 'Selected non-root page' } });
      // The owner learns which rule held a selected tab back.
      const other = { ...request, task: randomUUID(), grant: randomUUID(), expires: Date.now() + 30_000 };
      expect(await browserRequest(other)).toEqual({ status: 'page_changed', reason: 'tab_in_other_use' });
      expect(await browserRequest({ ...other, settings: { ...other.settings, origin: 'https://other.test' } }))
        .toEqual({ status: 'page_changed', reason: 'other_site' });
      expect(await control('stop', 3)).toEqual({ status: 'released' });
      expect(await control('resume', 2)).toEqual({ status: 'resume_refused' });
      expect(await control('resume', 4)).toEqual({ status: 'authorization_resumed' });
      expect(await inspect(4)).toMatchObject({ status: 'page', page: { title: 'Selected non-root page' } });
      expect(await control('finish')).toEqual({ status: 'released' });
      expect(await control('pause', 5)).toEqual({ status: 'released' });
      expect(await control('resume', 6)).toEqual({ status: 'authorization_resumed' });
      expect(await inspect(6)).toMatchObject({ status: 'page' });
      // A Project grant keeps one task across turns: the next launch gets the same tab back.
      expect(await browserRequest({ kind: 'finish', host: request.host, grant: request.grant, task: request.task }))
        .toEqual({ status: 'released' });
      expect(await browserRequest({ ...request, launch: randomUUID(), revision: 6, expires: Date.now() + 30_000 }))
        .toMatchObject({ status: 'page', page: { title: 'Selected non-root page' } });
      expect(await inspect(6)).toMatchObject({ status: 'page' });
      const managed = { ...request, grant: randomUUID(), task: randomUUID(),
        settings: { ...request.settings, existing_tab: false } };
      const inspectManaged = (revision?: number) =>
        browserRequest({ ...managed, revision, expires: Date.now() + 30_000 });
      expect(await inspectManaged()).toMatchObject({ status: 'page' });
      expect(await browserRequest({ kind: 'stop', host: request.host, grant: managed.grant, revision: 1 }))
        .toEqual({ status: 'released' });
      expect(await browserRequest({ kind: 'resume', host: request.host, grant: managed.grant, revision: 2 }))
        .toEqual({ status: 'authorization_resumed' });
      expect(await inspectManaged(2)).toMatchObject({ status: 'page' });
      const callTool = mcp!.callTool.bind(mcp);
      let release!: () => void;
      const heldReply = new Promise<void>(resolve => { release = resolve; });
      let inspectionReady = false;
      let pauseDelivered = false;
      const holdReply = vi.spyOn(mcp!, 'callTool')
        .mockImplementationOnce(async (...args) => {
          const result = await callTool(...args);
          inspectionReady = true;
          await heldReply;
          return result;
        })
        .mockImplementationOnce(async (...args) => {
          try { return await callTool(...args); }
          finally { pauseDelivered = true; }
        });
      const interrupted = inspect(6);
      try {
        await vi.waitFor(() => expect(inspectionReady).toBe(true), { timeout: 5000 });
        interruptBrowserRequests();
        await vi.waitFor(() => expect(pauseDelivered).toBe(true), { timeout: 5000 });
      } finally {
        release();
        holdReply.mockRestore();
      }
      expect(await interrupted).toEqual({ status: 'page_changed' });
      const timedOut = { kind: 'pause' as const, host: request.host, grant: request.grant,
        task: request.task, launch: request.launch, revision: 6 };
      expect(await browserRequest(timedOut)).toEqual({ status: 'released' });
      expect(await inspect(6)).toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await control('resume', 7)).toEqual({ status: 'resumed' });
      expect(await inspect(7)).toMatchObject({ status: 'page' });
      expect(await inspect(6)).toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await executeBrowser(mcp!, { ...request, revision: 6, expires: Date.now() + 30_000 }))
        .toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await browserRequest(timedOut)).toEqual({ status: 'unavailable' });
      expect(await inspect(7)).toMatchObject({ status: 'page' });

      const cancelled = { ...managed, task: randomUUID(), launch: randomUUID(), revision: 2 };
      const inspectCancelled = (revision: number) =>
        browserRequest({ ...cancelled, revision, expires: Date.now() + 30_000 });
      expect(await inspectCancelled(2)).toMatchObject({ status: 'page' });
      const cancelledScope = { host: cancelled.host, grant: cancelled.grant, task: cancelled.task, launch: cancelled.launch };
      expect(await browserRequest({ kind: 'stop', ...cancelledScope })).toEqual({ status: 'released' });
      await browserRequest({ kind: 'pause', ...cancelledScope, revision: 2 });
      expect(await browserRequest({ kind: 'resume', host: cancelled.host, grant: cancelled.grant, revision: 3 }))
        .toEqual({ status: 'resumed' });
      expect(await inspectCancelled(3)).toEqual({ status: 'page_changed', reason: 'paused' });
      expect(await inspectManaged(3)).toMatchObject({ status: 'page' });

      // The tab the person selected may belong to a site with its own service worker.
      const registered = await mcp!.callTool({ name: 'browser_run_code_unsafe', arguments: {
        code: `async anchor => anchor.context().__rainver.anchor.evaluate(async () => {
          await navigator.serviceWorker.register('/fetching-worker.js');
          await navigator.serviceWorker.ready;
          while (!navigator.serviceWorker.controller) await new Promise(resolve => setTimeout(resolve, 20));
          return 'controlled';
        })`,
      } });
      expect(JSON.stringify(registered.content)).toContain('controlled');
      const act = (command: Extract<BrowserRequest, { kind: 'execute' }>['command']) => browserRequest({ ...request, revision: 7, command,
        settings: { ...request.settings, capture: true, navigate: true, unknown_effects: true }, expires: Date.now() + 30_000 });
      const seen = await act({ action: 'inspect' });
      expect(seen).toMatchObject({ status: 'page', page: { title: 'Selected non-root page' } });
      expect(await act({ action: 'capture' })).toMatchObject({ status: 'image' });
      const button = await act({ action: 'prepare', kind: 'click', label: 'Hash state' });
      if (button.status !== 'prepared') throw new Error(JSON.stringify(button));
      expect(await act({ action: 'click', target: button.target })).toEqual({ status: 'acted' });
      const after = await act({ action: 'inspect' });
      if (after.status !== 'page') throw new Error(JSON.stringify(after));
      const receipt = after.page.links.find(link => link.label === 'Local redirect')!.number;
      expect(await act({ action: 'follow_link', link: receipt })).toEqual({ status: 'navigated' });
      expect(await act({ action: 'inspect' })).toMatchObject({ status: 'page', page: { text: expect.stringContaining('Form receipt') } });
      await mcp!.callTool({ name: 'browser_run_code_unsafe', arguments: {
        code: `async anchor => { await anchor.context().__rainver.anchor.goto(${JSON.stringify(site.origin + '/')}); }`,
      } });
      const root = await act({ action: 'inspect' });
      if (root.status !== 'page') throw new Error(JSON.stringify(root));
      const away = root.page.links.find(link => link.label === 'Redirect')!.number;
      expect(await act({ action: 'follow_link', link: away })).toEqual({ status: 'page_changed', reason: 'other_site' });
      // A tab the Agent opens on the same site is still refused.
      expect(await browserRequest({ ...managed, task: randomUUID(), revision: 3, expires: Date.now() + 30_000 }))
        .toMatchObject({ status: 'page_changed', reason: 'background_worker' });

      expect(await control('pause', 8)).toEqual({ status: 'released' });
      expect(await control('resume', 7)).toEqual({ status: 'resume_refused' });
      await mcp!.callTool({ name: 'browser_run_code_unsafe', arguments: {
        code: `async anchor => { await anchor.context().__rainver.anchor.goto(${JSON.stringify(site.origin + '/frame')}); }`,
      } });
      expect(await control('resume', 9)).toEqual({ status: 'resume_refused' });
      expect(await inspect(9)).toEqual({ status: 'page_changed', reason: 'paused' });
      await browserRequest({ kind: 'disconnect', host: request.host, browser: 'chrome' });
      expect(await control('resume', 10)).toEqual({ status: 'authorization_resumed' });
      expect(await inspect(10)).toEqual({ status: 'waiting_for_browser' });
    } finally {
      stopBrowsers();
      replaceTransport.mockRestore();
      await mcp?.close();
      site.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('stages a self-contained MCP CLI for Windows Node without Linux package symlinks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rainver-wsl-'));
  try {
    const cli = join(createRequire(import.meta.url).resolve('@playwright/mcp/package.json'), '..', 'cli.js');
    const child = join(dir, 'child.mjs');
    await writeFile(
      child,
      stripTypeScriptTypes(await readFile(join(import.meta.dirname, '../src/browserMcp.ts'), 'utf8')),
    );
    const { entry, output } = stageWindowsCli(dir, cli, child, (path) => path);
    expect(output).toBe(dir);
    const version = execFileSync(process.execPath, [entry, '--version'], {
      cwd: dir,
      env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'synthetic' },
      encoding: 'utf8',
    });
    expect(version.trim()).toBe('Version 0.0.87');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
