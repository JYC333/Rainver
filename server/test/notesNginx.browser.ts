import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { mkdtempSync, openAsBlob, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { frontendHeaders } from "./support/frontendHeaders.js";
import { createPrivateNote, findPort, offlineEditor as editor, openOfflineSettings as openSettings, startNotesApp, trustedDevices as devices } from "./support/notesBrowser.js";
import { buildId, startNotesNginx } from "./support/notesNginx.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Offline Notes behind the real production nginx: its configuration, retained
// assets and immutable caching decide whether the SQLite worker may start.
const db = useTestDatabase(import.meta.filename);
const dist = resolve("../apps/web/dist");
const previous = process.env.PWA_PREVIOUS_BUILD_DIR ? resolve(process.env.PWA_PREVIOUS_BUILD_DIR) : undefined;
const workerIn = (build: string) => "/assets/" + readdirSync(join(build, "assets")).find((name) => name.startsWith("sqlite.worker-"))!;
const { chromium }: typeof import("../../apps/web/node_modules/playwright-core/index.js") =
  createRequire(resolve("../apps/web/package.json"))("playwright-core");
type Page = Awaited<ReturnType<typeof fixture.signIn>>;

let ports: { port: number; apiPort: number };
let nginx: Awaited<ReturnType<typeof startNotesNginx>>;
let fixture: Awaited<ReturnType<typeof startNotesApp>>;
let home: string | undefined;
async function release(options: { dist: string; previous?: string; policy?: "before" }) {
  await nginx?.close();
  nginx = await startNotesNginx({ ...ports, ...options });
}
beforeAll(async () => {
  if (!db.available) return;
  ports = { port: await findPort(), apiPort: await findPort() };
  await release({ dist, previous });
  home = mkdtempSync(join(tmpdir(), "rainver-notes-nginx-"));
  fixture = await startNotesApp(db, ports.apiPort, { origin: nginx.origin, close: () => nginx.close() }, { home });
});
afterAll(async () => {
  await fixture?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

const privateNote = (title: string, text: string) => createPrivateNote(fixture, title, text);

// The network is cut at the server: production's COOP moves a page to another
// process on navigation, and Playwright's offline state does not follow it.
const reachable = (page: Page) => page.evaluate("fetch('/version.json', { cache: 'no-store' }).then(response => response.ok, () => false)");
async function disconnect(page: Page) {
  expect(await reachable(page)).toBe(true);
  await nginx.close();
  await announceOffline(page);
}
/** On a page that is already open the offline state holds, and the app hears about it. */
async function announceOffline(page: Page) {
  expect(await reachable(page)).toBe(false);
  await page.context().setOffline(true);
  expect(await page.evaluate("navigator.onLine")).toBe(false);
}
async function reconnect(page: Page) {
  await release({ dist, previous });
  await page.context().setOffline(false);
  expect(await reachable(page)).toBe(true);
}
async function editWhileDisconnected(page: Page, note: Awaited<ReturnType<typeof privateNote>>, text: string) {
  await disconnect(page);
  await page.locator(editor).fill(text);
  await page.getByText("Saved on this device · waiting to sync").waitFor();
  expect(await note.saved()).not.toBe(text);
  await reconnect(page);
  await expect.poll(note.saved, { timeout: 45_000 }).toBe(text);
}

/** The policy on each SQLite worker script the service worker's caches hold. */
const cachedPolicies = (page: Page) => page.evaluate(`(async () => {
  const found = {};
  for (const key of await caches.keys()) for (const request of await (await caches.open(key)).keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/sqlite.worker-')) found[path] = (await caches.match(request)).headers.get('content-security-policy');
  }
  return found;
})()`) as Promise<Record<string, string>>;

it("sends the static security headers on every response and WebAssembly only to the SQLite worker", async () => {
  const worker = workerIn(dist);
  const paths = ["/", "/index.html", "/sw.js", "/theme.js", "/version.json", "/manifest.webmanifest", "/spaces/a/knowledge/notes/b",
    "/assets/missing-00000000.js", ...readdirSync(join(dist, "assets")).map((name) => "/assets/" + name),
    ...(previous ? [workerIn(previous)] : [])];
  const permitted: string[] = [];
  for (const path of paths) {
    const response = await fetch(nginx.origin + path);
    await response.arrayBuffer();
    expect(response.status, path).toBe(path.includes("missing") ? 404 : 200);
    for (const [name, value] of Object.entries(frontendHeaders(path))) expect(response.headers.get(name), `${path} ${name}`).toBe(value);
    if (path.startsWith("/assets/") && response.ok) expect(response.headers.get("cache-control"), path).toBe("public, max-age=31536000, immutable");
    if (response.headers.get("content-security-policy")!.includes("wasm-unsafe-eval")) permitted.push(path);
  }
  // The retained previous build's worker is the same kind of script.
  expect(permitted).toEqual([worker, ...(previous ? [workerIn(previous)] : [])]);
  const api = await fetch(nginx.origin + "/api/v1/me");
  expect(api.status).toBe(401);
  expect(api.headers.get("content-security-policy") ?? "").not.toContain("unsafe-eval");
});

it("compresses static files for a proxy that adds Via, and never an API answer", async () => {
  const headers = { "accept-encoding": "gzip", via: "1.1 front-proxy" };
  const script = "/assets/" + readdirSync(join(dist, "assets")).find((name) => name.startsWith("app-") && name.endsWith(".js"))!;
  for (const path of [script, "/index.html"]) expect((await fetch(nginx.origin + path, { headers })).headers.get("content-encoding"), path).toBe("gzip");
  const release = await fetch(nginx.origin + "/version.json", { headers });
  expect(release.headers.get("cache-control")).toBe("no-store");
  const api = await fetch(nginx.origin + "/api/v1/me", { headers });
  expect([api.status, api.headers.get("content-encoding")]).toEqual([401, null]);
});

it("streams a large Markdown migration through production nginx", async () => {
  const mebibyte = 1024 * 1024;
  const path = join(home!, "large-import.zip");
  const file = await open(path, "wx", 0o600);
  const pending: Uint8Array[] = [];
  const zip = new Zip((error, bytes) => {
    if (error) throw error;
    pending.push(bytes);
  });
  async function flush() {
    for (const chunk of pending) await file.writeFile(chunk);
    pending.length = 0;
  }
  try {
    const stored = Buffer.alloc(5 * mebibyte);
    const sample = randomBytes(2048);
    const compressed = Buffer.alloc(106_000, sample);
    for (let index = 0; index < 5000; index++) {
      const member = index < 2000 ? new ZipPassThrough(`Migration/${index}.md`) :
        index < 2040 ? new ZipPassThrough(`files/${index}.bin`) : new ZipDeflate(`files/${index}.txt`);
      zip.add(member);
      member.push(index < 2000 ? Buffer.from(`# Migration note ${index}`) : index < 2040 ? stored : compressed, true);
      await flush();
    }
    zip.end();
    await flush();
  } finally {
    zip.terminate();
    await file.close();
  }
  const archive = await openAsBlob(path, { type: "application/zip" });
  expect(archive.size).toBeGreaterThan(200 * mebibyte);
  expect(archive.size).toBeLessThan(224 * mebibyte);
  const page = await fixture.signIn(fixture.ownerEmail, fixture.globalNotes, 390);
  try {
    const headers = { Cookie: (await page.context().cookies(nginx.origin)).map(({ name, value }) => name + "=" + value).join("; "),
      Origin: nginx.origin, "X-Rainver-Space-Id": fixture.otherSpace };
    const form = new FormData();
    form.append("file", archive, "migration.zip");
    const started = performance.now();
    const response = await fetch(nginx.origin + "/api/v1/knowledge/notes/markdown/preview", { method: "POST", headers, body: form });
    const result = await response.text();
    expect(response.ok, result.slice(0, 500)).toBe(true);
    expect(JSON.parse(result).preview).toMatchObject({ new_notes: 2000, attachments: 0 });
    expect(JSON.parse(result).preview.skipped).toHaveLength(3000);
    console.log(`Markdown migration preview via nginx: ${(archive.size / mebibyte).toFixed(1)} MiB uploaded, 499.3 MiB declared, 5000 entries in ${(performance.now() - started).toFixed(0)} ms`);
  } finally {
    await page.close();
    rmSync(path, { force: true });
  }
}, 120_000);

it("turns on offline Notes, stores an edit in SQLite and reads it after a browser restart without a network", async () => {
  const note = await privateNote("Production policy note", "Before offline");
  // A real browser exit needs a profile on disk.
  const profile = mkdtempSync(join(tmpdir(), "rainver-notes-profile-"));
  const launch = async () => {
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_EXECUTABLE, viewport: { width: 1280, height: 900 },
    });
    await context.addInitScript(() => { localStorage.setItem("rainver:locale", "en"); });
    return context;
  };
  let context = await launch();
  try {
    let page = await context.newPage();
    await page.goto(fixture.origin + note.path);
    await fixture.submitSignIn(page, fixture.ownerEmail);
    await page.waitForURL(fixture.origin + note.path);
    await page.evaluate("navigator.serviceWorker.ready");
    // The page itself still refuses both kinds of compilation.
    const pagePolicy = await page.evaluate(`(async () => {
      const element = document.createElement('script');
      element.textContent = 'window.inlineRan = true';
      document.head.append(element);
      const wasm = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(() => true, () => false);
      return { inline: Boolean(window.inlineRan), wasm };
    })()`);
    expect(pagePolicy).toEqual({ inline: false, wasm: false });
    const settings = await openSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    expect(await settings.getByRole("alert").count()).toBe(0);
    await settings.press("Escape");
    await disconnect(page);
    await page.locator(editor).fill("Kept by SQLite across a restart");
    await page.getByText("Saved on this device · waiting to sync").waitFor();
    await context.close();

    context = await launch();
    page = await context.newPage();
    await page.goto(fixture.origin + note.path);
    await page.locator(editor).filter({ hasText: "Kept by SQLite across a restart" }).waitFor();
    await announceOffline(page);
    expect(await note.saved()).toBe("Before offline");
    await reconnect(page);
    await expect.poll(note.saved, { timeout: 45_000 }).toBe("Kept by SQLite across a restart");
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    await release({ dist, previous });
  }
}, 120_000);

it.skipIf(!previous)("recovers a device that failed under the old policy by updating, without clearing its data", async () => {
  const note = await privateNote("Failed before the update", "Written before the update");
  await release({ dist: previous!, policy: "before" });
  const page = await fixture.signIn(fixture.ownerEmail, note.path, 1280, "old-policy", "allow");
  const context = page.context();
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    // The first visit is not under the service worker, so an update would take over at once instead of waiting.
    await page.reload();
    expect(await page.evaluate("Boolean(navigator.serviceWorker.controller)")).toBe(true);
    let settings = await openSettings(page);
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByRole("alert").waitFor();
    // The static check finishes separately; afterwards the refused script is
    // pinned in the service worker's cache with the old policy.
    await expect.poll(async () => Object.keys(await cachedPolicies(page))).toEqual([workerIn(previous!)]);
    const [failed] = await devices(page);
    expect(failed!.ready).toBe(false);

    await release({ dist, previous });
    await page.evaluate("navigator.serviceWorker.ready.then(registration => registration.update())");
    await expect.poll(() => page.evaluate("navigator.serviceWorker.ready.then(registration => registration.waiting?.state)"), { timeout: 25_000 })
      .toBe("installed");
    await page.close();
    const updated = await context.newPage();
    await updated.goto(fixture.origin + note.path);
    expect(await updated.locator('meta[name="rainver-build-id"]').getAttribute("content")).toBe(buildId(dist));
    settings = await openSettings(updated);
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    expect(await settings.getByRole("alert").count()).toBe(0);
    expect(await devices(updated)).toEqual([expect.objectContaining({ instance: failed!.instance, ready: true })]);
    const policies = await cachedPolicies(updated);
    expect(policies[workerIn(previous!)]).not.toContain("wasm-unsafe-eval");
    expect(policies[workerIn(dist)]).toContain("wasm-unsafe-eval");
    await settings.press("Escape");
    await editWhileDisconnected(updated, note, "Saved after the update");
  } finally {
    await context.close();
    await release({ dist, previous });
  }
}, 150_000);

// A rollback serves this build's worker from the retained assets with the older
// policy. Deploying the same image again leaves its address unchanged, so
// every cache that took the older answer has to let go of it.
it.skipIf(!previous).each([
  // No service worker controls the first visit: the HTTP cache keeps the answer.
  "on a first visit",
  "behind the service worker",
  // What the service worker of a build without this check leaves behind.
  "with the refused script in every cache",
])("recovers after a rollback answered for the new worker first and the same image returned (%s)", async (state) => {
  const note = await privateNote("Rolled back " + state, "Written before the rollback");
  const worker = workerIn(dist);
  await release({ dist, previous });
  const page = await fixture.signIn(fixture.ownerEmail, note.path, 1280, state, "allow");
  const context = page.context();
  const httpCached = (tab: Page) => tab.evaluate(`fetch(${JSON.stringify(worker)}, { cache: 'only-if-cached', mode: 'same-origin' })
    .then(response => response.headers.get('content-security-policy'), () => null)`);
  try {
    await page.evaluate("navigator.serviceWorker.ready");
    if (state !== "on a first visit") await page.reload();
    expect(await page.evaluate("Boolean(navigator.serviceWorker.controller)")).toBe(state !== "on a first visit");
    const manifest = await page.evaluate("fetch('/notes-offline-assets.json').then(response => response.text())");
    expect(await cachedPolicies(page)).toEqual({});
    // The new build's page is open before the rollback and stays open.
    let settings = await openSettings(page);
    await settings.getByRole("button", { name: "Trust this device", disabled: false }).waitFor();

    await release({ dist: previous!, previous: dist, policy: "before" });
    expect(await (await fetch(nginx.origin + "/version.json")).json()).toMatchObject({ id: buildId(previous!) });
    const retained = await fetch(nginx.origin + worker);
    expect(retained.status).toBe(200);
    expect(retained.headers.get("content-security-policy")).not.toContain("wasm-unsafe-eval");
    expect(retained.headers.get("cache-control")).toContain("immutable");
    await settings.getByRole("button", { name: "Trust this device" }).click();
    await settings.getByRole("alert").getByText(/could not start in this browser/).waitFor();
    await settings.getByRole("button", { name: "Retry", exact: true }).click();
    await settings.getByRole("alert").getByText(/could not start in this browser/).waitFor();
    expect(await cachedPolicies(page)).toEqual({});
    const [failed] = await devices(page);
    expect(failed!.ready).toBe(false);
    if (state === "on a first visit") expect(await httpCached(page)).not.toContain("wasm-unsafe-eval");
    if (state === "with the refused script in every cache") {
      await page.evaluate(`(async () => {
        const manifest = ${JSON.stringify(manifest)};
        const notes = await caches.open('rainver-notes-static-v1');
        for (const { path } of JSON.parse(manifest).assets) await notes.put(path, await fetch(path, { cache: 'reload' }));
        await notes.put('/notes-offline-assets.json?build=' + JSON.parse(manifest).build, new Response(manifest));
        await (await caches.open('hashed-static-v1')).put(${JSON.stringify(worker)}, await notes.match(${JSON.stringify(worker)}));
      })()`);
      expect((await cachedPolicies(page))[worker]).not.toContain("wasm-unsafe-eval");
    }

    await release({ dist, previous });
    let recovered = page;
    if (state === "with the refused script in every cache") {
      // Opening the app is enough; nothing has to be retried or cleared.
      await page.close();
      recovered = await context.newPage();
      await recovered.goto(fixture.origin + note.path);
      settings = await openSettings(recovered);
    } else await settings.getByRole("button", { name: "Retry", exact: true }).click();
    await settings.getByText("Ready for offline use").waitFor({ timeout: 25_000 });
    expect(await settings.getByRole("alert").count()).toBe(0);
    expect(await devices(recovered)).toEqual([expect.objectContaining({ instance: failed!.instance, ready: true })]);
    expect((await cachedPolicies(recovered))[worker]).toContain("'wasm-unsafe-eval'");
    await settings.press("Escape");
    await editWhileDisconnected(recovered, note, "Saved after the release returned");
  } finally {
    await context.close();
    await release({ dist, previous });
  }
}, 150_000);
