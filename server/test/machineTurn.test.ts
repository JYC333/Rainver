import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { takeSharedTurn, takeWholeMachine } from "./support/machineTurn.js";

let dir: string, lock: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rainver-turn-")); lock = join(dir, "lock"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const settled = (work: Promise<unknown>) => Promise.race([work.then(() => true), new Promise<false>((done) => { setTimeout(() => done(false), 200); })]);

it("keeps files out while a load test has the machine, and lets them on when it ends", async () => {
  const first = await takeSharedTurn(lock), second = await takeSharedTurn(lock), load = takeWholeMachine(30_000, lock);
  expect(await settled(load)).toBe(false);
  // Waiting, it holds nobody up.
  const third = await takeSharedTurn(lock);
  await Promise.all([first.release(), second.release(), third.release()]);
  const machine = await load;
  expect(machine.alone).toBe(true);
  const next = takeSharedTurn(lock);
  expect(await settled(next)).toBe(false);
  await machine.release();
  await (await next).release();
});

it("runs beside others, and says so, when the machine never falls quiet", async () => {
  const file = await takeSharedTurn(lock), load = await takeWholeMachine(0, lock);
  expect(load.alone).toBe(false);
  await file.release();
  // It keeps files on, and keeps another load test from counting itself alone.
  await (await takeSharedTurn(lock)).release();
  const other = await takeWholeMachine(0, lock);
  expect(other.alone).toBe(false);
  await Promise.all([other.release(), load.release()]);
  const quiet = await takeWholeMachine(0, lock);
  expect(quiet.alone).toBe(true);
  await quiet.release();
});

it("frees the machine when the run holding it is killed", async () => {
  // Another process holds it the way `hold` does: through a pipe only that process keeps open.
  const owner = spawn(process.execPath, ["-e", `const c=require("node:child_process").spawn("flock",["--exclusive",${JSON.stringify(lock)},"sh","-c","echo held; exec cat >/dev/null"],{stdio:["pipe","inherit","ignore"]});setInterval(()=>{},1000)`], { stdio: ["ignore", "pipe", "ignore"] });
  await once(owner.stdout, "data");
  const next = takeSharedTurn(lock);
  expect(await settled(next)).toBe(false);
  owner.kill("SIGKILL");
  await (await next).release();
});
