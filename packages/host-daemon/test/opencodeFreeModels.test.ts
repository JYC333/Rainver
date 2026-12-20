import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseOpenCodeFreeModels, readOpenCodeFreeModels } from "../src/opencodeFreeModels.js";

const zero = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
/** Shaped like one OpenCode 2.5.1 `GET /api/model` row read in an empty state root. */
const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, modelID: id, providerID: "opencode", type: "chat", name: id, status: "active", enabled: true,
  capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: zero, ...overrides,
});

describe("OpenCode's own model prices", () => {
  it("keeps every model the copy prices at zero in every tier, whatever its name and whether a bundled catalog knows it", () => {
    expect(parseOpenCodeFreeModels({ location: { directory: "/tmp/x" }, data: [
      row("big-pickle"),
      row("tidepool-alpha-free"),
      row("nemotron-3.5-lightning-free", { capabilities: { input: ["text", "image"] } }),
      row("subq-savant-1.4-free", { status: "beta" }),
      row("two-tier", { cost: [...zero, { input: 0, output: 0, cache: { read: 0, write: 0 }, context_over: { input: 0 } }] }),
      row("big-pickle"),
    ] })).toEqual([
      "opencode/big-pickle", "opencode/tidepool-alpha-free", "opencode/nemotron-3.5-lightning-free",
      "opencode/subq-savant-1.4-free", "opencode/two-tier",
    ]);
  });

  it("does not count a name, a missing price, an account's provider or a partly priced model as free", () => {
    const priced = { input: 0.5, output: 2, cache: { read: 0.05, write: 0 } };
    expect(parseOpenCodeFreeModels({ data: [
      row("paid-but-named-free", { cost: [priced] }),
      row("no-price", { cost: undefined }),
      row("empty-price", { cost: [] }),
      row("price-object", { cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } }),
      row("no-cache", { cost: [{ input: 0, output: 0 }] }),
      row("second-tier-paid", { cost: [...zero, priced] }),
      row("extra-charge", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 }, reasoning: 1 }] }),
      row("string-zero", { cost: [{ input: "0", output: 0, cache: { read: 0, write: 0 } }] }),
      row("account-model", { providerID: "minimax-cn-coding-plan" }),
      row("local", { providerID: "ollama" }),
      row("deprecated-free", { status: "deprecated" }),
      row("disabled-free", { enabled: false }),
      row("image-only-free", { capabilities: { input: ["image"] } }),
      row("embedding-free", { type: "embedding" }),
      { providerID: "opencode", cost: zero },
      null,
    ] })).toEqual([]);
  });

  it("returns null for an answer that is not the model list", () => {
    expect(parseOpenCodeFreeModels({ _tag: "UnauthorizedError", message: "Authentication required" })).toBeNull();
    expect(parseOpenCodeFreeModels("<!doctype html>")).toBeNull();
    expect(parseOpenCodeFreeModels(null)).toBeNull();
  });
});

describe("reading the prices from the copy's own server", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A stand-in for `opencode serve`: password-protected, plugins load late, then the model list. */
  async function fakeOpenCode(behaviour: "ok" | "exit" | "silent" | "html") {
    dir = await mkdtemp(join(tmpdir(), "rainver-oc-free-"));
    const script = join(dir, "opencode");
    await writeFile(script, `#!${process.execPath}
const http = require("node:http");
const fs = require("node:fs");
const behaviour = ${JSON.stringify(behaviour)};
fs.writeFileSync(${JSON.stringify(join(dir, "seen.json"))}, JSON.stringify({ argv: process.argv.slice(2), xdg: process.env.XDG_DATA_HOME ?? null, home: process.env.HOME ?? null, legacy: process.env.OPENCODE_PASSWORD ?? null }));
if (behaviour === "exit") process.exit(3);
if (behaviour === "silent") setInterval(() => {}, 1000);
else {
  const expected = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
  const started = Date.now();
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expected) { res.writeHead(401); res.end(JSON.stringify({ _tag: "UnauthorizedError" })); return; }
    const path = new URL(req.url, "http://x").pathname;
    if (behaviour === "html") { res.end("<!doctype html>"); return; }
    if (path === "/api/plugin") { res.end(JSON.stringify({ data: Date.now() - started > 150 ? [{ id: "p" }] : [] })); return; }
    if (path === "/api/model") { res.end(JSON.stringify({ data: ${JSON.stringify([row("big-pickle"), row("deepseek-v4.1-flash-free"), row("paid", { cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }] })])} })); return; }
    res.writeHead(404); res.end();
  });
  server.listen(0, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + server.address().port));
  process.on("SIGTERM", () => process.exit(0));
}
`);
    await chmod(script, 0o755);
    return script;
  }

  it("asks the server with a fresh password, waits for its plugins and stops it", async () => {
    const command = await fakeOpenCode("ok");
    const reasons: string[] = [];
    process.env.OPENCODE_PASSWORD = "machine-wide";
    try {
      const free = await readOpenCodeFreeModels(command, { XDG_DATA_HOME: join(dir!, "state") }, dir!, (reason) => reasons.push(reason), 10_000);
      expect(free).toEqual(["opencode/big-pickle", "opencode/deepseek-v4.1-flash-free"]);
    } finally {
      delete process.env.OPENCODE_PASSWORD;
    }
    expect(reasons).toEqual([]);
    const seen = JSON.parse(await readFile(join(dir!, "seen.json"), "utf8")) as { argv: string[]; xdg: string; legacy: string | null };
    expect(seen.argv).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    expect(seen.xdg).toBe(join(dir!, "state"));
    expect(seen.legacy).toBeNull();
  });

  it("reports nothing, with a reason, when the copy exits, never answers, or answers something else", async () => {
    for (const [behaviour, reason] of [["exit", /exited/], ["silent", /no model list within/], ["html", /unknown shape|JSON/]] as const) {
      const command = await fakeOpenCode(behaviour);
      const reasons: string[] = [];
      expect(await readOpenCodeFreeModels(command, {}, dir!, (line) => reasons.push(line), 1_500), behaviour).toBeNull();
      expect(reasons.join("\n"), behaviour).toMatch(reason);
      await rm(dir!, { recursive: true, force: true });
    }
    expect(await readOpenCodeFreeModels(join(tmpdir(), "rainver-missing-opencode"), {}, tmpdir(), undefined, 1_500)).toBeNull();
  });
});
