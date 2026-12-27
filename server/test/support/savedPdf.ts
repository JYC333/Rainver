import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Queryable } from "../../src/modules/routeUtils/common.js";
import { simplePdfBytes } from "../fixtures/simplePdf.js";

/** A PDF captured now as the item's current original, with no text of it: what an archive leaves behind. Its ACL is the item's. */
export async function savePdfVersion(db: Queryable, artifactRoot: string, item: string, text: string): Promise<{ snapshot: string; artifact: string }> {
  const artifact = randomUUID(), snapshot = randomUUID(), path = `pdf/${artifact}.pdf`, bytes = Buffer.from(simplePdfBytes(text));
  await mkdir(dirname(join(artifactRoot, path)), { recursive: true });
  await writeFile(join(artifactRoot, path), bytes);
  await db.query(`INSERT INTO artifacts(id,space_id,artifact_type,title,storage_path,mime_type,exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,access_level,owner_user_id,trust_level,project_id)
    SELECT $1::varchar,space_id,'source_raw_snapshot','Saved PDF',$3::varchar,'application/pdf',false,'["pdf"]','pdf',false,now(),now(),visibility,access_level,owner_user_id,'medium',project_id FROM source_items WHERE id=$2`, [artifact, item, path]);
  await db.query(`INSERT INTO source_snapshots(id,space_id,project_id,source_item_id,connection_id,snapshot_type,artifact_id,content_hash,source_uri,capture_method,trust_level,metadata_json,captured_at,created_at,updated_at,owner_user_id,visibility,access_level)
    SELECT $1::varchar,space_id,project_id,id,connection_id,'raw',$3::varchar,$4::varchar,source_uri,'snapshot','normal',jsonb_build_object('fetched_url',source_uri),clock_timestamp(),now(),now(),owner_user_id,visibility,access_level FROM source_items WHERE id=$2`,
  [snapshot, item, artifact, createHash("sha256").update(bytes).digest("hex")]);
  await db.query("UPDATE source_items SET raw_artifact_id=$2 WHERE id=$1", [item, artifact]);
  return { snapshot, artifact };
}
