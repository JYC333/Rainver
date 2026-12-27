import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import { posix } from "node:path";

export type Graph = Map<string, string[]>;

function parseSource(file: string, text: string) {
  return parse(text, { sourceType: "module", plugins: ["typescript"], sourceFilename: file,
    createImportExpressions: true, attachComment: false });
}

/**
 * What a file takes from each literal specifier, types included: the exported
 * names, or `*` when it gets the whole namespace (also by `import()`,
 * `require()` and `export *`), from which any export can then be read.
 * `exportAll` marks only a bare `export * from`, which keeps every name as it is.
 */
export function importedNames(file: string, text: string) {
  const found: { spec: string; names: string[]; exportAll?: true }[] = [];
  const whole = (node: Node | null | undefined) => {
    if (node?.type === "StringLiteral") found.push({ spec: node.value, names: ["*"] });
    else if (node?.type === "TemplateLiteral" && !node.expressions.length) found.push({ spec: node.quasis[0]!.value.cooked!, names: ["*"] });
  };
  const named = (name: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string }) =>
    name.type === "Identifier" ? name.name : name.value;
  traverseFast(parseSource(file, text), node => {
    switch (node.type) {
      case "ImportDeclaration":
        found.push({ spec: node.source.value, names: node.specifiers.map(s =>
          s.type === "ImportSpecifier" ? named(s.imported) : s.type === "ImportDefaultSpecifier" ? "default" : "*") });
        break;
      case "ExportNamedDeclaration":
        // Babel types `local` as an identifier, but `export { "name" as x } from` is a string.
        if (node.source) found.push({ spec: node.source.value, names: node.specifiers.map(s =>
          s.type === "ExportSpecifier" ? named(s.local as Parameters<typeof named>[0]) : "*") });
        break;
      case "ExportAllDeclaration": found.push({ spec: node.source.value, names: ["*"], exportAll: true }); break;
      case "ImportExpression": whole(node.source); break;
      case "TSImportType": {
        // `import("./a.js").B.C` takes the export `B`.
        let root = node.qualifier;
        while (root?.type === "TSQualifiedName") root = root.left;
        if (root?.type === "Identifier") found.push({ spec: node.argument.value, names: [root.name] });
        else whole(node.argument);
        break;
      }
      case "TSExternalModuleReference": whole(node.expression); break;
      case "CallExpression":
        if (node.callee.type === "Identifier" && node.callee.name === "require") whole(node.arguments[0]);
        break;
    }
  });
  return found;
}

/** Source-relative paths, including literal lazy imports and re-exports. */
export function runtimeImports(file: string, text: string): string[] {
  const imports = new Set<string>();
  function add(spec: string) {
    if (!spec.startsWith(".")) return;
    const path = posix.join(posix.dirname(file), spec.split(/[?#]/, 1)[0]!);
    imports.add(path.replace(/\.js$/, ".ts"));
  }
  const ast = parseSource(file, text);
  traverseFast(ast, node => {
    switch (node.type) {
      case "ImportDeclaration":
        if (node.importKind !== "type" && (!node.specifiers.length ||
          node.specifiers.some(s => s.type !== "ImportSpecifier" || s.importKind !== "type"))) add(node.source.value);
        break;
      case "ExportNamedDeclaration":
        if (node.source && node.exportKind !== "type" && (!node.specifiers.length ||
          node.specifiers.some(s => s.type !== "ExportSpecifier" || s.exportKind !== "type"))) add(node.source.value);
        break;
      case "ExportAllDeclaration":
        if (node.exportKind !== "type") add(node.source.value);
        break;
      case "TSImportEqualsDeclaration":
        if (node.importKind !== "type" && node.moduleReference.type === "TSExternalModuleReference")
          add(node.moduleReference.expression.value);
        break;
      case "CallExpression":
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          const spec = node.arguments[0];
          if (spec?.type !== "StringLiteral") throw new Error(file + ": use a literal module path");
          add(spec.value);
        }
        break;
      case "ImportExpression": {
        const spec = node.source;
        if (spec.type === "StringLiteral") add(spec.value);
        else if (spec.type === "TemplateLiteral" && !spec.expressions.length) add(spec.quasis[0]!.value.cooked!);
        // The official plugin loader loads an external package URL, outside server/src.
        else if (file !== "modules/plugins/packageLoader.ts" || text.slice(spec.start!, spec.end!) !== "pathToFileURL(modulePath).href")
          throw new Error(file + ": use a literal import() so its dependency can be checked");
        break;
      }
    }
  });
  return [...imports];
}

function moduleOf(file: string): string {
  const [area, name] = file.split("/");
  return area === "modules" ? name! : area!.replace(/\.ts$/, "");
}

/** Use the existing module inventory. Some HTTP ids use snake_case for camelCase folders. */
export function moduleKinds(markdown: string) {
  const kinds = new Map<string, string>();
  for (const [, id, kind] of markdown.matchAll(/^\| `(\w+)` \| (?:support-package \/ )?(kernel|product) \|/gm)) {
    kinds.set(id!.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), kind!);
  }
  if (!kinds.has("systemActions") || !kinds.has("reader")) throw new Error("Cannot read module kinds from MODULES.md");
  return kinds;
}

function direction(file: string, target: string, kinds: ReadonlyMap<string, string>) {
  if (file.startsWith("modules/") && (
    target.startsWith("composition/") || /^(server|index|gateway\/routeRegistry)\.ts$/.test(target)
  )) return "module loads server composition";
  if (!target.startsWith("modules/")) return;
  if (file.startsWith("db/") || file === "config.ts") return "shared infrastructure loads a module";
  if (!file.startsWith("modules/") || moduleOf(file) === moduleOf(target)) return;
  if (kinds.get(moduleOf(file)) === "kernel" && kinds.get(moduleOf(target)) === "product") return "kernel loads product";
  if (target.includes("/internal/") || /\/(?:routes|\w+Routes)\.ts$/.test(target)) return "peer loads internal code or routes";
}

export function analyze(graph: Graph, kinds: ReadonlyMap<string, string>) {
  const files = [...graph.keys()];
  const resolved = new Map(files.map(file => [file, graph.get(file)!.filter(t => graph.has(t))]));
  const groups = rings(files, resolved);
  const pairs = new Set<string>(), forbidden = new Set<string>();
  const cycles: [string, string][] = [];
  for (const [file, targets] of resolved) {
    for (const target of targets) {
      const edge = file + " -> " + target;
      const reason = direction(file, target, kinds);
      if (reason) forbidden.add(reason + ": " + edge);
      if (groups.get(file) !== groups.get(target)) continue;
      cycles.push([file, target]);
      if (moduleOf(file) !== moduleOf(target)) pairs.add(moduleOf(file) + " > " + moduleOf(target));
    }
  }
  return { pairs, cycles, forbidden, resolved };
}

// Find a shortest return path only for a diagnostic, never enumerate all cycles.
function cyclePath(graph: Graph, from: string, to: string) {
  const previous = new Map([[to, from]]);
  for (const current of previous.keys()) {
    if (current === from) break;
    for (const next of graph.get(current)!) if (!previous.has(next)) previous.set(next, current);
  }
  const path = [from];
  while (path.at(-1) !== to) path.push(previous.get(path.at(-1)!)!);
  return [...path, from].reverse().join(" -> ");
}

export function regressions(before: ReturnType<typeof analyze>, after: ReturnType<typeof analyze>) {
  const errors = [...after.forbidden].filter(edge => !before.forbidden.has(edge));
  for (const [from, to] of after.cycles) {
    // Every new cycle contains a new edge. Start the diagnostic at the
    // changed import, even when hundreds of existing edges now form a cycle.
    if (!before.resolved.get(from)?.includes(to)) errors.push("cycle: " + cyclePath(after.resolved, from, to));
    if (errors.length >= 10) break;
  }
  return errors;
}

/** The circle each file belongs to: files with the same answer all reach each other. */
function rings(files: readonly string[], imports: ReadonlyMap<string, string[]>): Map<string, string> {
  const importers = new Map<string, string[]>(files.map((file) => [file, []]));
  for (const [file, targets] of imports) for (const target of targets) importers.get(target)!.push(file);
  const order: string[] = [], seen = new Set<string>(), ringOf = new Map<string, string>();
  for (const start of files) {
    const path = [{ file: start, next: 0 }];
    if (seen.has(start)) continue;
    seen.add(start);
    while (path.length) {
      const here = path.at(-1)!, target = imports.get(here.file)![here.next++];
      if (target === undefined) order.push(path.pop()!.file);
      else if (!seen.has(target)) { seen.add(target); path.push({ file: target, next: 0 }); }
    }
  }
  for (const first of order.reverse()) {
    const queue = ringOf.has(first) ? [] : [first];
    while (queue.length) {
      const file = queue.pop()!;
      if (ringOf.has(file)) continue;
      ringOf.set(file, first);
      queue.push(...importers.get(file)!);
    }
  }
  return ringOf;
}
