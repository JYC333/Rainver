import { join } from "node:path";
import { listManifestDirs, parseManifest } from "../catalog/service.js";
import { optionalString } from "../routeUtils/common.js";

export async function readRoleDefinition(catalogRoot: string, key: string) {
  const doc = await parseManifest(join(catalogRoot, "agent_roles", key, "role.yaml"));
  const systemPrompt = optionalString(doc?.system_prompt);
  if (doc?.key !== key || !systemPrompt) throw new Error(`Invalid Agent Role definition: ${key}`);
  return { doc, systemPrompt };
}

export async function listRoleDefinitions(catalogRoot: string) {
  const { dirs } = await listManifestDirs(join(catalogRoot, "agent_roles"), "role.yaml");
  const definitions = await Promise.all(dirs.map(async ({ dirName }) => {
    try {
      return await readRoleDefinition(catalogRoot, dirName);
    } catch {
      return null;
    }
  }));
  return definitions.filter((entry) => entry !== null);
}
