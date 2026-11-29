import type { Queryable } from "../routeUtils/common.js";
import { dataPackDefect, SYSTEM_DATA_PACK_RELEASES, type SystemDataPack } from "./catalog.js";

const RELEASE_FIELDS = "pack_id AS id, content_version, content_sha256, content, title, consumers";

export async function publishSystemDataPacks(
  db: Queryable, releases: readonly SystemDataPack[] = SYSTEM_DATA_PACK_RELEASES,
): Promise<void> {
  const identities = new Set<string>();
  for (const pack of releases) {
    const defect = dataPackDefect(pack);
    const identity = JSON.stringify([pack.id, pack.content_version]);
    if (defect || identities.has(identity)) throw new Error(`Invalid Data Pack release ${identity}: ${defect ?? "duplicate release"}`);
    identities.add(identity);
    await db.query(
      `INSERT INTO system_data_pack_releases (pack_id, content_version, content_sha256, content, title, consumers)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (pack_id, content_version) DO NOTHING`,
      [pack.id, pack.content_version, pack.content_sha256, pack.content, pack.title, JSON.stringify(pack.consumers)],
    );
    if (!await isPublishedDataPack(db, pack)) {
      throw new Error(`Data Pack release ${identity} is immutable; publish a new version`);
    }
  }
}

export async function isPublishedDataPack(db: Queryable, pack: SystemDataPack): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM system_data_pack_releases WHERE pack_id=$1 AND content_version=$2
      AND content_sha256=$3 AND content=$4 AND title=$5 AND consumers=$6::jsonb`,
    [pack.id, pack.content_version, pack.content_sha256, pack.content, pack.title, JSON.stringify(pack.consumers)],
  );
  return result.rows.length === 1;
}

export async function listPublishedDataPackReleases(db: Queryable): Promise<SystemDataPack[]> {
  return (await db.query<SystemDataPack>(
    `SELECT ${RELEASE_FIELDS} FROM system_data_pack_releases ORDER BY pack_id, content_version DESC`,
  )).rows;
}
