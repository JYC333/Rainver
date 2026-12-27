import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { loadConfig } from "../../src/config.js";
import { authModule } from "../../src/modules/auth/index.js";
import { createBetterAuth } from "../../src/modules/auth/betterAuth.js";
import { knowledgeModule } from "../../src/modules/knowledge/index.js";
import { PgKnowledgeRepository } from "../../src/modules/knowledge/repository.js";
import { projectsModule } from "../../src/modules/projects/index.js";
import { roomsModule } from "../../src/modules/rooms/routeModule.js";
import { spacesModule } from "../../src/modules/spaces/index.js";
import { systemActionsModule } from "../../src/modules/systemActions/index.js";
import { captureModule } from "../../src/modules/capture/index.js";
import { activityModule } from "../../src/modules/activity/index.js";
import { captureFilingModule } from "../../src/modules/captureFiling/index.js";
import { projectWorkModule } from "../../src/modules/projectWork/index.js";
import { frontendSupportModule } from "../../src/modules/frontendSupport/index.js";
import { readerModule } from "../../src/modules/reader/routeModule.js";
import { seedProjectMainlineRoom } from "./domainSeeds.js";
import { frontendHeaders } from "./frontendHeaders.js";
import { buildModuleServer } from "./moduleServer.js";
import type { ServerModule } from "../../src/gateway/routeRegistry.js";
import type { TestDatabase } from "./testDatabase.js";

const webRequire = createRequire(resolve("../apps/web/package.json"));
const host = "127.0.0.1";

export async function findPort() {
  const socket = createServer();
  await new Promise<void>((done, fail) => socket.once("error", fail).listen(0, host, done));
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP port");
  await new Promise<void>((done, fail) => socket.close(error => error ? fail(error) : done()));
  return address.port;
}

export interface NotesFrontend {
  origin: string;
  close(): Promise<void>;
}

/** `vite preview` of the built web app, sending what production nginx sends. */
async function startPreview(apiPort: number) {
  const { preview } = await import(pathToFileURL(webRequire.resolve("vite")).href);
  let previous: string | undefined;
  let blockedAsset: string | undefined;
  const contentTypes: Record<string, string> = {
    ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
    ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2",
    ".svg": "image/svg+xml", ".png": "image/png",
  };
  const frontend = await preview({
    configFile: false,
    root: resolve("../apps/web"),
    plugins: [{
      name: "notes-previous-build-fixture",
      configurePreviewServer(server: import("../../../apps/web/node_modules/vite/dist/node/index.js").PreviewServer) {
        server.middlewares.use(async (request: IncomingMessage, response: ServerResponse, next: () => void) => {
          const path = new URL(request.url ?? "/", "http://localhost").pathname;
          if (path.startsWith("/api/")) return next();
          for (const [name, value] of Object.entries(frontendHeaders(path))) {
            // Chromium moves a COOP page to a new process, which loses Playwright's
            // offline state: it reports online and gets no `online` event later.
            // notesNginx.browser.ts runs with the header.
            if (name !== "cross-origin-opener-policy") response.setHeader(name, value);
          }
          if (path === blockedAsset) { response.writeHead(503).end(); return; }
          if (!previous) return next();
          const filename = resolve(previous, "." + (extname(path) ? path : "/index.html"));
          if (!filename.startsWith(previous + sep)) { response.writeHead(404).end(); return; }
          try {
            const bytes = await readFile(filename);
            response.writeHead(200, {
              "content-type": contentTypes[extname(filename)] ?? "application/octet-stream",
              "cache-control": "no-store",
            }).end(bytes);
          } catch {
            if (path.startsWith("/assets/")) return next();
            response.writeHead(404).end();
          }
        });
      },
    }],
    preview: { host, port: 0, proxy: { "/api/v1": `http://${host}:${apiPort}` } },
  });
  const address = frontend.httpServer.address();
  if (!address || typeof address === "string") throw new Error("Expected a Notes fixture TCP port");
  return {
    origin: `http://${host}:${address.port}`,
    close: () => new Promise<void>(done => frontend.httpServer.close(() => done())),
    servePrevious(path?: string) { previous = path ? resolve(path) : undefined; },
    blockAsset(path?: string) { blockedAsset = path; },
  };
}

/** `modules`: further server modules a Notes page entry needs (for example the Project work documents). `home`: a folder of its own for a test that stores files. */
export async function startNotesBrowser(db: TestDatabase, options: { modules?: readonly ServerModule[]; home?: string } = {}) {
  const apiPort = await findPort();
  const { servePrevious, blockAsset, ...frontend } = await startPreview(apiPort);
  return { ...await startNotesApp(db, apiPort, frontend, options), servePrevious, blockAsset };
}

/** The seeded API and a signed-in browser behind any frontend that proxies to `apiPort`. */
export async function startNotesApp(db: TestDatabase, apiPort: number, frontend: NotesFrontend, options: { modules?: readonly ServerModule[]; home?: string } = {}) {
  const { origin } = frontend;
  const config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    BETTER_AUTH_SECRET: "notes-acceptance-test-secret-at-least-thirty-two",
    PUBLIC_BASE_URL: origin,
    ...(options.home ? { RAINVER_HOME: options.home } : {}),
  });
  const app = buildModuleServer(config, [authModule, spacesModule, knowledgeModule, projectsModule, roomsModule, systemActionsModule,
    captureModule, activityModule, captureFilingModule, projectWorkModule, readerModule, frontendSupportModule, ...(options.modules ?? [])]);
  let apiAvailable = true;
  app.addHook("onRequest", async (_request, reply) => {
    if (!apiAvailable) return reply.code(503).send({ detail: "Disconnected test fixture" });
  });
  const { chromium }: typeof import("../../../apps/web/node_modules/playwright-core/index.js") = webRequire("playwright-core");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  async function close() {
    await browser?.close();
    await app.close();
    await frontend.close();
  }
  try {
    await app.listen({ host, port: apiPort });
    const auth = createBetterAuth(config, db.pool);
    const password = "notes acceptance fixture password";
    async function account(email: string) {
      const response = await auth.handler(new Request(`${origin}/api/v1/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ email, password, name: email.split("@")[0] }),
      }));
      expect(response.status).toBe(200);
      const { rows: [user] } = await db.pool.query<{ id: string }>(
        "UPDATE users SET status='active' WHERE email=$1 RETURNING id", [email],
      );
      return user!.id;
    }
    const ownerEmail = "notes-owner@example.test";
    const viewerEmail = "notes-viewer@example.test";
    const owner = await account(ownerEmail);
    const viewer = await account(viewerEmail);
    const space = randomUUID();
    const project = randomUUID();
    const otherSpace = randomUUID();
    await db.pool.query(
      "INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Notes acceptance','team',now(),now()),($2,'Personal space','personal',now(),now())",
      [space, otherSpace],
    );
    await db.pool.query(
      `INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
       VALUES($1,$2,$3,'owner','active',now(),now()),($4,$2,$5,'member','active',now(),now()),($6,$7,$3,'owner','active',now(),now())`,
      [randomUUID(), space, owner, randomUUID(), viewer, randomUUID(), otherSpace],
    );
    await db.pool.query(
      "INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Notes acceptance project','active',now(),now())",
      [project, space, owner],
    );
    await seedProjectMainlineRoom(db.pool, { project, space, owner });
    await db.pool.query(
      "INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'viewer','active',now(),now())",
      [randomUUID(), space, project, viewer],
    );
    const repo = new PgKnowledgeRepository(db.pool);
    const identity = { spaceId: space, userId: owner };
    const folder = await repo.ensureProjectNotesCollection(identity, project);
    const projectNotes = `/spaces/${space}/projects/${project}/notes`;
    const globalNotes = `/spaces/${space}/knowledge/notes`;
    const createNote = (title: string, block: object, collectionId?: unknown) => repo.createNote(identity, {
      title, collection_id: collectionId, content_format: "prosemirror_json",
      content_json: { type: "doc", content: [block] },
    });
    const target = await createNote("Reference target", {
      type: "paragraph", content: [{ type: "text", text: "Referenced content" }],
    }, folder.id);
    const cite = (text: string, blockId: string) => ({
      type: "paragraph", attrs: { blockId }, content: [{
        type: "text", text, marks: [{ type: "link", attrs: { href: `${globalNotes}/${target.id}` } }],
      }],
    });
    const inside = await createNote("Project citing note", cite("Project citing paragraph", "project-cite"), folder.id);
    const outside = await createNote("Global citing note", cite("Global citing paragraph", "global-cite"));

    const activeBrowser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    browser = activeBrowser;
    const sessions = new Map<string, Awaited<ReturnType<typeof activeBrowser.newContext>>>();
    async function submitSignIn(page: import("../../../apps/web/node_modules/playwright-core/index.js").Page, email: string) {
      await page.locator('input[type="email"]').fill(email);
      await page.locator('input[type="password"]').fill(password);
      // All fixture accounts share the real loopback login limit. Retry only
      // throttling and assert every other result directly.
      let status = 0;
      await expect.poll(async () => {
        const signedIn = page.waitForResponse(response => response.url().endsWith("/api/v1/auth/sign-in/email"));
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        status = (await signedIn).status();
        return status;
      }, { interval: 60_000, timeout: 75_000 }).not.toBe(429);
      expect(status).toBe(200);
    }
    async function signIn(email: string, path: string, width: number, session = email, serviceWorkers: "allow" | "block" = "block") {
      const existing = sessions.get(session);
      const context = existing ?? await activeBrowser.newContext({ serviceWorkers, timezoneId: "Europe/London" });
      if (!existing) await context.addInitScript(() => {
        if (!localStorage.getItem("rainver:locale")) localStorage.setItem("rainver:locale", "en");
      });
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      page.setDefaultTimeout(15_000);
      await page.goto(origin + path);
      if (!existing) {
        await submitSignIn(page, email);
        sessions.set(session, context);
      }
      await page.waitForURL(origin + path);
      return page;
    }

    return { origin, config, space, project, owner, repo, identity, folder, projectNotes, globalNotes, createNote, cite,
      ownerEmail, viewerEmail, viewer, signIn, submitSignIn, target, inside, outside, otherSpace, password,
      setApiAvailable(value: boolean) { apiAvailable = value; },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Page = import("../../../apps/web/node_modules/playwright-core/index.js").Page;
export const offlineEditor = "[data-offline-note-editor] .rich-text-editor-surface[contenteditable=true]";

/** A Note the owner can take offline, with a reader for what the server has saved. */
export function createPrivateNote(fixture: Awaited<ReturnType<typeof startNotesApp>>, title: string, text: string) {
  const person = { userId: fixture.owner, spaceId: fixture.otherSpace };
  const content = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "offline-paragraph" }, content: [{ type: "text", text }] }] };
  return fixture.repo.createNote(person, { title, content_json: content }).then((note) => ({
    path: `/spaces/${fixture.otherSpace}/knowledge/notes/${note.id}`,
    saved: async () => (await fixture.repo.getNote(person, String(note.id)))?.plain_text,
  }));
}

/** The settings are in the menu of the notes list; notes that are locked show no list and have a button for them. */
export async function openOfflineSettings(page: Page) {
  const name = /^(Offline notes|离线笔记)$/;
  const menu = page.getByRole("button", { name: /^(More note actions|更多笔记操作)$/ });
  const locked = page.getByRole("button", { name });
  // On a phone an open note covers the list.
  const back = page.locator("[data-note-bar]").getByRole("button", { name: /^(Browse|浏览)$/ });
  await menu.or(locked).or(back).first().waitFor();
  if (await back.isVisible()) await back.click();
  if (await locked.isVisible()) await locked.click();
  else {
    await menu.click();
    await page.getByRole("menuitem", { name }).click();
  }
  return page.getByRole("dialog", { name });
}

export const trustedDevices = (page: Page) => page.evaluate(() =>
  Object.values(JSON.parse(localStorage.getItem("rainver:personal-notes-devices")!)) as { instance: string; ready: boolean }[]);
