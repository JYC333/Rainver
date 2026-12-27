import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Chooses the server tests of a change from what each test file ran the last
 * time it passed (`server/test/support/executionRecord.ts` writes the records).
 *
 * A changed function selects the test files that ran it. Code that runs while a
 * module loads (constants, schemas, SQL fragments, registrations) is not a call
 * of any test, so a changed value is followed by name to the functions that
 * mention it, through other values and other modules. Changes of types,
 * comments and layout select nothing: both versions are compared as compiled.
 *
 * A record is what happened once. A change can make a test reach code it did not
 * reach before only through a function that changed too, which selects the test.
 * What the records cannot answer is either selected or reported as `everything`.
 */

const SOURCE = /^(server|packages\/[^/]+)\/src\/.+\.ts$/;
const DATA = /^(server|packages\/[^/]+)\/src\/.+\.json$/;
const TEST = /^server\/test\/.+\.test\.ts$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\bnew URL\(\s*)["'`]([^"'`\n]+)["'`]/g;
/** Files every server test depends on, whatever it runs. */
const FOUNDATION = /^server\/(package\.json|tsconfig[^/]*\.json|vitest\.config\.ts)$/;

export function readRecords(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8"))).filter((record) => record.version === 1);
}

/** The files that differ from a commit: as committed, or with `worktree` as they are now, new files included. */
export function changesSince({ root, base, worktree = false }) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0").filter(Boolean);
  const status = git("diff", "--no-renames", "--name-status", "-z", base, ...(worktree ? [] : ["HEAD"]), "--");
  const changes = new Map();
  for (let index = 0; index < status.length; index += 2) changes.set(status[index + 1], status[index]);
  // A file taken out of the index but still there is both deleted and untracked.
  if (worktree) for (const path of git("ls-files", "--others", "--exclude-standard", "-z")) changes.set(path, changes.has(path) ? "M" : "A");
  return [...changes].map(([path, kind]) => ({ kind, path }));
}

/** @returns {Promise<{ tests: string[], everything: string | null, webBuild: boolean }>} `webBuild`: some of them open the built web app. */
export async function testsOfChange({ root, base, worktree, records }) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const changes = changesSince({ root, base, worktree });
  const everything = (reason) => ({ tests: [], everything: reason, webBuild: false });

  const foundation = changes.find(({ path }) => FOUNDATION.test(path));
  if (foundation) return everything(`${foundation.path} changed`);

  const code = await sourceTree(root);
  const testFiles = code.files.filter((path) => TEST.test(path));
  const recorded = new Map(records.map((record) => [record.test, record]));
  const unrecorded = testFiles.filter((path) => !recorded.has(path));
  const added = new Set(changes.filter(({ kind }) => kind === "A").map(({ path }) => path));
  if (unrecorded.filter((path) => !added.has(path)).length > testFiles.length / 10) return everything("most server tests have no execution record yet");

  // Every integration test runs on what the global setup prepared.
  const setup = code.reachable(["server/test/setupIntegration.ts"], (path) => !SOURCE.test(path));
  const prepared = changes.find(({ path }) => setup.has(path));
  if (prepared) return everything(`${prepared.path} prepares every integration test`);

  const chosen = new Set(unrecorded);
  const known = testFiles.map((path) => recorded.get(path)).filter(Boolean);
  const select = (test) => { for (const record of known) if (test(record)) chosen.add(record.test); };
  // Tests, their helpers and whatever else they import by path.
  const dependents = (paths) => { for (const path of code.importing(paths)) if (TEST.test(path)) chosen.add(path); };

  // What ran while modules loaded, by any test: the first file to load a module is the only one to see it.
  const loaded = new Map();
  for (const { loaded: files } of known) {
    for (const [path, names] of Object.entries(files)) loaded.set(path, new Set([...(loaded.get(path) ?? []), ...names]));
  }
  // A module that tests only ever load while running: its own calls cannot be told from theirs.
  const early = new Set(loaded.keys());
  for (const { late, ran: calls } of known) {
    for (const path of late) if (!early.has(path)) loaded.set(path, new Set([...(loaded.get(path) ?? []), ...(calls[path] ?? [])]));
  }
  const once = (seen) => (path, name) => {
    const key = `${path} ${name ?? ""}`;
    return !seen.has(key) && Boolean(seen.add(key));
  };
  const firstRun = once(new Set()), firstValue = once(new Set());
  const ran = (path, name) => {
    if (!firstRun(path, name)) return;
    select((record) => record.ran[path] && (!name || record.ran[path].some((one) => one === name || one === `get ${name}` || one === `set ${name}`)));
  };
  /** Changed values still to follow, by module. */
  const pending = new Map();
  const value = (path, name) => {
    if (firstValue(path, name)) pending.set(path, [...(pending.get(path) ?? []), name]);
  };
  /** The statement gives something else once its module has loaded. */
  const evaluated = (path, statement) => {
    if (statement.names.length === 0) ran(path);
    for (const name of statement.names) value(path, name);
  };
  const called = (path, statement, name) => {
    ran(path, name);
    if (loaded.get(path)?.has(name)) evaluated(path, statement);
  };
  /** Everything in a module that mentions one of the names, other than what declares it. */
  const mentions = async (path, names) => {
    const any = mentioning(names);
    for (const statement of (await code.module(path)).statements) {
      const others = names.filter((name) => !statement.names.includes(name));
      if (!others.length) continue;
      const mentioned = others.length === names.length ? any : mentioning(others);
      if (mentioned.test(statement.outside)) evaluated(path, statement);
      for (const { name, text } of statement.functions) if (mentioned.test(text)) called(path, statement, name);
    }
  };

  for (const { kind, path } of changes) {
    const folder = `${posix.dirname(path)}/`;
    select(({ reads, programs }) => reads.includes(path) || programs.includes(path)
      || kind !== "M" && reads.some((read) => read === folder || read.endsWith("/**") && path.startsWith(read.slice(0, -2))));
    if (TEST.test(path)) {
      if (kind !== "D") chosen.add(path);
    } else if (!SOURCE.test(path)) {
      dependents([path]);
    }
    if (/^server\/migrations\/[^/]+\.sql$/.test(path) && kind !== "D") {
      const sql = readFileSync(join(root, path), "utf8");
      if (/\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER|VIEW|EXTENSION)\b/i.test(sql)) return everything(`${path} changes how the database works`);
      const tables = [...new Set([...sql.replace(/--.*$/gm, "").matchAll(/\b(?:(?:ALTER|CREATE|DROP)\s+TABLE|INDEX\b[^;]*?\bON)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/g)].map((match) => match[1]))];
      const named = new RegExp(`\\b(?:${tables.join("|")})\\b`);
      const seeded = new RegExp(`\\b(?:INTO|UPDATE|FROM|JOIN)\\s+"?(?:${tables.join("|")})\\b`, "i");
      if (tables.length) {
        for (const file of code.files) {
          if (!named.test(code.text(file))) continue;
          if (SOURCE.test(file)) await mentions(file, tables); else if (seeded.test(code.text(file))) dependents([file]);
        }
      }
    }
    if (DATA.test(path)) value(path, "*");
    if (!SOURCE.test(path) || kind !== "M") continue;
    const before = await code.parse(path, git("show", `${base}:${path}`)), after = await code.module(path);
    for (const { statement, outside, functions } of differences(before.statements, after.statements)) {
      if (outside) evaluated(path, statement);
      for (const name of functions) called(path, statement, name);
    }
  }

  while (pending.size) {
    const [path, names] = pending.entries().next().value;
    pending.delete(path);
    if (SOURCE.test(path)) await mentions(path, names);
    for (const importer of code.importers(path)) {
      const { imports, exports } = await code.module(importer);
      const all = names.includes("*");
      let local = imports.filter((one) => one.path === path && (all || one.name === "*" || names.includes(one.name))).map((one) => one.local);
      // Imported while running, without a name of its own: whatever contains the import may use any of it.
      const file = posix.basename(path).replace(/\.ts$/, "");
      if (![...imports, ...exports].some((one) => one.path === path)) {
        local = new RegExp(`\\bimport\\(\\s*["'\`][^"'\`]*${escaped(file)}`).test(code.text(importer)) ? [file] : [];
      }
      if (!SOURCE.test(importer)) {
        if (local.length && mentioning(local).test(await code.compiled(importer))) dependents([importer]);
        continue;
      }
      if (local.length) await mentions(importer, local);
      for (const one of exports) {
        if (one.path !== path) continue;
        if (one.name === "*") for (const name of one.as ? [one.as] : names) value(importer, name);
        else if (all || names.includes(one.name)) value(importer, one.as);
      }
    }
  }

  // The work of a child process is not recorded: it depends on all it can load.
  const sources = changes.map(({ path }) => path).filter((path) => SOURCE.test(path));
  if (sources.length) {
    const reach = new Map();
    select(({ programs }) => programs.some((program) => {
      if (!reach.has(program)) reach.set(program, code.reachable([program]));
      return sources.some((path) => reach.get(program).has(path));
    }));
  }
  const tests = [...chosen].filter((path) => existsSync(join(root, path))).sort();
  return { tests, everything: null, webBuild: tests.some((path) => code.reachable([path], (one) => !SOURCE.test(one)).has("server/test/support/webDist.ts")) };
}

const escaped = (name) => name.replace(/[$.]/g, "\\$&");
const mentioning = (names) => new RegExp(`(?<![\\w$])(?:${names.map(escaped).join("|")})(?![\\w$])`);

/** The statements that differ between two versions of a module. One that only one version has changes nothing by itself unless it acts. */
function differences(before, after) {
  const group = (statements) => {
    const groups = new Map();
    for (const statement of statements) {
      const key = statement.names.join() || `: ${statement.outside}`;
      groups.set(key, [...(groups.get(key) ?? []), statement]);
    }
    return groups;
  };
  const old = group(before), now = group(after), found = [];
  for (const key of new Set([...old.keys(), ...now.keys()])) {
    const pair = [old.get(key), now.get(key)], statement = (pair[1] ?? pair[0])[0];
    if (!pair[0] || !pair[1]) {
      if (!statement.names.length) found.push({ statement, outside: true, functions: [] });
      continue;
    }
    const [was, is] = pair.map((statements) => {
      const byName = new Map();
      for (const { name, text } of statements.flatMap((one) => one.functions)) byName.set(name, `${byName.get(name) ?? ""}\n${text}`);
      return { outside: statements.map((one) => one.outside).join("\n"), byName };
    });
    const functions = [...is.byName.keys()].filter((name) => was.byName.has(name) && was.byName.get(name) !== is.byName.get(name));
    if (was.outside !== is.outside || functions.length) found.push({ statement, outside: was.outside !== is.outside, functions });
  }
  return found;
}

/** The repository's server, its tests and the shared libraries, parsed only where asked. */
async function sourceTree(root) {
  // Vitest's own Vite, so that code is compared as the tests compile it.
  const vitest = realpathSync(join(root, "server/node_modules/vitest/package.json"));
  const { parseAst, transformWithEsbuild } = await import(pathToFileURL(createRequire(vitest).resolve("vite")).href);
  const compiler = { sourcemap: false, target: "esnext", tsconfigRaw: "{}" };
  const list = (directory) => !existsSync(join(root, directory)) ? [] : readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? (entry.name === "node_modules" ? [] : list(path)) : /\.(ts|mjs)$/.test(path) ? [path] : [];
  });
  const packages = readdirSync(join(root, "packages")).filter((name) => existsSync(join(root, "packages", name, "src")));
  const files = ["server/src", "server/test", ...packages.map((name) => `packages/${name}/src`)].flatMap(list);
  const texts = new Map(), edges = new Map(), modules = new Map();
  const text = (path) => {
    if (!texts.has(path)) texts.set(path, readFileSync(join(root, path), "utf8"));
    return texts.get(path);
  };
  const isFile = (path) => statSync(join(root, path), { throwIfNoEntry: false })?.isFile();
  const resolve = (from, specifier) => {
    const library = /^@rainver\/([^/]+)$/.exec(specifier);
    if (library) return packages.includes(library[1]) ? `packages/${library[1]}/src/index.ts` : null;
    if (!specifier.startsWith(".")) return null;
    // A built module stands for its source.
    const path = posix.join(posix.dirname(from), specifier).replace(/^(server|packages\/[^/]+)\/dist\//, "$1/src/");
    return [path, path.replace(/\.js$/, ".ts"), path.replace(/\.js$/, ".tsx"), `${path}.ts`, `${path}/index.ts`].find((one) => !one.startsWith("..") && isFile(one)) ?? null;
  };
  /** Files a module names, whether by import or as the address of a program. */
  const named = (path) => {
    if (!edges.has(path)) {
      const found = new Set();
      if (/\.(ts|tsx|mjs|js)$/.test(path) && isFile(path)) {
        for (const [, specifier] of text(path).matchAll(SPECIFIER)) {
          const target = resolve(path, specifier);
          if (target) found.add(target);
          // The folder of the built server: a program that loads modules from it by name.
          else if (/(^|\/)dist\/$/.test(specifier)) for (const one of files) if (one.startsWith("server/src/")) found.add(one);
        }
      }
      edges.set(path, found);
    }
    return edges.get(path);
  };
  const reachable = (paths, through = () => true) => {
    const seen = new Set(paths), queue = [...paths];
    while (queue.length) for (const next of named(queue.pop())) if (!seen.has(next) && through(next)) { seen.add(next); queue.push(next); }
    return seen;
  };
  let reversed;
  const importers = (path) => {
    if (!reversed) {
      reversed = new Map();
      const all = [...files, ...reachable(files.filter((one) => one.startsWith("server/test/")), (one) => !SOURCE.test(one))];
      for (const from of new Set(all)) for (const to of named(from)) reversed.set(to, (reversed.get(to) ?? new Set()).add(from));
    }
    return reversed.get(path) ?? new Set();
  };
  /** The files outside the sources that import one of these, directly or through each other. */
  const importing = (paths) => {
    const seen = new Set(paths), queue = [...paths];
    while (queue.length) for (const next of importers(queue.pop())) if (!SOURCE.test(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
    return seen;
  };
  const parse = async (path, source) => {
    const { code } = await transformWithEsbuild(source, path, compiler);
    return describe(code, parseAst(code), (specifier) => resolve(path, specifier));
  };
  const module = (path) => {
    if (!modules.has(path)) modules.set(path, parse(path, text(path)));
    return modules.get(path);
  };
  /** Without types and comments. */
  const compiled = async (path) => (await transformWithEsbuild(text(path), path, compiler)).code;
  return { files, text, module, compiled, parse, importers, importing, reachable };
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** A module as its imports, its re-exports, and its statements, each apart from the functions in it. */
function describe(code, ast, resolve) {
  const imports = [], exports = [], statements = [];
  const nameOf = (node) => node.type === "Literal" ? String(node.value) : node.type === "PrivateIdentifier" ? `#${node.name}` : node.name;
  for (const node of ast.body) {
    if (node.type === "ImportDeclaration") {
      const path = resolve(node.source.value);
      for (const one of node.specifiers) {
        imports.push({ path, local: one.local.name, name: one.type === "ImportNamespaceSpecifier" ? "*" : one.type === "ImportDefaultSpecifier" ? "default" : nameOf(one.imported) });
      }
      continue;
    }
    if (node.type === "ExportAllDeclaration") { exports.push({ path: resolve(node.source.value), name: "*", as: node.exported ? nameOf(node.exported) : null }); continue; }
    if (node.type === "ExportNamedDeclaration" && !node.declaration) {
      for (const one of node.specifiers) {
        if (node.source) exports.push({ path: resolve(node.source.value), name: nameOf(one.local), as: nameOf(one.exported) });
        // `export { local as other }`: the other name is a value made from the local one.
        else if (nameOf(one.local) !== nameOf(one.exported)) statements.push({ names: [nameOf(one.exported)], outside: nameOf(one.local), functions: [] });
      }
      continue;
    }
    const functions = [];
    // Each function's text leaves out the named functions inside it: a test can run one without the other.
    let frame = { text: "", from: node.start, inside: false };
    const cut = (part, name) => {
      frame.text += `${code.slice(frame.from, part.start)}<${name}>`;
      frame.from = part.end;
    };
    const visit = (part, name, owner) => {
      if (!part || typeof part.type !== "string") return;
      if (FUNCTIONS.has(part.type)) {
        const own = part.id?.name ?? name ?? "";
        // One without a name cannot be told from others; it runs only where the function around it ran.
        if (!own && frame.inside) { children(part); return; }
        const outer = frame;
        frame = { text: "", from: part.start, inside: true };
        children(part);
        functions.push({ name: own, text: frame.text + code.slice(frame.from, part.end) });
        frame = outer;
        cut(part, own);
        return;
      }
      if (part.type === "VariableDeclarator" && part.id.type === "Identifier") { visit(part.init, part.id.name); return; }
      if (part.type === "AssignmentExpression" && part.left.type === "Identifier") { visit(part.right, part.left.name); return; }
      if (part.type === "ClassDeclaration" || part.type === "ClassExpression") { visit(part.superClass); visit(part.body, undefined, part.id?.name ?? name ?? ""); return; }
      if (part.type === "Property" || part.type === "MethodDefinition" || part.type === "PropertyDefinition") {
        if (part.computed) visit(part.key);
        visit(part.value, part.computed ? undefined : part.kind === "constructor" ? owner : nameOf(part.key));
        return;
      }
      children(part, owner);
    };
    const children = (part, owner) => {
      for (const child of Object.values(part)) {
        for (const one of Array.isArray(child) ? child : [child]) if (one && typeof one === "object") visit(one, undefined, owner);
      }
    };
    visit(node.type === "ExportDefaultDeclaration" ? node.declaration : node, node.type === "ExportDefaultDeclaration" ? "default" : undefined);
    statements.push({ names: declared(node), outside: frame.text + code.slice(frame.from, node.end), functions });
  }
  return { imports, exports, statements };
}

function declared(node) {
  if (node.type === "ExportNamedDeclaration") return declared(node.declaration);
  if (node.type === "ExportDefaultDeclaration") return ["default", ...(node.declaration.id ? [node.declaration.id.name] : [])];
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") return [node.id.name];
  if (node.type !== "VariableDeclaration") return [];
  const names = (pattern) => !pattern ? [] : pattern.type === "Identifier" ? [pattern.name]
    : pattern.type === "ObjectPattern" ? pattern.properties.flatMap((one) => names(one.value ?? one.argument))
    : pattern.type === "ArrayPattern" ? pattern.elements.flatMap(names) : names(pattern.left ?? pattern.argument);
  return node.declarations.flatMap((one) => names(one.id));
}

/** Where a machine keeps its records, apart from every checkout. */
export const recordsIn = (home) => join(home, ".cache/rainver/test-executions");
