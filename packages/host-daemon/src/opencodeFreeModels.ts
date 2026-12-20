import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { helperProcessEnv } from "./providerBinding.js";
import { killProcessGroup } from "./processGroup.js";

/**
 * Which models an OpenCode copy itself says cost nothing.
 *
 * ACP's model select carries names only, and a bundled price catalog does not
 * know models newer than itself. OpenCode's own model list
 * (`opencode serve`, `GET /api/model`, the call behind `opencode models`)
 * carries a price per model. Read in an empty state root with no account,
 * it lists only what the copy offers without signing in.
 *
 * A model is free only when every price tier it reports has zero input,
 * output, cache-read and cache-write prices, and no other non-zero number. A
 * missing price, a name containing "free", or a model of another provider
 * does not count.
 */

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function allZero(value: unknown): boolean {
  if (typeof value === "number") return value === 0;
  const entry = record(value);
  return entry !== null && Object.values(entry).every(allZero);
}

function zeroPriceTier(value: unknown): boolean {
  const tier = record(value);
  const cache = record(tier?.cache);
  return tier !== null && cache !== null
    && tier.input === 0 && tier.output === 0 && cache.read === 0 && cache.write === 0
    && allZero(tier);
}

/**
 * Parses one `GET /api/model` answer. Null when the answer is not that list.
 * Ids use the `provider/model` form OpenCode's ACP select and `opencode models` print.
 */
export function parseOpenCodeFreeModels(body: unknown): string[] | null {
  const data = record(body)?.data;
  if (!Array.isArray(data)) return null;
  const free: string[] = [];
  for (const item of data) {
    const model = record(item);
    if (!model || model.providerID !== "opencode" || typeof model.id !== "string" || !model.id.trim()) continue;
    if (model.enabled === false || model.status === "deprecated") continue;
    if (model.type !== undefined && model.type !== "chat") continue;
    const input = record(model.capabilities)?.input;
    if (!Array.isArray(input) || !input.includes("text")) continue;
    if (!Array.isArray(model.cost) || model.cost.length === 0 || !model.cost.every(zeroPriceTier)) continue;
    const value = `opencode/${model.id.trim()}`;
    if (value.length <= 256 && !free.includes(value)) free.push(value);
  }
  return free;
}

const LISTENING = /listening on (http:\/\/127\.0\.0\.1:\d+)/;

/**
 * Starts the copy's own server on loopback, in the state root `env` names,
 * reads its model list and stops it. Sends no prompt. Null on any failure,
 * including a version without this API; the reason goes to `onFailure`.
 */
export function readOpenCodeFreeModels(
  command: string,
  env: Record<string, string>,
  /** An empty directory, as for the option probe. */
  cwd: string,
  onFailure?: (reason: string) => void,
  timeoutMs = 20_000,
): Promise<string[] | null> {
  const password = randomBytes(24).toString("base64url");
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const childEnv: Record<string, string> = { ...helperProcessEnv(process.env, "opencode"), ...env, OPENCODE_SERVER_PASSWORD: password };
  delete childEnv.OPENCODE_PASSWORD;
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let listening = false;
    let child: ReturnType<typeof spawn>;
    const controller = new AbortController();
    const finish = (value: string[] | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controller.abort();
      if (value === null && reason) onFailure?.(`OpenCode model prices: ${reason}`);
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
        resolve(value);
        return;
      }
      const kill = setTimeout(() => killProcessGroup(child, "SIGKILL"), 3_000);
      kill.unref?.();
      child.once("close", () => {
        clearTimeout(kill);
        resolve(value);
      });
      killProcessGroup(child, "SIGTERM");
    };
    const timer = setTimeout(() => finish(null, `no model list within ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(command, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      finish(null, `cannot start ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const get = async (url: string): Promise<unknown> => {
      const response = await fetch(url, { headers: { authorization }, signal: controller.signal });
      if (!response.ok) throw new Error(`${new URL(url).pathname} answered ${response.status}`);
      return response.json();
    };
    const read = async (base: string) => {
      const location = `directory=${encodeURIComponent(cwd)}`;
      // `opencode models` waits for the location's plugins before listing;
      // asked earlier, the list is empty rather than failing.
      const deadline = Date.now() + 5_000;
      for (;;) {
        const plugins = record(await get(`${base}/api/plugin?${location}`))?.data;
        if (Array.isArray(plugins) && plugins.length > 0) break;
        if (Date.now() > deadline) throw new Error("its plugins did not load");
        await new Promise((done) => setTimeout(done, 50));
      }
      return parseOpenCodeFreeModels(await get(`${base}/api/model?${location}`));
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || listening) return;
      stdout = (stdout + chunk.toString("utf8")).slice(-4000);
      const match = LISTENING.exec(stdout);
      if (!match) return;
      listening = true;
      read(match[1]!).then(
        (free) => finish(free, free === null ? "the model list had an unknown shape" : undefined),
        (error: unknown) => finish(null, error instanceof Error ? error.message : String(error)),
      );
    });
    child.once("error", (error) => finish(null, `cannot start ${command}: ${error.message}`));
    child.once("close", (code, signal) => finish(null, `exited (${signal ?? `code ${code}`}) before listing models`));
  });
}
