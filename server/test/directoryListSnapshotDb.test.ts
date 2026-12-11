import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionPageSchema } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { projectsModule } from "../src/modules/projects/index.js";
import { sessionsModule } from "../src/modules/sessions/index.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * The conversation directory's Project and direct-conversation lists: total,
 * `list_version` and the page come from one statement (`listPageSql`), so they
 * always describe one list at one moment — also when it is empty, when the
 * page lies past its end, and while it changes.
 */
const db = useTestDatabase(import.meta.url);
const user = randomUUID(), space = randomUUID();
afterEach(() => __setAuthIdentityForTests(null));
beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project: randomUUID() });
  // The seeded Project is not part of these lists' fixtures.
  await db.pool.query(`UPDATE projects SET status='archived' WHERE space_id=$1`, [space]);
});

type Page = { items: Array<{ id: string }>; total: number; list_version?: string | null };
type Fixture = {
  url: string;
  modules: Parameters<typeof buildModuleServer>[1];
  parse: (body: unknown) => Page;
  add: (at: string) => Promise<string>;
  /** Moves a row to the front without changing which rows are listed. */
  touch: (id: string) => Promise<void>;
  /** Toggles a row in or out of the list. */
  toggle: (id: string) => Promise<void>;
};

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const fixtures: Record<string, Fixture> = {
  projects: {
    url: "/api/v1/projects?status=active",
    modules: [projectsModule],
    parse: body => body as Page,
    add: async at => {
      const id = randomUUID();
      await db.pool.query(`INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
        VALUES ($1,$2,$3,$1,'active',$4,$4)`, [id, space, user, at]);
      return id;
    },
    touch: async id => { await db.pool.query(`UPDATE projects SET updated_at=now() WHERE id=$1`, [id]); },
    toggle: async id => { await db.pool.query(`UPDATE projects SET status = CASE WHEN status='active' THEN 'archived' ELSE 'active' END WHERE id=$1`, [id]); },
  },
  "direct conversations": {
    url: "/api/v1/sessions?",
    modules: [sessionsModule],
    parse: body => SessionPageSchema.parse(body),
    add: async at => {
      const id = randomUUID();
      await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, title, status, created_at, updated_at)
        VALUES ($1,$2,$3,'Direct','active',$4,$4)`, [id, space, user, at]);
      return id;
    },
    touch: async id => { await db.pool.query(`UPDATE sessions SET updated_at=now() WHERE id=$1`, [id]); },
    toggle: async id => { await db.pool.query(`UPDATE sessions SET status = CASE WHEN status='active' THEN 'archived' ELSE 'active' END WHERE id=$1`, [id]); },
  },
};

describe.each(Object.entries(fixtures))("the %s list", (_name, fixture) => {
  async function withApp(body: (read: (offset: number, limit?: number) => Promise<Page>) => Promise<void>) {
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), fixture.modules);
    try {
      await body(async (offset, limit = 1) => {
        const response = await app.inject({ method: "GET", url: `${fixture.url}&limit=${limit}&offset=${offset}` });
        expect(response.statusCode, response.body).toBe(200);
        return fixture.parse(response.json());
      });
    } finally {
      await app.close();
    }
  }

  it("pages one version, keeps it past the end, and changes it on a reorder of the same rows", async (ctx) => {
    if (!db.available) return ctx.skip();
    await withApp(async read => {
      // Empty: no rows, no version.
      expect(await read(0)).toMatchObject({ items: [], total: 0, list_version: null });
      const older = await fixture.add(minutesAgo(20)), newer = await fixture.add(minutesAgo(10));
      const [page1, page2] = [await read(0), await read(1)];
      expect(page1.list_version).toEqual(expect.any(String));
      expect(page2.list_version).toBe(page1.list_version);
      expect([...page1.items, ...page2.items].map(item => item.id)).toEqual([newer, older]);
      // Past the end: the same list's total and version, with no rows.
      expect(await read(7)).toMatchObject({ items: [], total: 2, list_version: page1.list_version });

      // Same rows and total, new order: a different list.
      await fixture.touch(older);
      const reordered = await read(0, 50);
      expect(reordered.items.map(item => item.id)).toEqual([older, newer]);
      expect(reordered.total).toBe(2);
      expect(reordered.list_version).not.toBe(page1.list_version);
      expect(await read(9)).toMatchObject({ items: [], total: 2, list_version: reordered.list_version });
    });
  });

  it("answers every read under concurrent changes as one list at one moment", async (ctx) => {
    if (!db.available) return ctx.skip();
    const ids = [await fixture.add(minutesAgo(30)), await fixture.add(minutesAgo(20)), await fixture.add(minutesAgo(10))];
    await withApp(async read => {
      const full = new Map<string, string[]>();
      const pages: Array<{ version: string | null; offset: number; ids: string[]; total: number }> = [];
      let writing = true;
      const writer = (async () => {
        for (let step = 0; step < 40; step++) {
          const id = ids[step % ids.length]!;
          await (step % 2 ? fixture.toggle(id) : fixture.touch(id));
        }
        writing = false;
      })();
      const readers = Array.from({ length: 3 }, async (_, reader) => {
        for (let round = 0; writing || round < 2; round++) {
          const whole = await read(0, 50);
          expect(whole.items).toHaveLength(whole.total);
          const listed = whole.items.map(item => item.id);
          if (whole.list_version != null) {
            // One version is one list: the same rows in the same order.
            expect(full.get(whole.list_version) ?? listed).toEqual(listed);
            full.set(whole.list_version, listed);
          } else expect(whole.total).toBe(0);
          const offset = (round + reader) % 4;
          const part = await read(offset);
          pages.push({ version: part.list_version ?? null, offset, ids: part.items.map(item => item.id), total: part.total });
        }
      });
      await Promise.all([writer, ...readers]);
      let matched = 0;
      for (const part of pages) {
        const listed = part.version === null ? [] : full.get(part.version);
        if (!listed) continue;
        matched++;
        // A page is exactly its version's slice, with that version's total, even past the end.
        expect(part.total).toBe(listed.length);
        expect(part.ids).toEqual(listed.slice(part.offset, part.offset + 1));
      }
      expect(matched).toBeGreaterThan(0);
    });
  });
});
