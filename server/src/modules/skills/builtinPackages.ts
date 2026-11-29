import { createHash } from "node:crypto";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import type { Queryable } from "../routeUtils/common.js";
import { prepareSkillPackageFiles } from "./skillImporter.js";
import { loadSkillPackageContent } from "./skillPackageContent.js";
import { insertSkillPackageSnapshot } from "./repository.js";
import { PHD_OPPORTUNITY_DISCOVERY_SKILL } from "./builtin/phdOpportunityDiscovery.js";

export interface BuiltinSkillPackage {
  key: string;
  version: string;
  /**
   * Catalog Role keys whose Agents receive this package as a Role system
   * Skill when their AgentVersion declares it (`runtimeContext/roleSystemResources.ts`).
   * Empty or absent: the package is reachable only through library bindings.
   */
  agent_roles?: readonly string[];
  /** General-purpose system Skill, available for autonomous configuration in any Space. */
  autonomous?: boolean;
  files: ReadonlyArray<{ path: string; content_base64: string }>;
}

// One entry per key: the current shipped release. Earlier releases keep their
// rows and binding pins; the sample used by tests lives in test/support.
export const BUILTIN_SKILL_PACKAGES: readonly BuiltinSkillPackage[] = [PHD_OPPORTUNITY_DISCOVERY_SKILL];

/**
 * The current shipped release of `key` that a Role system Skill declaration
 * may reach from an Agent created from `roleKey`, or null.
 */
export function roleSystemSkillPackage(
  key: string, roleKey: string | null | undefined, packages: readonly BuiltinSkillPackage[] = BUILTIN_SKILL_PACKAGES,
): BuiltinSkillPackage | null {
  const pkg = packages.find(entry => entry.key === key);
  if (!pkg) return null;
  if (pkg.agent_roles?.length) return roleKey && pkg.agent_roles.includes(roleKey) ? pkg : null;
  return pkg.autonomous ? pkg : null;
}

/**
 * Builtin keys whose packages are Role-internal: shipped for Agent Roles
 * (`agent_roles`) and reached only through a Role system Skill declaration.
 * Every stored release of such a key — the current one and earlier rows kept
 * for provenance — is withheld from explicit use: binding proposals and their
 * apply refuse to enable it, the binding resolver ignores an existing binding
 * (so the selector, turn admission and selected-Skill delivery never see it),
 * and the Skill library marks it. A key that stops being Role-internal must
 * stay listed here with `agent_roles` while rows of its Role releases remain.
 * Evaluated at call time, not import time (module cycle with the repository).
 */
export function roleInternalSkillKeys(packages: readonly BuiltinSkillPackage[] = BUILTIN_SKILL_PACKAGES): string[] {
  return packages.filter(pkg => pkg.agent_roles?.length).map(pkg => pkg.key);
}

/**
 * SQL condition that the package `packageIdSql` of Space `spaceSql` is a
 * Role-internal builtin, any release; `keysSql` binds `roleInternalSkillKeys()`
 * as `varchar[]`. Only server seeding writes `builtin` sources.
 */
export function roleInternalSkillPackageSql(spaceSql: string, packageIdSql: string, keysSql: string): string {
  return `EXISTS (SELECT 1 FROM skill_packages role_pkg
    JOIN skill_sources role_src ON role_src.id=role_pkg.source_id AND role_src.space_id=role_pkg.space_id
    WHERE role_pkg.space_id=${spaceSql} AND role_pkg.id=${packageIdSql}
      AND role_src.source_type='builtin' AND role_src.metadata_json->>'builtin_key' = ANY(${keysSql}))`;
}

/** Whether one stored package is a Role-internal builtin (`roleInternalSkillKeys`), any release. */
export async function isRoleInternalSkillPackage(db: Queryable, spaceId: string, packageId: string): Promise<boolean> {
  const keys = roleInternalSkillKeys();
  if (!keys.length) return false;
  return (await db.query<{ internal: boolean }>(`SELECT ${roleInternalSkillPackageSql("$1", "$2", "$3::varchar[]")} AS internal`,
    [spaceId, packageId, keys])).rows[0]?.internal === true;
}

/** Startup sync; retain the existing per-Space package/binding FK boundary. */
export async function syncBuiltinSkillPackages(
  pool: Pool, packages: readonly BuiltinSkillPackage[] = BUILTIN_SKILL_PACKAGES,
  log: { error(error: unknown, message: string): void } = console,
): Promise<void> {
  if (!packages.length) return;
  const spaces = (await pool.query<{ id: string }>("SELECT id FROM spaces ORDER BY id")).rows;
  for (const space of spaces) {
    for (const pkg of packages) {
      try {
        await withTransaction(pool, db => seedBuiltinSkillPackages(db, space.id, [pkg]));
      } catch (error) {
        log.error(error, `[seeds] builtin Skill sync failed: space=${space.id} package=${pkg.key} version=${pkg.version}`);
      }
    }
  }
}

/** Caller owns the transaction, including when bootstrapping a new Space. Never binds. */
export async function seedBuiltinSkillPackages(
  db: Queryable, spaceId: string, packages: readonly BuiltinSkillPackage[] = BUILTIN_SKILL_PACKAGES,
): Promise<void> {
  for (const pkg of packages) {
    if (!pkg.key.trim() || !pkg.version.trim() || pkg.version.length > 64) {
      throw new Error("Builtin Skill requires a key and a release version (at most 64 characters)");
    }
    const preview = prepareSkillPackageFiles({ files: [...pkg.files], source_type: "builtin",
      source_metadata: { builtin_key: pkg.key, release_version: pkg.version } });
    if (preview.normalized_skill.version !== pkg.version) throw new Error("Builtin Skill release version must match SKILL.md");
    const packageId = builtinSkillPackageId(spaceId, pkg);
    const sourceId = builtinId("source", spaceId, pkg);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`builtin-skill:${packageId}`]);
    const existing = (await db.query<{ package_hash: string }>(
      "SELECT manifest_json->>'package_hash' AS package_hash FROM skill_packages WHERE id=$1 AND space_id=$2",
      [packageId, spaceId],
    )).rows[0];
    if (existing) {
      if (existing.package_hash !== preview.package_hash) throw new Error("Builtin Skill version is immutable; publish a new version for changed bytes");
      await loadSkillPackageContent(db, spaceId, packageId, false);
      continue;
    }
    await insertSkillPackageSnapshot({ db, spaceId, userId: null, sourceId, packageId,
      status: "reviewed", preview });
  }
}

/** The Space's immutable package row for one shipped release. */
export function builtinSkillPackageId(spaceId: string, pkg: BuiltinSkillPackage): string {
  return builtinId("package", spaceId, pkg);
}

function builtinId(kind: "source" | "package", spaceId: string, pkg: BuiltinSkillPackage): string {
  const hash = createHash("sha256").update(JSON.stringify(["builtin-skill", kind, spaceId, pkg.key, pkg.version])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
