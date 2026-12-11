import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { loadConfig } from "../../src/config.js";
import { authModule } from "../../src/modules/auth/index.js";
import { createBetterAuth } from "../../src/modules/auth/betterAuth.js";
import { knowledgeModule } from "../../src/modules/knowledge/index.js";
import { PgKnowledgeRepository } from "../../src/modules/knowledge/repository.js";
import { projectsModule } from "../../src/modules/projects/index.js";
import { roomsModule } from "../../src/modules/rooms/index.js";
import { spacesModule } from "../../src/modules/spaces/index.js";
import { systemActionsModule } from "../../src/modules/systemActions/index.js";
import { captureModule } from "../../src/modules/capture/index.js";
import { activityModule } from "../../src/modules/activity/index.js";
import { captureFilingModule } from "../../src/modules/captureFiling/index.js";
import { projectWorkModule } from "../../src/modules/projectWork/index.js";
import { frontendSupportModule } from "../../src/modules/frontendSupport/index.js";
import { readerModule } from "../../src/modules/reader/index.js";
import { seedProjectMainlineRoom } from "./domainSeeds.js";
import { buildModuleServer } from "./moduleServer.js";
import type { TestDatabase } from "./testDatabase.js";

const webRequire = createRequire(resolve("../apps/web/package.json"));
const host = "127.0.0.1";

async function findPort() {
  const socket = createServer();
  await new Promise<void>((done, fail) => socket.once("error", fail).listen(0, host, done));
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP port");
  await new Promise<void>((done, fail) => socket.close(error => error ? fail(error) : done()));
  return address.port;
}

export async function startNotesBrowser(db: TestDatabase) {
  const apiPort = await findPort();
  const { preview } = await import(pathToFileURL(webRequire.resolve("vite")).href);
  const frontend = await preview({
    configFile: false,
    root: resolve("../apps/web"),
    preview: { host, port: 0, proxy: { "/api/v1": `http://${host}:${apiPort}` } },
  });
  const origin = `http://${host}:${frontend.httpServer.address().port}`;
  const config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    BETTER_AUTH_SECRET: "notes-acceptance-test-secret-at-least-thirty-two",
    PUBLIC_BASE_URL: origin,
  });
  const app = buildModuleServer(config, [authModule, spacesModule, knowledgeModule, projectsModule, roomsModule, systemActionsModule,
    captureModule, activityModule, captureFilingModule, projectWorkModule, readerModule, frontendSupportModule]);
  const { chromium }: typeof import("../../../apps/web/node_modules/playwright-core/index.js") = webRequire("playwright-core");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  async function close() {
    await browser?.close();
    await app.close();
    await new Promise<void>(done => frontend.httpServer.close(() => done()));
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
    async function signIn(email: string, path: string, width: number, session = email) {
      const existing = sessions.get(session);
      const context = existing ?? await activeBrowser.newContext({ serviceWorkers: "block", timezoneId: "Europe/London" });
      if (!existing) await context.addInitScript(() => localStorage.setItem("rainver:locale", "en"));
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      page.setDefaultTimeout(15_000);
      await page.goto(origin + path);
      if (!existing) {
        await page.locator('input[type="email"]').fill(email);
        await page.locator('input[type="password"]').fill(password);
        // All fixture accounts share loopback and the real login limiter.
        // Retry only a throttled login and keep every other rejection visible.
        let status = 0;
        await expect.poll(async () => {
          const signedIn = page.waitForResponse(response => response.url().endsWith("/api/v1/auth/sign-in/email"));
          await page.getByRole("button", { name: "Sign in", exact: true }).click();
          status = (await signedIn).status();
          return status;
        }, { interval: 60_000, timeout: 75_000 }).not.toBe(429);
        expect(status).toBe(200);
        sessions.set(session, context);
      }
      await page.waitForURL(origin + path);
      return page;
    }

    return { origin, space, project, owner, repo, identity, folder, projectNotes, globalNotes, createNote, cite,
      ownerEmail, viewerEmail, signIn, target, inside, outside, otherSpace, password,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
