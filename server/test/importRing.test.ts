import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { analyze, moduleKinds, regressions, runtimeImports, type Graph } from "./support/importGraph.js";
import { listTsFiles } from "./support/sourceFiles.js";

const root = resolve(import.meta.dirname, "../..");
const source = join(root, "server/src");
const kinds = moduleKinds(readFileSync(join(root, ".agent/architecture/MODULES.md"), "utf8"));

// The target tree itself is the file-level allowance. Parse unchanged files
// once, resolving their imports separately against each tree's file set.
function targetGraph(base: string, current: Graph): Graph {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const commit = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const changed = new Set(git("diff", "--no-renames", "--name-only", "-z", commit, "--", "server/src").split("\0"));
  const target: Graph = new Map();
  for (const path of git("ls-tree", "-rz", "--name-only", commit, "--", "server/src").split("\0")) {
    if (!path.endsWith(".ts")) continue;
    const name = path.slice("server/src/".length);
    const reuse = !changed.has(path) && current.get(name);
    target.set(name, reuse || runtimeImports(name, git("show", commit + ":" + path)));
  }
  return target;
}

it("rejects every runtime cycle and new file-level dependency regressions", () => {
  const current: Graph = new Map();
  for (const file of listTsFiles(source)) {
    const name = relative(source, file).split(sep).join("/");
    current.set(name, runtimeImports(name, readFileSync(file, "utf8")));
  }
  const base = process.env.IMPORT_RING_BASE ?? "HEAD";
  const before = analyze(targetGraph(base, current), kinds);
  const after = analyze(current, kinds);
  expect(regressions(before, after), "New dependencies since " + base +
    ". Use import type for types, extract a lower-level contract or inject the implementation at composition.").toEqual([]);

  expect([...after.pairs].sort(), "Cross-module runtime import cycles").toEqual([]);
  expect(after.cycles.map(([from, to]) => `${from} -> ${to}`).sort(),
    "Runtime import cycles, including the database schema").toEqual([]);
});

const check = (graph: Graph) => analyze(graph, kinds);
it("rejects a second cycle even if the same module pair is already in a larger cycle", () => {
  const graph: Graph = new Map([
    ["modules/jobs/a.ts", ["modules/reader/b.ts"]],
    ["modules/reader/b.ts", ["modules/jobs/c.ts"]],
    ["modules/jobs/c.ts", ["modules/jobs/a.ts"]],
  ]);
  const before = check(graph);
  graph.set("modules/jobs/x.ts", ["modules/reader/y.ts"]);
  graph.set("modules/reader/y.ts", ["modules/jobs/x.ts"]);
  const after = check(graph);
  expect(after.pairs).toEqual(before.pairs);
  expect(regressions(before, after)).toContain("cycle: modules/jobs/x.ts -> modules/reader/y.ts -> modules/jobs/x.ts");
  expect(regressions(after, before)).toEqual([]);
});

it("detects a new edge within a cycle, including within one module, and rejects its return after removal", () => {
  const graph: Graph = new Map([["m/a.ts", ["m/b.ts"]], ["m/b.ts", ["m/c.ts"]], ["m/c.ts", ["m/a.ts"]]]);
  const before = check(graph);
  graph.set("m/a.ts", ["m/b.ts", "m/c.ts"]);
  const after = check(graph);
  expect(regressions(before, after)).toEqual(["cycle: m/a.ts -> m/c.ts -> m/a.ts"]);
  expect(regressions(after, before)).toEqual([]);
  expect(regressions(before, before)).toEqual([]);
});

it("reports the import that closes a chain across a lazy load and a re-export", () => {
  const graph: Graph = new Map([
    ["a.ts", runtimeImports("a.ts", 'export * from "./b.js"')],
    ["b.ts", runtimeImports("b.ts", 'const load = () => import("./c.js")')],
    ["c.ts", []],
  ]);
  const before = check(graph);
  graph.set("c.ts", runtimeImports("c.ts", 'import "./a.js"'));
  expect(regressions(before, check(graph))).toEqual(["cycle: c.ts -> a.ts -> b.ts -> c.ts"]);
  graph.set("c.ts", ["c.ts"]);
  expect(regressions(before, check(graph))).toEqual(["cycle: c.ts -> c.ts"]);
});

it("checks direction even for acyclic imports", () => {
  const graph: Graph = new Map([
    ["modules/systemActions/a.ts", ["modules/reader/b.ts"]],
    ["modules/reader/b.ts", ["modules/jobs/routes.ts"]],
    ["modules/jobs/routes.ts", []],
    ["db/helper.ts", ["modules/reader/b.ts"]],
    ["modules/calendar/a.ts", ["modules/systemActions/a.ts"]],
  ]);
  expect(regressions(check(new Map()), check(graph))).toEqual([
    "kernel loads product: modules/systemActions/a.ts -> modules/reader/b.ts",
    "peer loads internal code or routes: modules/reader/b.ts -> modules/jobs/routes.ts",
    "shared infrastructure loads a module: db/helper.ts -> modules/reader/b.ts",
  ]);
});

it("follows runtime syntax through re-exports and lazy imports, ignoring type positions and comments", () => {
  expect(runtimeImports("modules/a/index.ts", `
    import type { A } from "./a.js";
    import { type B } from "./b.js";
    export { type C } from "./c.js";
    type D = typeof import("./d.js");
    import lib = require("./lib.js");
    const required = require("./required.js");
    // import "./fake.js";
    import "../init.js"; export * from "./all.js";
    export { type F, value } from "./mixed.js";
    const load = () => import /* lazy */ ("./lazy.js");
    const other = import(\`./other.js\`);
  `)).toEqual([
    "modules/a/lib.ts", "modules/a/required.ts", "modules/init.ts", "modules/a/all.ts",
    "modules/a/mixed.ts", "modules/a/lazy.ts", "modules/a/other.ts",
  ]);
  expect(() => runtimeImports("a.ts", "import(variable)")).toThrow("literal import");
});

it("rejects module runtime edges to server composition, while allowing domain-local composition", () => {
  const file = "modules/informationDigest/topic.ts";
  const graph: Graph = new Map([
    [file, runtimeImports(file, `
      import "../../composition/runtime.js";
      export * from "../../composition/jobHandlers.js";
      const load = () => import("../../composition/runReadAuthority.js");
      export { type Access } from "../../composition/typeOnly.js";
      import "./composition/day.js";
    `)],
    ["composition/runtime.ts", []],
    ["composition/jobHandlers.ts", []],
    ["composition/runReadAuthority.ts", []],
    ["composition/typeOnly.ts", []],
    ["modules/informationDigest/composition/day.ts", []],
  ]);
  expect([...check(graph).forbidden]).toEqual([
    "module loads server composition: " + file + " -> composition/runtime.ts",
    "module loads server composition: " + file + " -> composition/jobHandlers.ts",
    "module loads server composition: " + file + " -> composition/runReadAuthority.ts",
  ]);
});
