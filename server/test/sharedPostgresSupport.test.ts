import { describe, expect, it } from "vitest";
import {
  isTestPostgresUnavailableError,
  TestPostgresUnavailableError,
} from "./support/sharedPostgres.js";
import { dropIdleTemplates, markTemplateUsed, TEMPLATE_PREFIX } from "./support/templateDatabases.js";
import { useTestDatabase } from "./support/testDatabase.js";

describe("shared PostgreSQL availability classification", () => {
  it("downgrades an explicitly unavailable shared container", () => {
    expect(isTestPostgresUnavailableError(new TestPostgresUnavailableError("Docker unavailable"))).toBe(true);
  });

  it("downgrades PostgreSQL connection errors, including nested causes", () => {
    const connectionError = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
    expect(isTestPostgresUnavailableError(connectionError)).toBe(true);
    expect(isTestPostgresUnavailableError(new Error("pool failed", { cause: connectionError }))).toBe(true);
    expect(isTestPostgresUnavailableError(Object.assign(new Error("connection lost"), { code: "08006" }))).toBe(true);
    expect(isTestPostgresUnavailableError(new AggregateError([connectionError], "all addresses failed"))).toBe(true);
  });

  it("does not downgrade schema, seed, or ordinary setup failures", () => {
    expect(isTestPostgresUnavailableError(Object.assign(new Error("missing column"), { code: "42703" }))).toBe(false);
    expect(isTestPostgresUnavailableError(new Error("service construction failed"))).toBe(false);
  });
});

describe("templates in the container every checkout shares", () => {
  const db = useTestDatabase(import.meta.filename);

  it("drops one no run used for a day, never a recent one or one still being made", async (ctx) => {
    if (!db.available) return ctx.skip();
    const name = (kind: string) => `${TEMPLATE_PREFIX}probe_${process.pid}_${kind}`;
    const day = 24 * 60 * 60 * 1000;
    try {
      for (const kind of ["idle", "recent", "unmarked"]) await db.pool!.query(`CREATE DATABASE "${name(kind)}" TEMPLATE template0`);
      await markTemplateUsed(db.pool!, name("idle"), Date.now() - day - 60_000);
      await markTemplateUsed(db.pool!, name("recent"), Date.now() - day + 60_000);
      expect(await dropIdleTemplates(db.pool!)).toContain(name("idle"));
      const left = await db.pool!.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY 1", [`${TEMPLATE_PREFIX}probe_${process.pid}_%`]);
      expect(left.rows.map((row) => row.datname)).toEqual([name("recent"), name("unmarked")]);
    } finally {
      for (const kind of ["idle", "recent", "unmarked"]) await db.pool!.query(`DROP DATABASE IF EXISTS "${name(kind)}"`);
    }
  });
});
