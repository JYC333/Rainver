/**
 * What a drafting Agent does before it asks for a Gmail card about an existing task (ADR 0039 §3): it reads the
 * person's tasks of that kind in this Project and, when the request is about the one that exists, names it by id. These
 * wrappers do exactly that for tests written against one task per mailbox, Project and kind: with exactly one live task
 * of the kind (and no explicit `digest_id` or `create_new`), its id is passed; otherwise the input is passed unchanged,
 * so the server's own new / ambiguous answer applies. Tests of several tasks call the raw drafting functions.
 */
import type { GmailApplicationUpdatesProposeInput, GmailDigestProposeInput, GmailSetupProposeInput } from "@rainver/protocol";
import type { Queryable } from "../../src/modules/routeUtils/common.js";
import { proposeGmailApplicationUpdates } from "../../src/modules/sources/gmail/gmailApplicationUpdates.js";
import { proposeGmailDigest } from "../../src/modules/sources/gmail/gmailDigestProposal.js";
import { proposeGmailSetup } from "../../src/modules/sources/gmail/gmailSetupProposal.js";

type Kind = "daily" | "rule" | "application";

/** The one task of `kind` in force (or waiting for its owner) of the Run's person, mailbox and Project, if exactly one. */
export async function onlyLiveGmailTask(db: Queryable, runId: string, kind: Kind): Promise<string | undefined> {
  const rows = (await db.query<{ id: string }>(
    `SELECT d.id FROM runs r JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
       JOIN gmail_digests d ON d.space_id=r.space_id AND d.owner_user_id=r.instructed_by_user_id AND d.project_id=s.project_id
       JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE r.id=$1 AND d.kind=$2 AND d.status<>'ended'
        AND (d.last_error_code='gmail_digest_reconfirm_required' OR EXISTS (SELECT 1 FROM plugin_data_grants g WHERE g.id=d.grant_id AND g.status='active'
          AND g.connection_generation=c.generation AND c.status='active' AND c.agent_read_enabled))`, [runId, kind])).rows;
  return rows.length === 1 ? rows[0]!.id : undefined;
}

async function named<T extends { digest_id?: string; create_new?: true }>(db: Queryable, runId: string, kind: Kind, input: T): Promise<T> {
  if (input.digest_id || input.create_new) return input;
  const id = await onlyLiveGmailTask(db, runId, kind);
  return id ? { ...input, digest_id: id } : input;
}

export const proposeApplicationCardFor: typeof proposeGmailApplicationUpdates = async (db, config, runId, spaceId, input, key, options) =>
  proposeGmailApplicationUpdates(db, config, runId, spaceId, await named(db, runId, "application", input as GmailApplicationUpdatesProposeInput), key, options);

export const proposeDigestCardFor: typeof proposeGmailDigest = async (db, runId, spaceId, input, key, options) =>
  proposeGmailDigest(db, runId, spaceId, await named(db, runId, input.kind, input as GmailDigestProposeInput), key, options);

export const proposeSetupCardFor: typeof proposeGmailSetup = async (db, config, runId, spaceId, input, key) => {
  const value: GmailSetupProposeInput = { ...input };
  if (value.daily_digest) value.daily_digest = await named(db, runId, "daily", value.daily_digest);
  if (value.rule_digest) {
    const rule = await named(db, runId, "rule", value.rule_digest === true ? {} : value.rule_digest);
    value.rule_digest = rule.digest_id || rule.create_new ? rule : true;
  }
  if (value.application_updates) value.application_updates = await named(db, runId, "application", value.application_updates);
  return proposeGmailSetup(db, config, runId, spaceId, value, key);
};
