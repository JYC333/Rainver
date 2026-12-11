import type { ServerConfig } from "../../config.js";
import { optionalString, type Queryable } from "../routeUtils/common.js";
import { pluginOfAgentRole } from "../plugins/agentRoleAdmission.js";
import { dependencyIds } from "../plugins/operationEnablement.js";
import { operationPackageFacts } from "../plugins/operationRegistry.js";
import { listRoleDefinitions } from "./catalog.js";
import { pluginOffersRoles, projectOffersPluginRoles } from "./specs.js";

/**
 * How a read names an Agent role (`catalog_agent_role`). A catalog Role is named by its key: the server's on-disk
 * definition, served to every member. A plugin's Role exists for the reader only through a Project
 * (`specs.ts`, `listSpecs`: the Project read and active, the plugin enabled and, for a Project-bound package, bound
 * there), so it is named by its key and that Project (`<key>@<project id>`): the notice, the ledger and every
 * continuation judge it by that Project's offer, never by the key alone.
 */
export function pluginRolePointerId(key: string, projectId: string): string {
  return `${key}@${projectId}`;
}

/** The key, plugin and Project a plugin Role's pointer names, or null when it names none (a catalog Role's bare key). */
export function parsePluginRolePointerId(id: string): { key: string; pluginId: string; projectId: string } | null {
  const at = id.lastIndexOf("@");
  if (at <= 0 || at === id.length - 1) return null;
  const key = id.slice(0, at), projectId = id.slice(at + 1), pluginId = pluginOfAgentRole(key);
  return pluginId ? { key, pluginId, projectId } : null;
}

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * The reader's hold now on each plugin Role a read delivered through a Project (`pluginRolePointerId`), for the
 * release and every continuation (`personalSourceRelease`, `ownRootGrants`): `full` only while that Project still
 * offers the Role by the same judgement the Role library and the members' notice make (`listSpecs`): the running
 * server's catalog defines the Role (not internal), the reader reads the Project and it is active
 * (`projectOffersPluginRoles`), and this server runs the plugin, enabled for the reader at the installed runtime
 * version and operation contract with every dependency, bound to the Project when its package requires it
 * (`pluginOffersRoles`). Without the server's configuration (`config`) none of that can be judged, so nothing is held.
 * The generation is the runtime package this server composes for the plugin and each dependency (its admission
 * identity) and every row that offer read: the installs of the plugin and its dependencies, their enablements for
 * this Space and reader by `access_revision` (migration 0048: a disable and re-enable within one millisecond is a new
 * generation), the Project's binding with its `bound_at`, and the Project's own status — so a runtime package replaced,
 * a reinstall, a disable and re-enable or an unbind and rebind is not continued, while a change to anything else (the
 * plugin's settings, the Project's name, another plugin) is. The Project's readability and status are judged again
 * each time: an archived Project or a reader no longer reading it refuses; the Role is the server catalog's text, not
 * the Project's content, so a Project restored (which keeps no revision) offers it again.
 * With `lock`, those rows are held `FOR SHARE` in the binding writers' order (`projectBindings.ts`: installs, then
 * enablements, then the Project's authority rows — the Project, the reader's Space and Project memberships — then the
 * binding), every Role's at once, so an unbind, a disable or a membership change either commits first and is seen,
 * or waits. A pointer that names no plugin Role is not held.
 */
export async function pluginRoleRootGrants(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean, config?: ServerConfig,
): Promise<Map<string, { level: "full" | "summary"; generation: string }>> {
  const held = new Map<string, { level: "full" | "summary"; generation: string }>();
  const roles = sortedUnique(ids).flatMap(id => {
    const role = parsePluginRolePointerId(id);
    return role ? [{ id, ...role }] : [];
  });
  if (!roles.length) return held;
  const packages = (pluginId: string) => config ? dependencyIds(pluginId, config) : [pluginId];
  const plugins = sortedUnique(roles.flatMap(role => packages(role.pluginId)));
  const projects = sortedUnique(roles.map(role => role.projectId));
  if (lock) {
    await db.query("SELECT id FROM plugin_installs WHERE plugin_id=ANY($1::text[]) ORDER BY plugin_id, id FOR SHARE", [plugins]);
    await db.query(
      "SELECT id FROM official_plugin_enablements WHERE plugin_id=ANY($1::text[]) AND (space_id=$2 OR user_id=$3) ORDER BY plugin_id, id FOR SHARE",
      [plugins, spaceId, userId]);
    for (const project of projects) {
      await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR SHARE", [project, spaceId]);
      await db.query("SELECT id FROM space_memberships WHERE space_id=$1 AND user_id=$2 FOR SHARE", [spaceId, userId]);
      await db.query("SELECT id FROM project_members WHERE space_id=$1 AND project_id=$2 AND user_id=$3 FOR SHARE", [spaceId, project, userId]);
    }
    await db.query(
      `SELECT id FROM official_plugin_project_bindings WHERE space_id=$1 AND (plugin_id, project_id) IN (SELECT * FROM unnest($2::text[], $3::text[]))
        ORDER BY plugin_id, project_id FOR SHARE`,
      [spaceId, roles.map(role => role.pluginId), roles.map(role => role.projectId)]);
  }
  const defined = config ? new Set((await listRoleDefinitions(config.catalogRoot))
    .filter(({ doc }) => optionalString(doc.visibility) !== "system_internal").map(({ doc }) => String(doc.key))) : new Set<string>();
  const projectOffers = new Map<string, boolean>();
  for (const role of roles) {
    const viewer = { db, spaceId, userId, projectId: role.projectId };
    let offered = !!config && defined.has(role.key);
    if (offered) {
      if (!projectOffers.has(role.projectId)) projectOffers.set(role.projectId, await projectOffersPluginRoles(viewer, role.projectId));
      offered = projectOffers.get(role.projectId)! && await pluginOffersRoles(config!, viewer, role.pluginId, role.projectId);
    }
    const { rows: [row] } = await db.query<{ generation: string }>(
      `SELECT
         COALESCE((SELECT string_agg(i.plugin_id||':'||i.id||':'||i.status||':'||i.lifecycle_state||':'||i.installed_version
                                     ||':'||i.installed_at::text||':'||md5(i.manifest_json::text), ',' ORDER BY i.plugin_id, i.id)
                     FROM plugin_installs i WHERE i.plugin_id=ANY($4::text[])), '-')
         || '|' || COALESCE((SELECT string_agg(e.plugin_id||':'||e.id||':'||e.enabled::text||':'||e.access_revision::text, ',' ORDER BY e.plugin_id, e.id)
                     FROM official_plugin_enablements e WHERE e.plugin_id=ANY($4::text[]) AND (e.space_id=$1 OR e.user_id=$3)), '-')
         || '|' || COALESCE((SELECT b.status||':'||COALESCE(b.bound_at::text, '-')
                     FROM official_plugin_project_bindings b WHERE b.plugin_id=$5 AND b.space_id=$1 AND b.project_id=$2), '-')
         || '|' || COALESCE((SELECT p.status||':'||(p.deleted_at IS NULL)::text FROM projects p WHERE p.id=$2 AND p.space_id=$1), '-')
         AS generation`, [spaceId, role.projectId, userId, packages(role.pluginId), role.pluginId]);
    // The runtime package this server composes for the plugin and each dependency (its admission identity): a
    // package replaced under an unchanged install row is a new generation, not the one the Role was released under.
    const runtime = packages(role.pluginId).map(id => `${id}:${operationPackageFacts(config, id)?.identity ?? "-"}`).join(",");
    held.set(role.id, { level: offered ? "full" : "summary", generation: `${runtime}|${row!.generation}` });
  }
  return held;
}
