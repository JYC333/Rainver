import { describe, it, expect } from "vitest";
import { importedNames } from "./support/importGraph.js";
import { listTsFiles } from "./support/sourceFiles.js";
import { readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const srcDir = join(import.meta.dirname, "..", "src");
const officialPluginsDir = join(import.meta.dirname, "..", "..", "plugins", "official");

/**
 * Bare module specifiers the server is allowed to import. Relative imports
 * (`./`, `../`), `node:` builtins, and `@rainver/protocol` are allowed.
 * Anything else (frontend, ORM packages, migration tooling, sandbox/deployer
 * internals, local-host) must not appear.
 */
const ALLOWED_BARE = new Set(["fastify", "fast-xml-parser", "undici", "yaml", "zod", "@rainver/protocol", "@rainver/folder-read", "@rainver/outbound-guard"]);

/**
 * Packages allowed only from a specific file or directory. `pg` is the raw DB
 * driver (deliberately not an ORM) and must stay confined to the `src/db/`
 * data-access layer (pool, transaction helper, migration runner) so database
 * access cannot spread into feature modules without showing up here. A value
 * ending in `.ts` matches that exact file; a directory value matches any file
 * beneath it.
 */
const ALLOWED_BARE_BY_FILE = new Map<string, string | string[]>([
  ["yjs", join("src", "modules", "knowledge", "offlineBody.ts")],
  ["htmlparser2", join("src", "modules", "sources", "contentParsing.ts")],
  ["fflate", [join("src", "modules", "archives", "zip.ts"), join("src", "modules", "archives", "noteZip.ts")]],
  ["yauzl", join("src", "modules", "archives", "noteZip.ts")],
  ["pg", join("src", "db")],
  ["@earendil-works/pi-ai", join("src", "modules", "providers", "invocation", "piAiChat.ts")],
  ["unpdf", [join("src", "modules", "sources", "pdfExtract.ts"), join("src", "modules", "files", "pdfProcess.ts")]],
  // Drawing a PDF page happens only in the limited process of its own.
  ["@napi-rs/canvas", join("src", "modules", "files", "pdfProcess.ts")],
  // The shared Reader document tree and Markdown converter: used by the
  // Sources reading writer/extractor that produces Reader documents. Confined
  // there so a second Markdown or Reader-tree implementation cannot grow. The
  // Reader takes from it how a quote and the order of annotations in a PDF read,
  // and the one form of a page's text that a stored quote is proven against.
  ["@rainver/reader-document", [join("src", "modules", "sources", "contentParsing.ts"),
    // Notes share identity and authored node semantics with the browser. Work Docs export those same nodes.
    ...["noteMarkdownFormat", "noteMarkdownReader", "noteMarkdownExport", "noteBodyIndex", "noteMetadata", "noteBlockIds", "noteBlockReferences", "noteBlockBacklinks", "noteDocument", "noteAtomEdit", "noteParagraph", "noteListMerge", "myNoteGraph", "noteBodyValidation", "offlineBody", "noteRevisionService", "noteWriter"].map(file => join("src", "modules", "knowledge", file + ".ts")),
    join("src", "modules", "projectWorkDocs", "documents.ts"),
    join("src", "modules", "reader", "pdfAnchor.ts"), join("src", "modules", "reader", "fileAnnotations.ts"), join("src", "modules", "reader", "quoteProof.ts")]],
  // ADR 0016: the only WebSocket endpoint in the server, the hosts
  // hello/heartbeat channel — confined here so a second module cannot grow
  // its own ad hoc realtime transport.
  ["@fastify/websocket", join("src", "modules", "hosts", "routes.ts")],
  // Multipart parsing is installed once in the gateway shell; route modules
  // consume the shared parser rather than registering their own plugin.
  ["@fastify/multipart", join("src", "gateway", "appShell.ts")],
  // The official ACP SDK — confined to the one module that owns the
  // protocol lifecycle so a second hand-rolled implementation cannot grow
  // elsewhere. See REUSE_AND_DEPENDENCY_POLICY.md's canonical mechanism row.
  ["@agentclientprotocol/sdk", join("src", "modules", "runs", "cliConversationProtocol.ts")],
  // drizzle-orm is schema-declaration only (server/src/db/schema/), never a
  // query layer — repositories keep writing hand-written SQL through `pg`.
  // See .agent/architecture/DATABASE_AND_TRANSACTIONS.md, "Schema Authoring".
  ["drizzle-orm", join("src", "db", "schema")],
  // Cron expression parsing and next-run computation — confined to the one
  // ScheduleSpec engine (automations/schedule.ts is the configuration façade
  // over it) so no second hand-rolled cron/DST implementation grows elsewhere.
  // See REUSE_AND_DEPENDENCY_POLICY.md's canonical mechanism row.
  ["cron-parser", join("src", "modules", "scheduler", "scheduleSpec.ts")],
  // What a stored file is comes from its bytes, decided in one place.
  ["file-type", join("src", "modules", "files", "contentTypes.ts")],
  // Byte ranges are answered by `serveFile` alone.
  ["range-parser", join("src", "modules", "files", "serving.ts")],
  ["shell-quote", join("src", "modules", "runs", "verification", "commandArgv.ts")],
  // Argon2id is the password policy implementation and must not spread into
  // unrelated server modules.
  ["@node-rs/argon2", join("src", "modules", "auth")],
  // Better Auth composition and its Rainver-specific PostgreSQL adapter are
  // the only runtime auth integration points; no other server module may
  // import the authentication framework.
  ["better-auth", [join("src", "modules", "auth"), join("src", "db", "betterAuthPgAdapter.ts")]],
]);

/** Substrings that must never appear in any import specifier. */
const FORBIDDEN_SUBSTRINGS = [
  "../apps/web", // frontend app
  "../../apps/web",
  "../sandbox/", // first-level sandbox subsystem internals
  "../../sandbox/",
  "../deployer", // first-level deployer subsystem internals
  "../../deployer",
  "../ops", // compose/env/script tree
  "../../ops",
  "apps/web/src",
  "sandbox/",
  "deployer/",
  "ops/compose",
  "local-host",
  "src-tauri",
  "alembic",
  "migrations",
  "sqlalchemy",
  "psycopg",
  "knex",
  "typeorm",
];

const importRe = /\b(?:from|import)\s+["']([^"']+)["']/g;
/**
 * `import("pkg")` and the inline type form `typeof import("pkg")`. Both are
 * invisible to `importRe`, which requires whitespace before the quote, and
 * lazily loaded packages such as `@earendil-works/pi-ai` appear in
 * `src` in no other form. Do not omit the pattern. The file-scoped allowances
 * below cannot fire for them at all, and a boundary violation lands with every
 * assertion green.
 */
const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']/g;

function importSpecifiers(text: string): string[] {
  return [
    ...[...text.matchAll(importRe)].map((match) => match[1]),
    ...[...text.matchAll(dynamicImportRe)].map((match) => match[1]),
  ];
}

describe("server import boundaries", () => {
  it("imports only approved runtime packages, node: builtins and relative modules", () => {
    const offenders: string[] = [];
    for (const file of listTsFiles(srcDir)) {
      const text = readFileSync(file, "utf8");
      for (const spec of importSpecifiers(text)) {
        for (const bad of FORBIDDEN_SUBSTRINGS) {
          if (spec.includes(bad)) offenders.push(`${file}: ${spec} (forbidden: ${bad})`);
        }
        if (spec.startsWith(".")) continue;
        if (spec.startsWith("node:")) continue;
        const pkg = spec.startsWith("@")
          ? spec.split("/").slice(0, 2).join("/")
          : spec.split("/")[0];
        const scopedAllowance = ALLOWED_BARE_BY_FILE.get(pkg);
        if (scopedAllowance) {
          // `.ts` value → exact file; directory value → any file beneath it.
          const allowedPaths = Array.isArray(scopedAllowance) ? scopedAllowance : [scopedAllowance];
          const allowed = allowedPaths.some((path) => path.endsWith(".ts")
            ? file.endsWith(path)
            : file.includes(path + sep));
          if (!allowed) {
            offenders.push(`${file}: ${spec} (allowed only from ${scopedAllowance})`);
          }
          continue;
        }
        if (!ALLOWED_BARE.has(pkg)) offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders, `unexpected imports:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("plugin files do not import from server modules", () => {
    const pluginsDir = join(srcDir, "plugins");
    const offenders: string[] = [];
    for (const file of listTsFiles(pluginsDir)) {
      const text = readFileSync(file, "utf8");
      for (const spec of importSpecifiers(text)) {
        // Relative imports that traverse into src/modules/ are forbidden from src/plugins/
        if (spec.startsWith(".") && spec.includes("/modules/")) {
          offenders.push(`${file}: ${spec} (plugins must not import server modules)`);
        }
      }
    }
    expect(offenders, `plugin → server-module violations:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("official plugin package files do not import server internals", () => {
    const offenders: string[] = [];
    for (const file of listTsFiles(officialPluginsDir)) {
      const text = readFileSync(file, "utf8");
      for (const spec of importSpecifiers(text)) {
        if (
          spec.includes("server/src/") ||
          spec.includes("apps/web/src/") ||
          spec.includes("/modules/")
        ) {
          offenders.push(`${file}: ${spec} (official plugin packages must use host ports)`);
        }
      }
    }
    expect(offenders, `official plugin package violations:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("asks a connection what state it is in, and never by a SAVEPOINT that may fail", () => {
    // `queryableState` reads it without SQL. A failed probe is an ERROR in the database's log on every call.
    // A savepoint is taken as a statement of its own, `await db.query("SAVEPOINT …")`, whose failure is the caller's.
    // Sent any other way, or in a `try` that holds nothing else, its failure can be made an answer. These take it so
    // after reading the state, or are the transaction port itself; look at the use before adding to them.
    const reviewed = new Set(["db/operationTransaction.ts", "modules/access/workFailureRouting.ts", "modules/access/workRuns.ts",
      "modules/informationCenter/library/intake.ts", "modules/routeUtils/common.ts"]);
    const quote = "[\"'`]", taken = `await\\s+[\\w.]+\\(\\s*${quote}SAVEPOINT [^"'\`]*${quote}\\s*,?\\s*\\)`;
    const probes = (source: string) => {
      const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
      const alone = [...code.matchAll(new RegExp(`try\\s*\\{\\s*(?:return\\s+|[\\w\\s]+=\\s*)?${taken}[^;}]*;?[^;}]*;?\\s*\\}\\s*catch`, "g"))].map(found => found[0]);
      const plain = [...code.matchAll(new RegExp(`${taken}(?!\\s*[.?])`, "g"))].length;
      const all = code.match(new RegExp(`${quote}\\s*SAVEPOINT\\b`, "gi"))?.length ?? 0;
      return [...alone, ...code.match(/25P01/g) ?? [], ...Array.from({ length: all - plain }, () => "SAVEPOINT not taken by a statement of its own")];
    };
    for (const probe of [
      'const inside = await db.query("SAVEPOINT a").then(() => true, () => false);',
      'const inside = db.query(`SAVEPOINT ${name}`)\n  .catch(() => null);',
      'try {\n  await tx.query("SAVEPOINT a");\n} catch { return false; }',
      'try {\n  // Is there one?\n  await tx.query(\'SAVEPOINT a\'); inside = true;\n} catch { inside = false; }',
      'const sql = "SAVEPOINT a";\nawait db.query(sql).catch(() => undefined);',
      'const [taken] = await Promise.allSettled([db.query("savepoint a")]);',
      'if (error.code !== "25P01") throw error;',
    ]) expect(probes(probe), probe).not.toEqual([]);
    for (const step of [
      'await db.query("SAVEPOINT a");\ntry { await step(); } catch { await db.query("ROLLBACK TO SAVEPOINT a"); }',
      'try {\n  if (contained) await this.db.query(`SAVEPOINT ${name}`);\n  await step();\n  await more();\n} catch (error) { log(error); }',
      '// A "SAVEPOINT that fails" is described here.\n/** `SAVEPOINT` too. */',
    ]) expect(probes(step), step).toEqual([]);
    const found = listTsFiles(srcDir).flatMap(file => {
      const path = file.slice(srcDir.length + 1), source = readFileSync(file, "utf8"), there = probes(source);
      if (!reviewed.has(path)) return there.map(probe => `${path}: ${probe}`);
      return there.length && (path.startsWith("db/") || source.includes("queryableState(")) ? [] : [`${path}: need not be named here any more`];
    });
    expect(found).toEqual([]);
  });

  it("does not reference web or subsystem internals anywhere in src", () => {
    const dataReferenceAllowlist = new Set([
      // This is the fixed HOME path inside the dedicated one-shot Docker
      // image, not a repository subsystem import or host path.
      join(srcDir, "modules", "runs", "localCliExecution.ts"),
    ]);
    const offenders: string[] = [];
    for (const file of listTsFiles(srcDir)) {
      if (dataReferenceAllowlist.has(file)) continue;
      const text = readFileSync(file, "utf8");
      for (const bad of [
        "../apps/web",
        "../../apps/web",
        "apps/web/src",
        "../sandbox/",
        "../../sandbox/",
        "../deployer",
        "../../deployer",
        "deployer/",
        "local-host",
      ]) {
        if (text.includes(bad)) offenders.push(`${file}: contains "${bad}"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reaches stored files only through the files module's own doors", () => {
    const filesDir = join(srcDir, "modules", "files") + sep;
    // The facade, what the composition roots register, and the type check, which loads nothing else: `sources` uses it
    // below the access predicates, where the facade would close an import cycle, as for the SQL those predicates ask.
    const doors = new Set(["index", "operations", "verification", "contentTypes", "shownSql", "noteUses"].map((name) => join(filesDir, `${name}.ts`)));
    // The only code that reads an object: `serveFile`, which asks for an `AuthorizedFileUse`, and the hash check.
    const readers = new Set([join(filesDir, "serving.ts"), join(filesDir, "verification.ts")]);
    const schema = join(srcDir, "db", "schema", "files.ts");
    const schemaDir = join(srcDir, "db", "schema") + sep, schemaFile = (name: string) => join(schemaDir, `${name}.ts`);
    // Built by the schema's assembly and exported by its index. An Artifact and a Reader annotation have a foreign key
    // to a version, so their files take a reference to it.
    const assembly = schemaFile("coreSchemaTables"), schemaIndex = schemaFile("index");
    const referrers = new Set([schemaFile("artifacts"), schemaFile("sources")]);
    // The use of a file also has a foreign key to a Note, so it is declared after the assembly's tables and takes `files` from it.
    const uses = schemaFile("fileUses");
    const declared = [...[schema, uses].map((file) => readFileSync(file, "utf8")).join("\n").matchAll(/^\s*(?:export )?const (\w+) = pgTable\(\s*"([^"]+)"/gm)];
    const names = declared.map((match) => match[1]!).join("|"), tables = declared.map((match) => match[2]!);
    expect(tables).toHaveLength(8);
    const writes = new RegExp(
      `\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|MERGE\\s+INTO|TRUNCATE(?:\\s+TABLE)?(?:\\s+(?:ONLY\\s+)?[\\w".]+\\s*,)*)\\s+(?:ONLY\\s+)?`
      + `(?:"?public"?\\s*\\.\\s*)?"?(?:${tables.join("|")})"?(?![\\w.])`, "i");
    const drizzleWrites = new RegExp(`\\.(?:insert|update|delete)\\(\\s*(?:\\w+\\.)?(?:${names})\\s*\\)`);
    // Both publish the tables beside many others, so what a file takes from them decides. The whole namespace includes
    // the tables of files. Only the index passes the assembly on, by a bare `export *`: a table it
    // renamed would not be recognised where it is taken from the index.
    const publishers = new Set([assembly, uses, schemaIndex]), taken = new Set(["*", ...declared.map((match) => match[1]!)]);
    const tableRef = new RegExp(`\\bTableRef<\\s*["'\`](?:${tables.join("|")})["'\`]`);
    const takesTables = (file: string, text: string) => (tableRef.test(text) && !referrers.has(file))
      // Every path to a publisher names it or, for the index, its directory, unless the file is in that directory.
      || ((file.startsWith(schemaDir) || /coreSchemaTables|fileUses|schema/.test(text)) && importedNames(file, text).some(({ spec, names: from, exportAll }) => {
        const target = resolve(dirname(file), spec.split(/[?#]/, 1)[0]!).replace(/\.js$/, ".ts");
        return spec.startsWith(".") && publishers.has(target) && !(file === schemaIndex && target !== schemaIndex && exportAll)
          && from.some((name) => taken.has(name));
      }));
    const module = join(srcDir, "modules", "reader", "example.ts"), peer = schemaFile("example");
    for (const path of ["../../db/schema/coreSchemaTables.js", "../../db/schema/index.js"]) {
      for (const text of [
        `const { fileVersions } = await import("${path}");`, `const load = () => import(\`${path}\`);`,
        `import * as tables from '${path}';`, `import {\n  agents,\n  fileVersions as versions,\n} from "${path}";`,
        `export * from "${path}";`, `export * as tables from "${path}";`, `export { fileVersions as versions } from "${path}";`,
        `import tables = require("${path}");`, `const tables = require("${path}");`, `type Tables = typeof import("${path}");`,
        `type Versions = typeof import("${path}").fileVersions;`, `type Row = import("${path}").fileVersions.$inferSelect;`,
      ]) expect(takesTables(module, text), text).toBe(true);
      for (const text of [
        `import { agents, projects as fileVersions } from "${path}";`, `export { agents, projects } from "${path}";`,
        `type Agents = typeof import("${path}").agents;`, `type Row = import("${path}").agents.fileVersions;`,
        `// await import("${path}")\nimport { agents } from "${path}";`,
      ]) expect(takesTables(module, text), text).toBe(false);
    }
    expect(takesTables(peer, 'import { fileVersions } from "./index.js";')).toBe(true);
    expect(takesTables(module, 'import { fileUses } from "../../db/schema/fileUses.js";')).toBe(true);
    expect(takesTables(schemaIndex, 'export * from "./fileUses.js";')).toBe(false);
    expect(takesTables(schemaIndex, 'export { fileUses as used } from "./fileUses.js";')).toBe(true);
    expect(takesTables(peer, 'export * from "./coreSchemaTables.js";')).toBe(true);
    expect(takesTables(schemaIndex, 'export * from "./coreSchemaTables.js";')).toBe(false);
    for (const text of [
      'export { fileVersions as versionAlias } from "./coreSchemaTables.js";', 'export { fileVersions } from "./coreSchemaTables.js";',
      'export * as tables from "./coreSchemaTables.js";', 'import * as tables from "./coreSchemaTables.js";',
      'import { fileVersions } from "./coreSchemaTables.js";\nexport const versionAlias = fileVersions;',
      'export const { fileVersions: versionAlias } = await import("./coreSchemaTables.js");',
    ]) {
      expect(takesTables(schemaIndex, text), text).toBe(true);
      expect(takesTables(schemaIndex, `export * from "./coreSchemaTables.js";\n${text}`), text).toBe(true);
    }
    expect(takesTables(module, 'const files = await import("../files/index.js"); // schema')).toBe(false);
    for (const quote of ['"', "'"]) {
      const reference = `fileVersions: TableRef<${quote}file_versions${quote}, "id">;`;
      expect(takesTables(peer, reference)).toBe(true);
      expect(takesTables(schemaFile("artifacts"), reference)).toBe(false);
      expect(takesTables(peer, `agents: TableRef<${quote}agents${quote}, "id">;`)).toBe(false);
    }
    expect(writes.test("TRUNCATE ONLY jobs, ONLY public.file_ingests")).toBe(true);
    const offenders: string[] = [];
    for (const file of [...listTsFiles(srcDir), ...listTsFiles(officialPluginsDir)]) {
      const text = readFileSync(file, "utf8");
      const inside = file.startsWith(filesDir);
      if (/\.openRange\(/.test(text) && !readers.has(file)) offenders.push(`${file}: reads an object`);
      if (inside) continue;
      if (writes.test(text) || drizzleWrites.test(text)) offenders.push(`${file}: writes a table of files`);
      for (const spec of importSpecifiers(text)) {
        const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
        if (spec.startsWith(".") && target.startsWith(filesDir) && !doors.has(target)) offenders.push(`${file}: ${spec}`);
        if (target === schema && file !== assembly) offenders.push(`${file}: imports the tables of files`);
      }
      if (file !== uses && takesTables(file, text)) offenders.push(`${file}: takes a table of files`);
    }
    expect(offenders).toEqual([]);
    expect(readFileSync(join(filesDir, "index.ts"), "utf8")).not.toMatch(/store\/|serveOwnUpload/);
  });

  it("lets only the Reader ask which Source items and versions belong to a file, because those answers check no access", () => {
    const filesDir = join(srcDir, "modules", "files") + sep, readerDir = join(srcDir, "modules", "reader") + sep;
    const asking = listTsFiles(srcDir).filter((file) => !file.startsWith(filesDir) && /\b(?:documentKeys|versionsShown|documentFileSql|newestVersionSql)\b/.test(readFileSync(file, "utf8")));
    expect(asking.filter((file) => !file.startsWith(readerDir))).toEqual([]);
  });

  it("names every file that could meet an annotation of a PDF, so that a new one says what it does with it", () => {
    const module = (file: string) => file.slice(join(srcDir, "modules").length + 1).split(sep).join("/");
    const sources = listTsFiles(join(srcDir, "modules")).map((file) => ({ file: module(file), text: readFileSync(file, "utf8") }));
    const matching = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();
    // Outside the Reader: definition only, Source items only, without lineage and so withheld, and refused by name.
    expect(matching(/\breader_annotations\b|\breaderAnnotations\b/).filter((file) => !file.startsWith("reader/"))).toEqual([
      "agents/directContentRootRead.ts", "ontology/entities.ts", "projectResearch/repository.ts", "retrieval/objectLineageRead.ts",
    ]);
    expect(matching(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+reader_(?:annotations|comments|comment_threads|positions|document_notes)\b/).filter((file) => !file.startsWith("reader/"))).toEqual([]);
    // Calls whose content type is not written out. `contentDecisionFromDb` and `contentOwnerFromDb` ask the guard themselves.
    const groups = {
      "decides or changes access, and asks the guard": [
        "access/contentPolicyGuards.ts", "access/contentRowAccess.ts", "contentAccess/demotion.ts", "contentAccess/service.ts", "projectWork/taskLinks.ts",
      ],
      "can meet the type and gives no content of it": [
        "access/contentAccessInheritance.ts", "access/contentAccessRegistry.ts", "access/contentAccessSql.ts", "agents/personalAccountRead.ts", "askSpace/requestResult.ts",
        "contentAccess/audit.ts", "contentAccess/demotionReleaseClosure.ts", "crossSpaceRetrieval/egressNotificationPointers.ts", "proposals/egressReviewApplier.ts",
        "publications/service.ts", "retrieval/contextReportRead.ts", "runtimeContext/deliveryReadLocks.ts", "usage/attribution.ts",
      ],
      "takes the type from a closed set": [
        "agentAttention/repository.ts", "agents/directContentRootRead.ts", "contentAccess/sharedForGood.ts", "inquiry/problemReferences.ts", "knowledge/claimEvidenceAccess.ts", "knowledge/proposalAuthority.ts",
        "memory/memoryAudience.ts", "plugins/referenceAccess.ts", "projects/repository.ts", "reader/documentAccess.ts", "reader/readingRecords.ts", "reader/repository.ts", "reader/sourceVersions.ts",
        "runtimeContext/retrievalProjects.ts", "sources/pdfOriginals.ts", "sources/postProcessing/repository.ts", "sources/retainedOriginals.ts",
        "sources/retrievalReleaseLocks.ts",
      ],
    };
    expect(matching(/\b(?:contentResourceDefinition|contentReadSql|contentFullReadSql|contentReferenceReadSql|contentOwnerFilterSql|contentOwnerOnlySql)\(\s*(?!["'`\s)])/)).toEqual(Object.values(groups).flat().sort());
  });

  it("removes stored objects in one place only, which holds the backup lock", () => {
    const filesDir = join(srcDir, "modules", "files") + sep, storeDir = join(filesDir, "store") + sep;
    // Any use of a member `remove`: called, handed on, taken by name or destructured. Not the name of an operation.
    const removes = /\.\s*remove\b(?!["'`])|\[\s*["'`]remove["'`]\s*\]|[{,]\s*remove\s*[,:=}]/;
    for (const text of ["store.remove(key)", "fileObjectStore(config)\n  .remove(key)", "store?.remove(key)", "keys.map(store.remove)", 'store["remove"](key)', "const { remove } = store", "{ stat, remove: drop } = store", "const { remove = drop } = store"]) {
      expect(removes.test(text), text).toBe(true);
    }
    expect(removes.test('definitions.get("file.use.remove")!')).toBe(false);
    // Other modules cannot reach the store (above), unless they are handed one.
    const offenders = listTsFiles(srcDir).filter((file) => {
      const text = readFileSync(file, "utf8");
      return (file.startsWith(filesDir) || /ObjectStore\b/.test(text)) && !file.startsWith(storeDir) && removes.test(text);
    });
    expect(offenders).toEqual([join(filesDir, "removals.ts")]);
    // And there only the turn that holds the lock reaches the store's; the rest of the file asks the turn.
    const text = readFileSync(offenders[0]!, "utf8"), turn = /^async function removing\([\s\S]*?^}$/m.exec(text)![0];
    expect(turn.match(new RegExp(removes, "g"))).toHaveLength(1);
    expect(turn).toContain("await fileObjectStore(config).remove(key);");
    expect(text.replace(turn, "").replaceAll("await turn.remove({", "")).not.toMatch(removes);
    // No file goes past the store either.
    const deletes = /\b(?:unlink|rm|rmdir)(?:Sync)?\b/;
    expect(listTsFiles(filesDir).filter((file) => !file.startsWith(storeDir) && deletes.test(readFileSync(file, "utf8")))).toEqual([]);
  });
});
