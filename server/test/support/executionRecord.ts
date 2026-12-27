import childProcess from "node:child_process";
import fs from "node:fs";
import { Session } from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, type RunnerTestFile } from "vitest";

/**
 * Records which source functions each test file runs and which repository files
 * it reads. `tools/vitest/executedTests.mjs` chooses the tests of a change from
 * these records: the backend import graph is one large cycle, so what a test
 * imports says nothing about what it exercises.
 *
 * Opt-in: set `TEST_EXECUTION_RECORD` to a directory. Without it this module
 * changes nothing. One JSON file per test file:
 *
 * - `ran`: functions run by its hooks and tests, by source file. An anonymous
 *   function counts under "".
 * - `loaded`: functions run while modules were being evaluated, by source file,
 *   which is named even when it ran none. Workers keep modules between files, so
 *   only the first file to load a module sees this.
 * - `late`: modules evaluated during the tests, whose functions run then are in
 *   `ran` among the tests' own calls.
 * - `reads`: repository files read, and directories listed (ending in "/").
 * - `programs`: repository files handed to a child process, whose own work is
 *   not recorded.
 *
 * A file whose tests did not all pass leaves its earlier record as it was. With
 * `TEST_EXECUTION_RECORD_ADD`, for a change that may never land, a run adds to
 * the earlier record instead of replacing it.
 */
type Functions = Record<string, string[]>;
interface Tracker {
  session: Session;
  reads: Set<string>;
  programs: Set<string>;
}

const directory = process.env.TEST_EXECUTION_RECORD;
const root = resolve(import.meta.dirname, "../../..");
const key = Symbol.for("rainver.test.executionRecord");

if (directory) {
  const shared = globalThis as typeof globalThis & { [key]?: Tracker };
  const tracker = shared[key] ??= await start();
  // This module runs again for every test file, before the file itself.
  await functionsRun(tracker.session);
  tracker.reads = new Set();
  tracker.programs = new Set();
  let loaded: Functions = {};
  beforeAll(async () => {
    const { functions, evaluated } = await functionsRun(tracker.session);
    loaded = { ...Object.fromEntries(evaluated.map((file) => [file, []])), ...functions };
  });
  afterAll(async ({}, suite) => {
    const { functions: ran, evaluated: late } = await functionsRun(tracker.session);
    const file = suite.file as RunnerTestFile;
    if (!passed(file)) return;
    const name = relative(root, file.filepath).split(sep).join("/");
    const path = join(directory, `${encodeURIComponent(name)}.json`);
    fs.mkdirSync(directory, { recursive: true });
    const record = { version: 1, test: name, ran, loaded, late, reads: [...tracker.reads], programs: [...tracker.programs] };
    if (process.env.TEST_EXECUTION_RECORD_ADD && fs.existsSync(path)) add(record, JSON.parse(fs.readFileSync(path, "utf8")) as typeof record);
    fs.writeFileSync(`${path}.${process.pid}`, JSON.stringify(record));
    fs.renameSync(`${path}.${process.pid}`, path);
  });
}

function add(record: { ran: Functions; loaded: Functions; late: string[]; reads: string[]; programs: string[] }, earlier: typeof record): void {
  for (const kind of ["ran", "loaded"] as const) {
    for (const [file, names] of Object.entries(earlier[kind])) record[kind][file] = [...new Set([...(record[kind][file] ?? []), ...names])];
  }
  for (const kind of ["late", "reads", "programs"] as const) record[kind] = [...new Set([...record[kind], ...earlier[kind]])];
}

async function start(): Promise<Tracker> {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  const tracker: Tracker = { session, reads: new Set(), programs: new Set() };
  watchReads(tracker);
  watchPrograms(tracker);
  return tracker;
}

/** The functions called since the last question, by source file, and the files whose module body ran. */
async function functionsRun(session: Session): Promise<{ functions: Functions; evaluated: string[] }> {
  const { result } = await session.post("Profiler.takePreciseCoverage");
  const functions: Functions = {}, evaluated: string[] = [];
  for (const script of result) {
    const file = sourceOf(script.url);
    if (!file) continue;
    const names = new Set<string>();
    const length = ([range]: typeof script.functions[number]["ranges"]) => range!.endOffset - range!.startOffset;
    const whole = Math.max(...script.functions.map(({ ranges }) => length(ranges)));
    // The script itself, and the function Vitest wraps a module in, contain everything else.
    const isBody = ({ functionName, ranges }: typeof script.functions[number]) => !functionName && ranges[0]!.startOffset < 400 && whole - length(ranges) < 400;
    // Vitest puts a getter for each export before the module's own code.
    const first = Math.min(...script.functions.filter((one) => one.functionName !== "get" && !isBody(one)).map(({ ranges: [range] }) => range!.startOffset));
    for (const one of script.functions) {
      const { functionName, ranges } = one;
      if (!ranges[0]!.count) continue;
      if (isBody(one)) evaluated.push(file);
      else if (functionName !== "get" || ranges[0]!.startOffset > first) names.add(functionName);
    }
    if (names.size) functions[file] = [...new Set([...(functions[file] ?? []), ...names])];
  }
  return { functions, evaluated };
}

/** The source of a server or shared library module, whether it ran from source or as built. */
function sourceOf(url: string): string | null {
  const path = url.startsWith("file://") ? fileURLToPath(url.replace(/[?#].*$/, "")) : url.replace(/[?#].*$/, "");
  const match = /^(server|packages\/[^/]+)\/(src|dist)\/(.+)\.(ts|js)$/.exec(relative(root, path).split(sep).join("/"));
  if (!match) return null;
  const source = `${match[1]}/src/${match[3]}.ts`;
  return match[2] === "src" || fs.existsSync(join(root, source)) ? source : null;
}

/** A path as the repository names it; null outside it and for what is installed, built or generated. */
function repositoryPath(path: unknown, cwd = process.cwd()): string | null {
  const text = path instanceof URL ? (path.protocol === "file:" ? fileURLToPath(path) : "") : typeof path === "string" ? path : "";
  if (!text || text.length > 4096 || text.includes("\0")) return null;
  const name = relative(root, resolve(cwd, text.startsWith("file://") ? fileURLToPath(text) : text)).split(sep).join("/");
  return !name || name.startsWith("..") || /(^|\/)(node_modules|\.git)(\/|$)/.test(name) ? null : name;
}

type Callable = (...args: never[]) => unknown;
function wrap(owner: object, name: string, before: (args: unknown[]) => void): void {
  const target = owner as Record<string, Callable>;
  target[name] = watched(target[name]!, before);
}

function watched(original: Callable, before: (args: unknown[]) => void): Callable {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    // Whatever cannot be named is no file of the repository; the call itself must not notice.
    try { before(args); } catch { /* not recorded */ }
    return original.apply(this, args as never[]);
  };
  const properties = Object.getOwnPropertyDescriptors(original) as Record<PropertyKey, PropertyDescriptor>;
  // `promisify(execFile)` calls this one instead.
  const promised = (original as { [promisify.custom]?: Callable })[promisify.custom];
  if (promised) properties[promisify.custom] = { value: watched(promised, before) };
  Object.defineProperties(wrapped, properties);
  return wrapped as Callable;
}

function watchReads(tracker: Tracker): void {
  const read = ([path]: unknown[]) => { const name = repositoryPath(path); if (name) tracker.reads.add(name); };
  const list = ([path, options]: unknown[]) => {
    const name = repositoryPath(path);
    if (name) tracker.reads.add(`${name}/${(options as { recursive?: boolean } | undefined)?.recursive ? "**" : ""}`);
  };
  for (const name of ["readFileSync", "readFile", "createReadStream", "copyFileSync", "cpSync"]) wrap(fs, name, read);
  for (const name of ["readFile", "open", "copyFile", "cp"]) wrap(fs.promises, name, read);
  for (const name of ["readdirSync", "readdir"]) wrap(fs, name, list);
  wrap(fs.promises, "readdir", list);
  syncBuiltinESMExports();
}

function watchPrograms(tracker: Tracker): void {
  for (const name of ["spawn", "spawnSync", "fork", "execFile", "execFileSync"]) {
    wrap(childProcess, name, ([program, args, options]) => {
      const { cwd } = ((Array.isArray(args) ? options : args) ?? {}) as { cwd?: string | URL };
      const directory = cwd instanceof URL ? fileURLToPath(cwd) : cwd;
      for (const part of [program, ...(Array.isArray(args) ? args : [])]) {
        const path = repositoryPath(part, directory);
        if (path && fs.statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) tracker.programs.add(path);
      }
    });
  }
  syncBuiltinESMExports();
}

function passed(file: RunnerTestFile): boolean {
  let ran = 0;
  const settled = (tasks: RunnerTestFile["tasks"]): boolean => tasks.every((task) => {
    if (task.type === "suite") return task.result?.state !== "fail" && settled(task.tasks);
    if (task.result?.state === "pass") ran += 1;
    return task.result?.state === "pass" || task.mode === "skip" || task.mode === "todo";
  });
  return settled(file.tasks) && ran > 0;
}
