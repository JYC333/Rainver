import { browserInteraction } from './browserInteraction.js';
import { browserInspection } from './browserInspection.js';
import { randomUUID } from 'node:crypto';
import type { BrowserRequest } from '@rainver/protocol';

type Execute = Extract<BrowserRequest, { kind: 'execute' }>;

// These programs share state on the approved Playwright BrowserContext. Page
// ownership is based on object identity, including for the locally chosen tab.
function script(data: object, body: string) {
  return 'async anchor => { const input = JSON.parse(' + JSON.stringify(JSON.stringify(data)) + ');' + body + '}';
}

export function connectionProgram(action: string, grant?: string, task?: string, launch?: string, revision?: number) {
  return script({ action, grant, task, launch, revision, nonce: randomUUID() }, String.raw`
const context = anchor.context();
if (input.action === 'connect' && !context.__rainver) {
  const selected = context.pages();
  const probe = await context.newPage();
  const blank = probe.url() === 'about:blank';
  await probe.close();
  if (!blank) return { status: 'unavailable' };
  context.__rainver = { anchor: selected.length === 1 ? selected[0] : null, pages: new Map(), blocked: new Map(), controls: new Map() };
}
const session = context.__rainver;
if (!session) return { status: 'disconnected' };
const { pages, blocked, controls } = session;
const matches = (s) =>
  (!input.grant || s.grants.has(input.grant)) &&
  (!input.task || input.task === s.task) && (!input.launch || input.launch === s.launch);
const states = [...pages.values()].filter(matches);
const tracking = input.grant && ['pause', 'stop', 'resume', 'finish'].includes(input.action);
const last = controls.get(input.grant);
const interruption = input.action === 'pause' && input.task && input.launch
  ? { grant: input.grant, task: input.task, launch: input.launch, revision: input.revision ?? 0 }
  : undefined;
if (interruption ? interruption.revision < (last?.revision ?? 0) :
    tracking && input.revision !== undefined && input.revision <= (last?.revision ?? 0))
  return { status: input.action === 'resume' ? 'resume_refused' : 'unavailable' };
const control = { revision: interruption ? last?.revision : input.revision ?? last?.revision };
if (tracking) controls.set(input.grant, control);
const blockKey = JSON.stringify([input.grant, input.task, input.launch]);
if (input.action === 'pause' || input.action === 'stop') {
  // A control can arrive while the execution is being admitted or creating a page.
  const now = Date.now();
  for (const [key, block] of blocked) if (block.expires <= now) blocked.delete(key);
  const previous = blocked.get(blockKey);
  blocked.set(blockKey, { expires: now + 35000,
    interruption: previous && !previous.interruption ? undefined : interruption });
  for (const s of states) s.pause('paused');
  if (input.action === 'pause') return { status: 'released' };
}
if (input.action === 'resume') {
  // A released existing tab is still the exact page picked locally. Verify
  // it without reinstating a page binding or substituting a different tab.
  const detachedAnchor = !states.length && session.anchorBinding && matches(session.anchorBinding)
    ? [session.anchorBinding] : [];
  const checks = [...states, ...detachedAnchor];
  const observed = checks.map(s => ({ s, url: s.page?.url(), revision: s.revision }));
  const idle = s => !s.active && !s.stopping && !s.detached;
  for (const s of checks) if (!idle(s) || !await s.safeDocument?.()) return { status: 'resume_refused' };
  if (controls.get(input.grant) !== control ||
      observed.some(({ s, url, revision }) => !idle(s) || !s.validDocument?.() ||
        url !== s.page?.url() || revision !== s.revision)) return { status: 'resume_refused' };
  for (const s of states) {
    if (s.url !== s.page.url()) s.history = [];
    s.url = s.page.url();
    s.paused = false;
    s.reason = undefined;
    s.launch = null;
    s.inspected = false;
    s.requiresInspection = true;
  }
  if (!input.task && !input.launch) blocked.delete(blockKey);
  for (const [key, { interruption }] of blocked) {
    if (interruption && interruption.grant === input.grant &&
        (!input.task || input.task === interruption.task) &&
        (!input.launch || input.launch === interruption.launch) &&
        interruption.revision < (input.revision ?? 0)) blocked.delete(key);
  }
  return { status: states.length ? 'resumed' : 'authorization_resumed' };
}
if (input.action === 'stop' || input.action === 'finish') {
  for (const s of states) {
    s.stopping = true;
    if (s.active) await s.active;
    await s.release?.(input.action === 'finish');
  }
  return { status: 'released' };
}
const paused = [...pages.values()].filter((s) => s.paused).length;
return { status: 'connected', active: pages.size - paused, paused };
`);
}

export function browserProgram(request: Execute) {
  const { command, settings, task, grant, parent_grant, revision, parent_revision, agent, launch, summary, expires } = request;
  return script({
    command, settings, summary, details: settings.summary, labels: settings.shared_controls,
    task, grant, parent_grant, revision, parent_revision, agent, launch, expires, nonce: randomUUID(),
  }, program);
}

const program = String.raw`
const { command: c, settings, nonce, summary, expires, task, grant, parent_grant, revision, parent_revision, agent, launch } = input;
const { origin } = settings;
const changed = { status: 'page_changed' }, denied = { status: 'unavailable' };
const session = anchor.context().__rainver;
if (!session) return { status: 'disconnected' };
const context = anchor.context();
const { pages, blocked, controls } = session;
const grants = [grant, ...(parent_grant ? [parent_grant] : [])];
const rootGrant = parent_grant ?? grant;
const stale = (id, rev) => (rev ?? 0) < (controls.get(id)?.revision ?? 0);
const isBlocked = () => grants.some((id) =>
  stale(id, id === grant ? revision : parent_revision) ||
  [[id], [id, task], [id, task, launch]].some(([g, t, l]) =>
    blocked.get(JSON.stringify([g, t, l]))?.expires > Date.now()));
if (isBlocked() || Date.now() >= expires) return { ...changed, reason: 'paused' };
const key = JSON.stringify([task, origin, summary]);
const fresh = c.action === 'inspect' && !c.cursor;
let s = pages.get(key);
if (s && s.rootGrant !== rootGrant) {
  if (!fresh || s.active || s.stopping || s.existing) return changed;
  s.stopping = true;
  await s.release?.(false);
  if (pages.get(key) === s) pages.delete(key);
  if (isBlocked() || Date.now() >= expires) return changed;
  s = pages.get(key);
}
if (!s) {
  if (!fresh) return changed;
  if (pages.size >= 16) return { status: 'busy' };
  if (settings.existing_tab) {
    const reason = summary || !session.anchor || session.anchor.isClosed() ? 'tab_not_selected' :
      new URL(session.anchor.url()).origin !== origin ? 'other_site' :
      session.anchorOwner && session.anchorOwner !== JSON.stringify([grant, task]) ? 'tab_in_other_use' : undefined;
    if (reason) return { ...changed, reason };
  }
  const invalidate = () => {
    s.revision++;
    s.target = s.controls = s.snapshot = s.links = null;
    s.inspected = false;
  };
  s = {
    task, origin, launch, agent, grant, rootGrant, grants: new Set(grants), existing: !!settings.existing_tab,
    handles: new Set(), history: [], revision: 0, retain: settings.retain, paused: false, invalidate,
    // The first reason is the one to act on. Later stops only follow from it.
    pause(reason) { this.paused = true; this.reason ??= reason; this.invalidate(); },
  };
  pages.set(key, s);
} else if (s.active || s.stopping) return { status: 'busy' };
if (s.existing !== !!settings.existing_tab || s.paused) return { ...changed, reason: s.reason };
if (s.launch !== launch || s.agent !== agent || s.grant !== grant) {
  if (!fresh || (s.existing && s.grant !== grant)) return changed;
  s.launch = launch;
  s.agent = agent;
  s.grant = grant;
  s.invalidate();
}
s.grants = new Set(grants);
s.retain ||= settings.retain;
let end;
s.active = new Promise(resolve => { end = resolve; });
const cleanup = [];
let page, effectStarted = false, verified = false;
const uncertain = () => {
  s.invalidate();
  s.requiresInspection = true;
  return { status: 'effect_uncertain', ...(verified ? { receipt: 'text_verified' } : {}) };
};
const authorized = () => !s.stopping && !s.paused && !isBlocked() && Date.now() < expires;
const onOrigin = (url) => {
  const dest = new URL(url);
  return dest.origin === origin && !dest.username && !dest.password;
};
try {
  if (!s.page) {
    if (s.existing) session.anchorOwner = JSON.stringify([grant, task]);
    page = s.page = s.existing ? session.anchor : await context.newPage();
    s.initialBlank = !s.existing && page.url() === 'about:blank';
    s.validDocument = () => !page.isClosed() && onOrigin(page.url()) && page.frames().length === 1;
    s.unsafeReason = async () => {
      if (!s.validDocument()) return page.isClosed() ? 'tab_not_selected' : !onOrigin(page.url()) ? 'other_site' : 'embedded_page';
      return page.evaluate(async (allowWorker) => {
        if (document.contentType !== 'text/html') return 'not_a_web_page';
        // The person chose this tab and its site themselves, installed worker included.
        if (allowWorker) return null;
        const worker = navigator.serviceWorker;
        // Registered workers may claim a navigation even before controlling this document.
        return worker && (worker.controller || (await worker.getRegistrations()).length) ? 'background_worker' : null;
      }, s.existing).catch(() => 'load_failed');
    };
    s.safeDocument = async () => !await s.unsafeReason();
    if (s.existing) session.anchorBinding = {
      task, launch, page, grants: new Set(grants), validDocument: s.validDocument, safeDocument: s.safeDocument,
    };
    s.release = async (finish) => {
      if (pages.get(key) !== s) return;
      const blank = s.initialBlank && !s.url && ['about:blank', 'chrome-error://chromewebdata/'].includes(page.url());
      const clean = finish && !s.retain && !s.paused && !s.dirty && s.url === page.url() &&
        await page.evaluate(() => !document.querySelector('[data-unsaved],[aria-busy=true]') &&
          [...document.querySelectorAll('input,textarea')].every(
            (e) => e.defaultValue === e.value && e.checked === e.defaultChecked,
          )).catch(() => false);
      try {
        if (!s.existing && !s.touched && !s.dirty && (blank || clean && !s.paused && s.url === page.url()))
          await page.close();
        else {
          s.detached = true;
          await page.evaluate(() => window.__rainverDetach?.()).catch(() => {});
          await Promise.allSettled(cleanup.map(remove => remove()));
        }
      } finally {
        pages.delete(key);
        await Promise.allSettled([...s.handles].map(h => h.dispose()));
        s.handles.clear();
      }
    };
    const listen = (event, handler) => {
      page.on(event, handler);
      cleanup.push(() => page.off(event, handler));
    };
    listen('close', () => { s.pause(); if (pages.get(key) === s) pages.delete(key); });
    listen('popup', () => s.pause('popup'));
    listen('download', () => s.pause('download'));
    listen('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return s.pause('embedded_page');
      if (!onOrigin(frame.url()))
        return s.pause(frame.url().startsWith('chrome-error:') ? 'load_failed' : 'other_site');
      s.invalidate();
      s.url = frame.url();
      if (s.navigation?.fulfilled) s.navigation.commit?.();
    });
    listen('frameattached', () => s.pause('embedded_page'));
    const intercept = async (route) => {
      const r = route.request();
      if (!r.isNavigationRequest()) return route.fallback();
      const nav = s.navigation;
      // While paused, allow the person to navigate their own tab normally.
      // An already dispatched Agent navigation still has to finish under its old guard.
      if ((!s.active || !s.navigation && !s.events) && s.paused) return route.fallback();
      let matched = false;
      let reason = r.frame() !== page.mainFrame() ? 'embedded_page' : onOrigin(r.url()) ? 'load_failed' : 'other_site';
      try {
        try {
          if (nav?.allowed() && onOrigin(r.url()) && r.frame() === page.mainFrame() && nav.matches(r)) {
            matched = true;
            nav.matches = () => false;
            nav.started = true;
            nav.accept?.();
            const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
            try {
              if (nav.allowed()) {
                const headers = response.headers();
                const status = response.status();
                if ([301, 302, 303, 307, 308].includes(status) && headers.location &&
                    (r.method() === 'GET' || [301, 302, 303].includes(status))) {
                  const dest = new URL(headers.location, r.url());
                  if (!onOrigin(dest.href)) reason = 'other_site';
                  if (onOrigin(dest.href) && !dest.href.includes('#')) {
                    nav.redirect = dest.href;
                    // End this navigation without committing an error page or
                    // letting Chromium follow a redirect outside the route.
                    return await route.fulfill({ status: 204 });
                  }
                } else if (status >= 200 && status < 300 && onOrigin(response.url()) &&
                           !headers['content-disposition'] && /^text\/html\b/i.test(headers['content-type'] || '')) {
                  nav.fulfilled = true;
                  return await route.fulfill({ response });
                }
              }
            } finally {
              await response.dispose();
            }
          }
        } catch {} // Network and page errors withhold the result.
        if (!matched || !nav.redirect) s.pause(reason);
        return await route.abort().catch(() => {});
      } finally {
        if (matched) nav.settle?.();
      }
    };
    await page.route('**/*', intercept);
    cleanup.push(() => page.unroute('**/*', intercept));
    const binding = await page.exposeFunction('__rainverPause', (type, value) => {
      if (s.detached || type === 'worker' && s.existing) return;
      if (s.events?.has(type) && s.events.get(type) === value && s.events.delete(type)) return;
      s.touched = true;
      s.pause(type === 'worker' ? 'background_worker' : 'person_used_tab');
    });
    cleanup.push(() => binding.dispose());
    const observe = () => {
      if (window.__rainverDetach) window.__rainverDetach();
      const controller = new AbortController();
      window.__rainverDetach = () => controller.abort();
      const options = { capture: true, signal: controller.signal };
      navigator.serviceWorker?.addEventListener('controllerchange', () => {
        void window.__rainverPause?.('worker', null);
      }, options);
      for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'beforeinput', 'paste']) {
        addEventListener(event, (e) => {
          if (!e.isTrusted) return;
          const signal = event === 'beforeinput' ? e.inputType :
            event === 'keydown' ? (e.key === 'Enter' ? 'Enter' : 'other') : e.button;
          void window.__rainverPause?.(event, signal);
        }, options);
      }
    };
    const init = await page.addInitScript(observe);
    cleanup.push(() => init.dispose());
    await page.evaluate(observe);
    if (s.existing) s.url = page.url();
    if (!s.initialBlank && !s.existing) s.pause();
    s.guarded = true;
  }
  page = s.page;
  async function navigate(url, fromHistory = false) {
    const deadline = Math.min(expires, Date.now() + 12000);
    for (let redirects = 0; redirects <= 4; redirects++) {
      const [networkUrl] = url.split('#', 1);
      if (!authorized() || !onOrigin(url) || (!fromHistory && url !== networkUrl) || deadline <= Date.now()) break;
      const sameDocument = fromHistory && url !== networkUrl && page.url().split('#', 1)[0] === networkUrl;
      const nav = s.navigation = {
        allowed: () => authorized() && Date.now() < deadline,
        matches: (r) => !sameDocument && r.url() === networkUrl && r.method() === 'GET',
      };
      let response;
      try {
        response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) });
      } catch {} // An intercepted redirect aborts this hop before the next controlled GET.
      s.navigation = null;
      if (nav.redirect) {
        if (url !== networkUrl) break; // Never substitute a different SPA route.
        url = nav.redirect;
        continue;
      }
      // The selected tab's own worker answered, so the route never saw this load. A
      // redirect to another site leaves the worker and still stops at the route.
      if (s.existing && !nav.started && response?.fromServiceWorker() && onOrigin(page.url()) &&
          authorized() && await s.safeDocument()) return true;
      if ((nav.fulfilled || sameDocument) && page.url() === url && authorized() && await s.safeDocument()) return true;
      break;
    }
    s.pause(await s.unsafeReason() ?? 'load_failed');
    return false;
  }
  if (!s.url && !(await navigate(origin + (settings.start_path ?? '/')))) {
    if (s.initialBlank && !s.url && ['about:blank', 'chrome-error://chromewebdata/'].includes(page.url()))
      await s.release(false);
    return changed;
  }
  const current = () => authorized() && s.validDocument() && page.url() === s.url;
  const safeCurrent = async () => current() && await s.safeDocument() && current();
  if (!await safeCurrent()) {
    s.pause(await s.unsafeReason() ?? undefined);
    return changed;
  }
  if (!fresh && (s.requiresInspection || !s.inspected && c.action !== 'back')) return changed;
  const revision = s.revision;
  const sameObservation = () => current() && s.revision === revision;
  const safeObservation = async () => sameObservation() && await safeCurrent() && sameObservation();
  const target = s.target;
  s.target = null;
  const previous = s.snapshot;
  s.snapshot = null;
${browserInspection}
${browserInteraction}
} catch {
  // A failed read, screenshot or aim did nothing to the page, so it can be tried again.
  if (!s.guarded || effectStarted || !s.url || ['follow_link', 'back'].includes(c.action)) s.pause();
  if (s.initialBlank && !s.url && ['about:blank', 'chrome-error://chromewebdata/'].includes(s.page?.url()))
    await s.release?.(false);
  if (effectStarted) return uncertain();
  if (c.action !== 'capture') return s.paused || c.action === 'inspect' ? changed : { status: 'target_expired' };
  // Chrome stops drawing a tab nobody can see, and the screenshot then times out.
  const hidden = !s.paused && await s.page.evaluate(() => document.visibilityState === 'hidden').catch(() => false);
  return { status: 'capture_refused', reason: hidden ? 'tab_not_visible' : 'capture_failed' };
} finally {
  if (s.paused && s.reason) changed.reason = s.reason;
  const keep = new Set([s.target?.el, ...(s.controls || []).map((r) => r.el)]);
  const discarded = [...s.handles].filter((h) => !keep.has(h));
  await Promise.allSettled(discarded.map((h) => h.dispose()));
  for (const h of discarded) s.handles.delete(h);
  s.active = null;
  end();
}
`;
