import { stageWindowsCli } from './browserWindows.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  browserAllows,
  BrowserReplySchema,
  type BrowserRequest,
  type BrowserReply,
  type BrowserSettings,
} from '@rainver/protocol';
import { browserProgram, connectionProgram } from './browserTask.js';

type Channel = BrowserSettings['browser'];
const cli = join(dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')), 'cli.js');
const windowsNode = '/mnt/c/Program Files/nodejs/node.exe';
function detected() {
  const channels: Channel[] = [];
  for (const browser of ['chrome', 'msedge'] as const) {
    const chrome = browser === 'chrome';
    const win = chrome ? 'Google/Chrome/Application/chrome.exe' : 'Microsoft/Edge/Application/msedge.exe';
    const app = chrome ? 'Google Chrome' : 'Microsoft Edge';
    const installed = (root: string) =>
      ['Program Files', 'Program Files (x86)'].some((dir) => existsSync(join(root, dir, win)));
    if (
      existsSync(chrome ? '/opt/google/chrome/chrome' : '/opt/microsoft/msedge/msedge') ||
      existsSync('/Applications/' + app + '.app') ||
      (process.platform === 'win32' && installed('C:/'))
    )
      channels.push(browser);
    if (existsSync(windowsNode) && installed('/mnt/c')) channels.push(`wsl-${browser}`);
  }
  return channels;
}

type Execute = Extract<BrowserRequest, { kind: 'execute' }>;
type Control = Extract<BrowserRequest, { kind: 'pause' | 'resume' | 'stop' | 'finish' }>;

class Session {
  active?: Execute;
  interrupted = false;
  busy = false;

  begin(active?: Execute) {
    this.busy = true;
    this.interrupted = false;
    this.active = active;
  }

  end() {
    this.active = undefined;
    this.busy = false;
  }

  client = new Client({ name: 'Rainver', version: '1.0.0' });
  dir = mkdtempSync(join(tmpdir(), 'rainver-playwright-'));
  grants = new Map<string, Set<string>>();
  existingGrants = new Set<string>();
  // A stopped page is no longer a binding, but the MCP context can still
  // hold its short-lived grant block.
  grantBlocks = new Map<string, number>();
  track(grant: string, task: string) {
    const tasks = this.grants.get(grant) ?? new Set<string>();
    tasks.add(task);
    this.grants.set(grant, tasks);
  }
  forget(grant: string, task?: string) {
    if (!task) this.grants.delete(grant);
    else
      for (const [key, tasks] of this.grants) {
        tasks.delete(task);
        if (!tasks.size) this.grants.delete(key);
      }
  }
  connected = false;
  closed = false;

  async connect(browser: Channel) {
    const wsl = browser.startsWith('wsl-');
    const child = join(import.meta.dirname, 'browserMcp.js');
    const entry = wsl ? stageWindowsCli(this.dir, cli, child).entry : child;
    const args = [
      entry,
      'extension://' + browser.replace('wsl-', '') + '/Default',
      'Rainver-' + randomUUID(),
    ];
    const env: Record<string, string> = {};
    for (const key of [
      'DISPLAY',
      'XAUTHORITY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
    ]) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    await this.client.connect(
      new StdioClientTransport({
        command: wsl ? windowsNode : process.execPath,
        args,
        env,
        stderr: 'ignore',
        cwd: this.dir,
        maxBufferSize: 6 * 1024 * 1024,
      }),
    );
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.client.close().catch(() => {});
    await rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
}

const sessions = new Map<Channel, Session>();
const disconnected = new Set<Channel>();
const blockedExecutions = new Map<string, {
  expires: number;
  interruption?: { grant: string; task: string; launch: string; revision: number };
}>();
// Grant IDs are immutable. Remember the latest management revision so a
// delayed control cannot reverse a newer decision on this Host.
const controlRevisions = new Map<string, number>();
const pendingResumptions = new Map<string, Control>();
const controlKey = (grant: string, task?: string, launch?: string) => JSON.stringify([grant, task, launch]);

function executionBlocked(request: Execute) {
  const now = Date.now();
  for (const [key, block] of blockedExecutions) if (block.expires <= now) blockedExecutions.delete(key);
  const stale = (grant: string | undefined, revision: number | undefined) =>
    grant && (revision ?? 0) < (controlRevisions.get(grant) ?? 0);
  if (stale(request.grant, request.revision) || stale(request.parent_grant, request.parent_revision)) return true;
  return [request.grant, request.parent_grant].some(grant => grant && [
    controlKey(grant), controlKey(grant, request.task), controlKey(grant, request.task, request.launch),
  ].some(key => blockedExecutions.has(key)));
}

/** Content-free ownership lets a restarted control plane reconcile terminal work. */
export function browserBindings(): { grant: string; task: string }[] {
  const bindings = new Map<string, { grant: string; task: string }>();
  for (const session of sessions.values())
    for (const [grant, tasks] of session.grants)
      for (const task of tasks) bindings.set(controlKey(grant, task), { grant, task });
  return [...bindings.values()].slice(-128);
}

function stop(channel: Channel) {
  const session = sessions.get(channel);
  sessions.delete(channel);
  disconnected.add(channel);
  if (session) void session.close();
}

export function stopBrowsers() {
  for (const channel of sessions.keys()) stop(channel);
}

export async function runProgram(client: Client, code: string, timeout = 30_000) {
  const result = await client.callTool({ name: 'browser_run_code_unsafe', arguments: { code } }, undefined, {
    timeout,
  });
  const block = Array.isArray(result.content) ? result.content[0] : null;
  if (result.isError || block?.type !== 'text' || !block.text.startsWith('### Result\n'))
    throw new Error('Browser unavailable');
  return BrowserReplySchema.parse(JSON.parse(block.text.split('\n')[1]));
}

export async function executeBrowser(client: Client, request: Extract<BrowserRequest, { kind: 'execute' }>) {
  if (
    !browserAllows(request.settings, request.command.action, request.summary) ||
    request.expires <= Date.now()
  )
    return { status: 'unavailable' } as const;
  return runProgram(client, browserProgram(request), Math.min(30_000, request.expires - Date.now()));
}

function controlSession(session: Session, request: Control) {
  const active = session.active;
  const matches = active &&
    (active.grant === request.grant || active.parent_grant === request.grant) &&
    (!request.task || active.task === request.task) &&
    (!request.launch || active.launch === request.launch);
  const now = Date.now();
  for (const [grant, expiry] of session.grantBlocks) if (expiry <= now) session.grantBlocks.delete(grant);
  const recovery = request.kind === 'resume' &&
    (session.existingGrants.has(request.grant) || session.grantBlocks.has(request.grant));
  if (!matches && !session.grants.has(request.grant) && !recovery) return;
  if (matches && request.kind === 'resume') return Promise.resolve({ status: 'resume_refused' } as const);
  if (matches && (request.kind === 'pause' || request.kind === 'stop')) session.interrupted = true;
  if (!session.connected) return Promise.resolve({ status: 'unavailable' } as const);
  if (request.kind === 'pause' || request.kind === 'stop')
    session.grantBlocks.set(request.grant, now + 35_000);
  // Controls reach the live context while the action is awaiting Playwright.
  // In-page guards check the resulting pause before dispatching another event.
  return runProgram(session.client, connectionProgram(request.kind, request.grant, request.task, request.launch, request.revision), 4000)
    .then(result => {
      if (result.status === 'released' && (request.kind === 'stop' || request.kind === 'finish'))
        session.forget(request.grant, request.task);
      return result;
    }, () => ({ status: 'unavailable' } as const));
}

async function control(request: Control): Promise<BrowserReply> {
  const currentRevision = controlRevisions.get(request.grant) ?? 0;
  const interruption = request.kind === 'pause' && request.task && request.launch
    ? { grant: request.grant, task: request.task, launch: request.launch, revision: request.revision ?? 0 }
    : undefined;
  if (interruption) {
    // A refused resume can have raised the revision while the old command
    // still runs. A timeout for that command must still interrupt it.
    if (interruption.revision < currentRevision && ![...sessions.values()].some(({ active }) =>
      active?.grant === interruption.grant && active.task === interruption.task &&
      active.launch === interruption.launch && (active.revision ?? 0) === interruption.revision))
      return { status: 'unavailable' };
  } else if (request.revision !== undefined) {
    if (request.revision <= currentRevision)
      return { status: request.kind === 'resume' ? 'resume_refused' : 'unavailable' };
    controlRevisions.set(request.grant, request.revision);
  }
  if (request.kind === 'resume') pendingResumptions.set(request.grant, request);
  else pendingResumptions.delete(request.grant);
  const key = controlKey(request.grant, request.task, request.launch);
  if (request.kind === 'pause' || request.kind === 'stop') {
    const previous = blockedExecutions.get(key);
    const expires = Date.now() + 35_000;
    // A late timeout must never downgrade a cancellation to a recoverable block.
    blockedExecutions.set(key, {
      expires,
      interruption: previous && previous.expires > Date.now() && !previous.interruption ? undefined : interruption,
    });
  }
  const calls = [...sessions.values()].flatMap(session => controlSession(session, request) ?? []);
  const results = await Promise.all(calls);
  if (request.kind === 'resume') {
    if (pendingResumptions.get(request.grant) !== request) return { status: 'resume_refused' };
    pendingResumptions.delete(request.grant);
    if (results.some(r => r.status !== 'resumed' && r.status !== 'authorization_resumed'))
      return { status: 'resume_refused' };
    if (!request.task && !request.launch) blockedExecutions.delete(key);
    for (const [blockedKey, { interruption }] of blockedExecutions) {
      if (interruption && interruption.grant === request.grant &&
          (!request.task || request.task === interruption.task) &&
          (!request.launch || request.launch === interruption.launch) &&
          interruption.revision < (request.revision ?? 0)) blockedExecutions.delete(blockedKey);
    }
    // No binding survives a Host restart. The next inspect still has to
    // establish the page, and an existing tab still requires local approval.
    return { status: results.some(r => r.status === 'resumed') ? 'resumed' : 'authorization_resumed' };
  }
  return { status: results.every(r => r.status === 'released') ? 'released' : 'unavailable' };
}

// The authenticated socket and the local extension have separate lifetimes.
// Interrupt current effects on socket loss, preserving the approved session.
export function interruptBrowserRequests() {
  for (const [channel, session] of sessions) {
    if (!session.connected) {
      stop(channel);
    } else if (session.active) {
      const { host, grant, task, launch, revision } = session.active;
      void control({ kind: 'pause', host, grant, task, launch, revision });
    }
  }
}

function interruptedResult(request: Execute) {
  return {
    status: ['click', 'click_point', 'insert_text', 'insert_text_and_enter'].includes(request.command.action)
      ? 'effect_uncertain' : 'page_changed',
  } as const;
}

export async function browserRequest(request: BrowserRequest): Promise<BrowserReply> {
  if (request.kind === 'detect') return { status: 'detected', browsers: detected() };
  if (!('browser' in request) && request.kind !== 'execute') return control(request);
  const channel = request.kind === 'execute' ? request.settings.browser : request.browser;
  if (request.kind === 'disconnect') {
    stop(channel);
    return { status: 'disconnected' };
  }
  const previous = sessions.get(channel);
  if (previous?.busy)
    return previous.connected || request.kind === 'execute'
      ? { status: 'busy' }
      : { status: 'connecting', active: 0, paused: 0 };
  if (request.kind === 'execute') {
    if (executionBlocked(request)) return { status: 'page_changed', reason: 'paused' };
    const { settings, command, summary, expires } = request;
    if (
      !browserAllows(settings, command.action, summary) ||
      expires <= Date.now() ||
      expires > Date.now() + 35_000
    )
      return { status: 'unavailable' };
    if (!previous && (!settings.launch_browser || disconnected.has(channel) || command.action !== 'inspect'))
      return { status: 'waiting_for_browser' };
  }
  if (!previous && request.kind === 'monitor')
    return { status: disconnected.has(channel) ? 'waiting_for_browser' : 'disconnected' };
  if (!previous && !detected().includes(channel)) return { status: 'unavailable' };
  const session = previous ?? new Session();
  sessions.set(channel, session);
  session.begin(request.kind === 'execute' ? request : undefined);
  try {
    if (!previous) {
      session.client.onclose = () => {
        if (sessions.get(channel) === session) stop(channel);
      };
      await session.connect(channel);
      if (sessions.get(channel) !== session) return { status: 'disconnected' };
      if (session.interrupted) {
        stop(channel);
        return { status: 'page_changed' };
      }
      const result = await runProgram(session.client, connectionProgram('connect'));
      if (result.status !== 'connected') throw Error();
      session.connected = true;
      if (request.kind !== 'execute') return result;
    }
    if (sessions.get(channel) !== session) return { status: 'disconnected' };
    if (request.kind !== 'execute') {
      const result = await runProgram(session.client, connectionProgram('monitor'), 3000);
      if (result.status === 'disconnected') stop(channel);
      return result;
    }
    if (session.interrupted) return { status: 'page_changed' };
    // Record ownership before execution, including paused or failed first reads.
    session.track(request.grant, request.task);
    if (request.parent_grant) session.track(request.parent_grant, request.task);
    if (request.settings.existing_tab) session.existingGrants.add(request.grant);
    const result = await executeBrowser(session.client, request);
    if (result.status === 'disconnected') stop(channel);
    if (sessions.get(channel) !== session || session.interrupted || request.expires <= Date.now())
      return interruptedResult(request);
    return result;
  } catch {
    if (!session.connected && sessions.get(channel) === session) stop(channel);
    if (request.kind === 'execute' && session.connected) {
      void control({ kind: 'pause', host: request.host, grant: request.grant,
        task: request.task, launch: request.launch, revision: request.revision });
      return interruptedResult(request);
    }
    return { status: session.connected ? 'unavailable' : 'waiting_for_browser' };
  } finally {
    session.end();
  }
}
