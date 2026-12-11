import { randomUUID } from "node:crypto";
import type { Queryable } from "../../src/modules/routeUtils/common.js";

export type SourceEgressClass = "internal_only" | "local_provider_allowed" | "external_provider_allowed";

/**
 * An active Source connection `owner` made in `spaceId`, with its own
 * connector, provider and mapping. Its consent lets the owner and `readers`
 * read it and every Agent (unless `consent` narrows it); its policy declares
 * `egress`, and its consent the matching model-egress flags.
 */
export async function seedSourceConnection(db: Queryable, input: {
  spaceId: string;
  ownerUserId: string;
  readers?: readonly string[];
  egress?: SourceEgressClass;
  consent?: Record<string, unknown>;
  name?: string;
}): Promise<string> {
  const id = randomUUID(), connector = randomUUID(), provider = randomUUID(), mapping = randomUUID();
  await db.query(
    `INSERT INTO source_connectors (id,connector_key,display_name,connector_type,ingestion_mode,status,capabilities_json,created_at,updated_at)
     VALUES ($1,$2,'Feed','external_feed','pull','active','{}'::jsonb,now(),now())`, [connector, `feed_${connector}`],
  );
  await db.query(
    `INSERT INTO source_providers (id,provider_key,display_name,provider_kind,category,status,capabilities_json,created_at,updated_at)
     VALUES ($1,$2,'Feed','generic','academic','active','{}'::jsonb,now(),now())`, [provider, `feed_${provider}`],
  );
  await db.query(
    `INSERT INTO source_provider_connectors (id,provider_id,connector_id,status,priority,capabilities_json,created_at,updated_at)
     VALUES ($1,$2,$3,'active',0,'{}'::jsonb,now(),now())`, [mapping, provider, connector],
  );
  await setSourceConnectionPolicy(db, id, input, { insert: mapping });
  return id;
}

/** Rewrites a connection's consent and egress policy, as its owner's consent update does. */
export async function setSourceConnectionPolicy(db: Queryable, id: string, input: {
  spaceId: string;
  ownerUserId: string;
  readers?: readonly string[];
  egress?: SourceEgressClass;
  consent?: Record<string, unknown>;
  name?: string;
}, options: { insert?: string } = {}): Promise<void> {
  const egress = input.egress ?? "external_provider_allowed";
  const consent = JSON.stringify({
    schema_version: 1, owner_user_id: input.ownerUserId, allowed_reader_user_ids: [...input.readers ?? []],
    allowed_agent_ids: [], allow_space_admins: false,
    allow_local_provider_egress: egress !== "internal_only", allow_external_model_egress: egress === "external_provider_allowed",
    ...input.consent,
  });
  const policy = JSON.stringify({ schema_version: 1, source_egress_class: egress });
  if (options.insert) {
    await db.query(
      `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'active','reference_only','normal',$6::jsonb,$7::jsonb,'{}'::jsonb,now(),now())`,
      [id, input.spaceId, options.insert, input.ownerUserId, input.name ?? "Feed", consent, policy],
    );
    return;
  }
  await db.query(
    "UPDATE source_connections SET consent_json=$3::jsonb, policy_json=$4::jsonb, updated_at=now() WHERE id=$1 AND space_id=$2",
    [id, input.spaceId, consent, policy],
  );
}
