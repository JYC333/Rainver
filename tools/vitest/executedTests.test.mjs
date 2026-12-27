import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { testsOfChange } from "./executedTests.mjs";

const repository = resolve(import.meta.dirname, "../..");
const files = {
  "server/package.json": "{}",
  "server/src/limits.ts": "// how many\nexport const LIMIT = 3;\nexport const OTHER = 1;\nconst COLUMNS = ['id'];\nexport const SQL = `SELECT ${COLUMNS.join()} FROM notes`;\n",
  "server/src/names.ts": "export function label(name: string) { return name.trim(); }\nexport function quote(name: string) { return `'${name}'`; }\n",
  "server/src/index.ts": "export { LIMIT as MOST } from './limits.js';\nexport * from './names.js';\n",
  "server/src/notes.ts": [
    "import type { Shape } from './shape.js';", "import { SQL } from './limits.js';", "import { MOST, quote } from './index.js';",
    "export const TITLE = quote('title');",
    "export class Notes { constructor(private readonly shape: Shape) {} list() { return SQL; } count() { return MOST; } title() { return TITLE; } }",
    "export const operations = { save: { id: 'note.save', async execute() { return 1; } } };", "",
  ].join("\n"),
  "server/src/shape.ts": "export interface Shape { id: string }\n",
  "server/src/routes.json": "[1]",
  "server/src/routes.ts": "import routes from './routes.json' with { type: 'json' };\nconst known = new Set(routes);\nexport const isKnown = (one: number) => known.has(one);\nexport const none = () => 0;\n",
  "server/src/tasks.ts": "export const insert = () => `INSERT INTO tasks VALUES (1)`;\nexport const all = () => 'SELECT 1';\nexport function registration() { const id = 'task.close'; return { id, async close() { return [1].map((one) => one + 1); } }; }\n",
  "server/test/support/seeds.ts": "export const seed = 1;\n",
  "server/test/support/program.mjs": "import '../../dist/shape.js';\n",
  "server/test/setupIntegration.ts": "import './support/container.js';\n",
  "server/test/support/container.ts": "export {};\n",
  "server/test/list.test.ts": "import { Notes } from '../src/notes.js';\n",
  "server/test/count.test.ts": "import { Notes } from '../src/notes.js';\nimport './support/seeds.js';\nnew Notes();\n",
  "server/test/title.test.ts": "import { Notes } from '../src/notes.js';\n",
  "server/test/save.test.ts": "import { operations } from '../src/notes.js';\n",
  "server/test/names.test.ts": "import { label } from '../src/names.js';\n",
  "server/test/tasks.test.ts": "import { insert, all } from '../src/tasks.js';\n",
  "server/test/registered.test.ts": "import '../src/tasks.js';\n",
  "server/test/closed.test.ts": "import '../src/tasks.js';\n",
  "server/test/routes.test.ts": "import '../src/routes.js';\n",
  "server/test/others.test.ts": "import '../src/routes.js';\n",
  "server/test/limits.test.ts": "import { OTHER, type SQL } from '../src/limits.js';\nOTHER;\n",
  "server/test/source.test.ts": "import './support/seeds.js';\n",
  "server/test/child.test.ts": "export {};\n",
  "packages/protocol/src/index.ts": "export const x = 1;\n",
};
const NOTES = "server/src/notes.ts";
const record = (name, ran, more = {}) => ({ version: 1, test: `server/test/${name}.test.ts`, ran, loaded: {}, late: [], reads: [], programs: [], ...more });
const records = [
  record("list", { [NOTES]: ["Notes", "list"] }, { loaded: { "server/src/names.ts": ["quote"] } }),
  record("count", { [NOTES]: ["Notes", "count"] }),
  record("title", { [NOTES]: ["Notes", "title"] }),
  record("save", { [NOTES]: ["execute"] }),
  record("names", { "server/src/names.ts": ["label"] }),
  record("tasks", { "server/src/tasks.ts": ["insert", "all"] }),
  record("limits", {}),
  record("routes", { "server/src/routes.ts": ["isKnown"] }),
  record("others", { "server/src/routes.ts": ["none"] }),
  record("registered", { "server/src/tasks.ts": ["registration"] }),
  record("closed", { "server/src/tasks.ts": ["registration", "close"] }),
  record("source", {}, { reads: ["server/src/", "docs/guide.md"] }),
  record("child", {}, { programs: ["server/test/support/program.mjs"] }),
];

let root;
const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };

before(() => {
  root = mkdtempSync(join(tmpdir(), "rainver-executed-tests-"));
  for (const [path, text] of Object.entries(files)) write(path, text);
  write(".gitignore", "node_modules\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "before");
  symlinkSync(join(repository, "server/node_modules"), join(root, "server/node_modules"));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** The tests of one change, by short name. */
async function chosen(change, using = records) {
  for (const [path, text] of Object.entries(change)) {
    if (text === null) rmSync(join(root, path)); else write(path, typeof text === "function" ? text(files[path]) : text);
  }
  git("add", "-A");
  git("commit", "-qm", "change");
  try {
    const { tests, everything } = await testsOfChange({ root, base: "HEAD~1", records: using });
    return everything ?? tests.map((path) => path.replace(/^server\/test\/|\.test\.ts$/g, ""));
  } finally { git("reset", "-q", "--hard", "HEAD~1"); }
}
/** The same without committing: one file staged, the others only written. */
async function chosenNow(change, staged) {
  for (const [path, text] of Object.entries(change)) {
    if (text === null) rmSync(join(root, path)); else write(path, typeof text === "function" ? text(files[path]) : text);
  }
  if (staged) git("add", staged);
  try {
    const { tests } = await testsOfChange({ root, base: "HEAD", worktree: true, records });
    return tests.map((path) => path.replace(/^server\/test\/|\.test\.ts$/g, ""));
  } finally {
    git("add", "-A");
    git("reset", "-q", "--hard", "HEAD");
  }
}
const replace = (from, to) => (text) => { assert.ok(text.includes(from)); return text.replace(from, to); };

test("a changed function selects the tests that ran it", async () => {
  assert.deepEqual(await chosen({ "server/src/names.ts": replace("name.trim()", "name.trimEnd()") }), ["names"]);
  assert.deepEqual(await chosen({ [NOTES]: replace("return SQL;", "return SQL + ' ';") }), ["list"]);
  assert.deepEqual(await chosen({ [NOTES]: replace("return 1;", "return 2;") }), ["save"]);
});

test("a function inside another counts by itself", async () => {
  assert.deepEqual(await chosen({ "server/src/tasks.ts": replace("one + 1", "one + 2") }), ["closed"]);
  assert.deepEqual(await chosen({ "server/src/tasks.ts": replace("task.close", "task.shut") }), ["closed", "registered"]);
});

test("types, comments and layout select nothing", async () => {
  assert.deepEqual(await chosen({
    "server/src/shape.ts": "export interface Shape { id: string; more?: number }\n",
    "server/src/limits.ts": replace("// how many", "// how many of them\n"),
    // Compiled away, so the child that loads the module is all that remains.
  }), ["child"]);
});

test("a changed value is followed to the functions that use it", async () => {
  assert.deepEqual(await chosen({ "server/src/limits.ts": replace("LIMIT = 3", "LIMIT = 4") }), ["count"], "through a re-export under another name");
  assert.deepEqual(await chosen({ "server/src/limits.ts": replace("'id'", "'id', 'title'") }), ["list"], "through another value");
  assert.deepEqual(await chosen({ "server/src/limits.ts": replace("OTHER = 1", "OTHER = 2") }), ["limits"], "used by a test itself");
  assert.deepEqual(await chosen({ "server/src/routes.json": "[1, 2]" }), ["routes"], "from a data file");
});

test("a function that runs while modules load changes the values made with it", async () => {
  assert.deepEqual(await chosen({ "server/src/names.ts": replace("`'${name}'`", "`\"${name}\"`") }), ["title"]);
});

test("a test, its helpers, and what it reads or lists select it", async () => {
  assert.deepEqual(await chosen({ "server/test/names.test.ts": "import '../src/names.js';\n" }), ["names"]);
  assert.deepEqual(await chosen({ "server/test/support/seeds.ts": "export const seed = 2;\n" }), ["count", "source"]);
  assert.deepEqual(await chosen({ "docs/guide.md": "new\n" }), ["source"]);
  assert.deepEqual(await chosen({ "docs/other.md": "new\n" }), []);
  assert.deepEqual(await chosen({ "server/src/added.ts": "export const added = 1;\n" }), ["source"]);
});

test("a test without a record is selected", async () => {
  assert.deepEqual(await chosen({ "server/test/added.test.ts": "export {};\n" }), ["added"]);
  assert.match(await chosen({ "docs/other.md": "new\n" }, records.slice(3)), /no execution record/);
});

test("a migration selects what works with its tables", async () => {
  assert.deepEqual(await chosen({ "server/migrations/0002_x.sql": 'ALTER TABLE "tasks" ADD COLUMN "a" text;\n' }), ["tasks"]);
  assert.match(await chosen({ "server/migrations/0002_x.sql": "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;\n" }), /changes how the database works/);
});

test("what every test stands on asks for all of them", async () => {
  assert.match(await chosen({ "server/package.json": "{ }" }), /package\.json changed/);
  assert.match(await chosen({ "server/test/support/container.ts": "export const x = 1;\n" }), /prepares every integration test/);
});

test("work that is not committed selects like a commit", async () => {
  const names = replace("name.trim()", "name.trimEnd()"), save = replace("return 1;", "return 2;");
  assert.deepEqual(await chosenNow({}), []);
  assert.deepEqual(await chosenNow({ "server/src/names.ts": names, [NOTES]: save }, NOTES), ["names", "save"], "staged or not");
  assert.deepEqual(await chosenNow({ "server/test/added.test.ts": "export {};\n", "server/src/added.ts": "export const added = 1;\n" }), ["added", "source"], "files Git does not know yet");
  assert.deepEqual(await chosenNow({ "docs/guide.md": "new\n", "server/test/names.test.ts": null }), ["source"], "a removed test is not run");
  assert.deepEqual(await chosenNow({ "node_modules/left.md": "ignored\n" }), []);
});
