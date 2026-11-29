import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOfficialPluginPackages } from "../src/modules/plugins/packageLoader.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  delete (globalThis as Record<string, unknown>).__loaderProbe;
});

function runtime(id: string, operation: boolean): string {
  return `(globalThis.__loaderProbe ??= []).push(${JSON.stringify(id)});
export default { id: ${JSON.stringify(id)}, version: "0.1.0", activate() {}${operation ? ", operationManifest: {}" : ""} };\n`;
}

async function pkg(root: string, id: string, options: { operation?: boolean; main?: string } = {}) {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "runtime.mjs"), runtime(id, options.operation ?? true));
  await writeFile(join(dir, "plugin.json"), JSON.stringify({
    id, version: "0.1.0", kind: "official_plugin", server: { main: options.main ?? "runtime.mjs" },
  }));
  return dir;
}

async function artifactRoot() {
  const root = await mkdtemp(join(tmpdir(), "plugin-loader-"));
  dirs.push(root);
  return root;
}

const imported = () => ((globalThis as Record<string, unknown>).__loaderProbe as string[] | undefined) ?? [];

async function writeIndex(root: string, packages: string[], operationPackages?: string[]) {
  await writeFile(join(root, "packages.json"), JSON.stringify({
    packages, operation_packages: operationPackages,
  }));
}

describe("official plugin package loader admission", () => {
  it("imports only directories listed as both built packages and operation packages", async () => {
    const root = await artifactRoot();
    await pkg(root, "admitted");
    await pkg(root, "built_only");
    await pkg(root, "operation_only");
    await pkg(root, "unlisted");
    await writeIndex(root, ["admitted", "built_only"], ["admitted", "operation_only"]);

    const plugins = await loadOfficialPluginPackages(root);

    expect(plugins.map((plugin) => plugin.id)).toEqual(["admitted"]);
    expect(imported()).toEqual(["admitted"]);
  });

  it("admits nothing from an older build index that records no categories", async () => {
    const root = await artifactRoot();
    await pkg(root, "built_operation");
    await writeIndex(root, ["built_operation"]);

    expect(await loadOfficialPluginPackages(root)).toEqual([]);
    expect(imported()).toEqual([]);
  });

  it("imports nothing without a build index", async () => {
    const root = await artifactRoot();
    await pkg(root, "stray_operation");

    expect(await loadOfficialPluginPackages(root)).toEqual([]);
    expect(imported()).toEqual([]);
  });

  it("excludes an indexed runtime that does not export an operation manifest", async () => {
    const root = await artifactRoot();
    await pkg(root, "indexed", { operation: false });
    await writeIndex(root, ["indexed"], ["indexed"]);

    expect(await loadOfficialPluginPackages(root)).toEqual([]);
  });

  it("refuses a server entry outside its package, directly or through a symlink", async () => {
    const outside = await artifactRoot();
    await writeFile(join(outside, "runtime.mjs"), runtime("escaped", false));

    const relative = await artifactRoot();
    await pkg(relative, "escaped", { main: `../../${outside.split("/").pop()}/runtime.mjs` });
    await writeIndex(relative, ["escaped"], ["escaped"]);
    await expect(loadOfficialPluginPackages(relative))
      .rejects.toThrow(/escapes its package/);

    const linked = await artifactRoot();
    const dir = await pkg(linked, "escaped", { main: "linked.mjs" });
    await symlink(join(outside, "runtime.mjs"), join(dir, "linked.mjs"));
    await writeIndex(linked, ["escaped"], ["escaped"]);
    await expect(loadOfficialPluginPackages(linked))
      .rejects.toThrow(/escapes its package/);
    expect(imported()).toEqual([]);
  });

  it("refuses a manifest id that differs from its directory", async () => {
    const root = await artifactRoot();
    const dir = await pkg(root, "known");
    await writeFile(join(dir, "plugin.json"), JSON.stringify({
      id: "other", version: "0.1.0", kind: "official_plugin", server: { main: "runtime.mjs" },
    }));
    await writeIndex(root, ["known"], ["known"]);
    await expect(loadOfficialPluginPackages(root))
      .rejects.toThrow(/does not match its directory/);
    expect(imported()).toEqual([]);
  });
});
