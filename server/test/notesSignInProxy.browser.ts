import { cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPrivateNote, findPort, offlineEditor, openOfflineSettings, startNotesApp, trustedDevices } from "./support/notesBrowser.js";
import { buildId, startNotesNginx } from "./support/notesNginx.js";
import { signInPage, startSignInProxy } from "./support/signInProxy.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { requireCurrentWebDist } from "./support/webDist.js";

// Offline Notes where a sign-in proxy stands before the production nginx and
// asks for its cookie on every path, /assets/ included.
const db = useTestDatabase(import.meta.filename);
const dist = resolve("../apps/web/dist");
const work = mkdtempSync(join(tmpdir(), "rainver-notes-sign-in-"));
const { chromium }: typeof import("../../apps/web/node_modules/playwright-core/index.js") =
  createRequire(resolve("../apps/web/package.json"))("playwright-core");
type Context = Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
type Page = Awaited<ReturnType<Context["newPage"]>>;

let ports: { port: number; apiPort: number };
let nginx: Awaited<ReturnType<typeof startNotesNginx>>;
let proxy: Awaited<ReturnType<typeof startSignInProxy>>;
let fixture: Awaited<ReturnType<typeof startNotesApp>>;
let withoutCookies: string;
async function release(build: string) {
  await nginx?.close();
  nginx = await startNotesNginx({ ...ports, dist: build });
}
beforeAll(async () => {
  if (!db.available) return;
  await requireCurrentWebDist();
  withoutCookies = buildWithoutCookies();
  ports = { port: await findPort(), apiPort: await findPort() };
  await release(dist);
  proxy = await startSignInProxy(ports.port, await findPort());
  fixture = await startNotesApp(db, ports.apiPort, {
    origin: proxy.origin, close: async () => { await proxy.close(); await nginx.close(); },
  });
});
afterAll(async () => {
  await fixture?.close();
  rmSync(work, { recursive: true, force: true });
});

/**
 * This build as it was when the service worker fetched its files without
 * cookies. It differs only in that option and in the build's name.
 */
function buildWithoutCookies() {
  const id = buildId(dist);
  const before = join(work, "before");
  const worker = `notes-static-${id}.js`;
  cpSync(dist, before, { recursive: true });
  const rewrite = (file: string, from: string | RegExp, to: string) => {
    const text = readFileSync(join(before, file), "utf8");
    expect(text.split(from), `${file} ${from}`).toHaveLength(2);
    writeFileSync(join(before, file), text.replace(from, to));
  };
  rewrite(worker, "credentials: 'same-origin'", "credentials: 'omit'");
  // The precache tells one index.html from another by its revision.
  rewrite("sw.js", /(?<=url:"index\.html",revision:")\w+/, "before");
  for (const file of ["index.html", "version.json", "notes-offline-assets.json", "sw.js", worker]) rewrite(file, id, id + "-before");
  renameSync(join(before, worker), join(before, `notes-static-${id}-before.js`));
  return before;
}

/** A phone-sized browser with its own profile, signed in to the proxy. A restart keeps the profile. */
async function launch(profile: string) {
  const context = await chromium.launchPersistentContext(join(work, profile), {
    executablePath: process.env.CHROMIUM_EXECUTABLE, viewport: { width: 390, height: 844 },
  });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(() => { localStorage.setItem("rainver:locale", "en"); });
  return context;
}
const signInToProxy = (context: Context) => context.addCookies([proxy.cookie()]);
async function openNote(context: Context, path: string) {
  await signInToProxy(context);
  const page = await context.newPage();
  await page.goto(proxy.origin + path);
  await fixture.submitSignIn(page, fixture.ownerEmail);
  await page.waitForURL(proxy.origin + path);
  await page.evaluate("navigator.serviceWorker.ready");
  return page;
}

/** A script the page loads on first use and the Notes inventory leaves out. */
function lazyFile() {
  const { assets } = JSON.parse(readFileSync(join(dist, "notes-offline-assets.json"), "utf8")) as { assets: { path: string }[] };
  const known = new Set(assets.map(({ path }) => path));
  const precached = readFileSync(join(dist, "sw.js"), "utf8");
  return readdirSync(join(dist, "assets")).map((name) => "/assets/" + name)
    .find((path) => /-[\w-]{8}\.js$/.test(path) && !known.has(path) && !precached.includes(path.slice(1)))!;
}

/** What the service worker's caches hold that only a live, signed-in server may answer. */
const wronglyCached = (page: Page) => page.evaluate(`(async () => {
  const found = [];
  for (const key of await caches.keys()) for (const request of await (await caches.open(key)).keys()) {
    const path = new URL(request.url).pathname;
    const response = await (await caches.open(key)).match(request);
    if (path.startsWith('/api/') || response.redirected || (await response.text()).includes(${JSON.stringify(signInPage)})) found.push(key + ' ' + path);
  }
  return found;
})()`) as Promise<string[]>;
const verifiedBuilds = (page: Page) => page.evaluate(`caches.open('rainver-notes-static-v1').then(cache => cache.keys())
  .then(keys => keys.map(request => new URL(request.url).searchParams.get('build')).filter(Boolean))`) as Promise<string[]>;

async function expectRefusedDownload(page: Page) {
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  await settings.getByRole("alert").getByText("Offline notes could not finish this step. Retry.").waitFor();
  expect(await settings.getByText("Ready for offline use").count()).toBe(0);
  expect(await trustedDevices(page)).toEqual([expect.objectContaining({ ready: false, assetsPending: true })]);
  expect(await verifiedBuilds(page)).toEqual([]);
  expect(await wronglyCached(page)).toEqual([]);
}
async function expectReady(page: Page, instance?: string) {
  const settings = page.getByRole("dialog", { name: "Offline notes" });
  await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
  expect(await settings.getByRole("alert").count()).toBe(0);
  const devices = await trustedDevices(page);
  expect(devices).toEqual([expect.objectContaining({ ready: true, ...(instance && { instance }) })]);
  expect(devices[0]).not.toHaveProperty("assetsPending");
  expect(await verifiedBuilds(page)).toContain(buildId(dist));
  expect(await wronglyCached(page)).toEqual([]);
  await settings.press("Escape");
}

/** Edits without a network, restarts the browser still without one, and syncs after reconnecting. */
async function editRestartAndSync(context: Context, page: Page, profile: string, note: Awaited<ReturnType<typeof createPrivateNote>>, text: string) {
  const before = await note.saved();
  await proxy.close();
  expect(await page.evaluate("fetch('/version.json', { cache: 'no-store' }).then(() => true, () => false)")).toBe(false);
  await page.locator(offlineEditor).fill(text);
  await page.getByText("Saved on this device · waiting to sync").waitFor();
  await context.close();

  const restarted = await launch(profile);
  try {
    const reopened = await restarted.newPage();
    await reopened.goto(proxy.origin + note.path);
    await reopened.locator(offlineEditor).filter({ hasText: text }).waitFor();
    expect(await note.saved()).toBe(before);
    await restarted.setOffline(true);
    await proxy.open();
    await restarted.setOffline(false);
    await expect.poll(note.saved, { timeout: 45_000 }).toBe(text);
    expect(await wronglyCached(reopened)).toEqual([]);
  } finally {
    await restarted.close();
  }
}

it("turns on offline Notes at phone width, edits, restarts and syncs", async () => {
  const note = await createPrivateNote(fixture, "Behind a sign-in proxy", "Before offline");
  proxy.refuseWith(302);
  const context = await launch("first-use");
  try {
    const page = await openNote(context, note.path);
    const settings = await openOfflineSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await expectReady(page);
    expect(proxy.refused.filter((path) => path.startsWith("/assets/"))).toEqual([]);
    await editRestartAndSync(context, page, "first-use", note, "Edited behind the proxy without a network");
  } finally {
    await context.close();
    await proxy.close();
    await proxy.open();
  }
}, 120_000);

it.each([302, 403] as const)("recovers a device the build without cookies left failed on %i, by updating", async (status) => {
  const note = await createPrivateNote(fixture, `Failed before the update on ${status}`, "Written before the update");
  const profile = `update-${status}`;
  await release(withoutCookies);
  proxy.refuseWith(status);
  const context = await launch(profile);
  try {
    const page = await openNote(context, note.path);
    const settings = await openOfflineSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await expectRefusedDownload(page);
    // The person is signed in all along: Notes arrive, and only these files are refused.
    await expect.poll(() => settings.getByRole("progressbar").evaluate((bar) => {
      const { value, max } = bar as unknown as { value: number; max: number };
      return value === max;
    })).toBe(true);
    expect(proxy.refused.some((path) => path.startsWith("/assets/"))).toBe(true);
    const failures = proxy.refused.length;
    await settings.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => proxy.refused.length).toBeGreaterThan(failures);
    await expectRefusedDownload(page);
    const [failed] = await trustedDevices(page);

    await release(dist);
    await page.evaluate("navigator.serviceWorker.ready.then(registration => registration.update())");
    await expect.poll(() => page.evaluate("navigator.serviceWorker.ready.then(registration => registration.waiting?.state)"), { timeout: 25_000 })
      .toBe("installed");
    await page.close();
    const updated = await context.newPage();
    await updated.goto(proxy.origin + note.path);
    expect(await updated.locator('meta[name="rainver-build-id"]').getAttribute("content")).toBe(buildId(dist));
    await openOfflineSettings(updated);
    await expectReady(updated, failed!.instance);
    await editRestartAndSync(context, updated, profile, note, `Saved after the update on ${status}`);
  } finally {
    await context.close();
    await proxy.close();
    await proxy.open();
    await release(dist);
  }
}, 180_000);

it.each([302, 403] as const)("does not take %i from an expired proxy session for a file, and finishes after signing in again", async (status) => {
  const note = await createPrivateNote(fixture, `Expired on ${status}`, "Written before the session ended");
  const profile = `expired-${status}`;
  const context = await launch(profile);
  try {
    const page = await openNote(context, note.path);
    // Only a page opened again gets its files through the service worker.
    await page.reload();
    expect(await page.evaluate("Boolean(navigator.serviceWorker.controller)")).toBe(true);
    const settings = await openOfflineSettings(page);
    await settings.getByRole("button", { name: "Trust this device", disabled: false }).waitFor();
    proxy.expire(status);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await expectRefusedDownload(page);
    const failures = proxy.refused.length;
    expect(failures).toBeGreaterThan(0);
    await settings.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => proxy.refused.length).toBeGreaterThan(failures);
    await expectRefusedDownload(page);
    const [failed] = await trustedDevices(page);
    // A file outside the Notes inventory, with the copy an earlier service
    // worker kept after it followed the redirect.
    const other = lazyFile();
    if (status === 302) {
      await page.evaluate(`(async () => {
        const answer = await fetch(${JSON.stringify(other)});
        await (await caches.open('hashed-static-v1')).put(${JSON.stringify(other)}, answer);
      })()`);
      expect(await wronglyCached(page)).toEqual(["hashed-static-v1 " + other]);
    }

    await signInToProxy(context);
    expect(await page.evaluate(`fetch(${JSON.stringify(other)}).then(response => response.text())`)).toBe(readFileSync(join(dist, other), "utf8"));
    await settings.getByRole("button", { name: "Retry", exact: true }).click();
    await expectReady(page, failed!.instance);
    await editRestartAndSync(context, page, profile, note, `Saved after signing in again on ${status}`);
  } finally {
    await context.close();
    await proxy.close();
    await proxy.open();
  }
}, 150_000);
