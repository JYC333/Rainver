/**
 * Provenance + relation write helpers for the memory apply path:
 * `write_provenance_links`, `copy_provenance_to_memory`,
 * `record_memory_supersedes_relation`, `dominant_source_trust`,
 * `first_activity_id`, `merge_distinct_provenance_entries`,
 * `proposal_provenance_entry`, and `user_confirmation_entry`.
 *
 * Pure helpers are decision/derivation logic; the DB-write helpers INSERT into
 * `provenance_links` / `memory_relations` and run inside the caller's apply
 * transaction (they never commit). The memory and knowledge appliers call
 * them. No route does.
 */

import { randomUUID } from "node:crypto";
import { isProvenanceSourceType } from "../ontology/entities.js";
import type { ProvenanceEntry } from "./sourceMonitoring.js";

export const TARGET_MEMORY = "memory";

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

const SOURCE_TRUST_VALUES = new Set([
  "user_confirmed",
  "internal_system",
  "trusted_external",
  "untrusted_external",
  "agent_inferred",
]);

// Canonical source-trust ranking.
const TRUST_RANK: Record<string, number> = {
  user_confirmed: 50,
  trusted_external: 40,
  internal_system: 35,
  untrusted_external: 20,
  agent_inferred: 10,
};

/** Strongest declared trust among entries (→ `MemoryEntry.source_trust`). */
export function dominantSourceTrust(entries: readonly ProvenanceEntry[]): string | null {
  let best: string | null = null;
  let bestRank = -1;
  for (const e of entries) {
    const t = e.source_trust;
    if (typeof t !== "string" || !SOURCE_TRUST_VALUES.has(t)) continue;
    const r = TRUST_RANK[t] ?? 0;
    if (r > bestRank) {
      bestRank = r;
      best = t;
    }
  }
  return best;
}

export function firstActivityId(entries: readonly ProvenanceEntry[]): string | null {
  for (const e of entries) {
    if (e.source_type === "activity") {
      const sid = typeof e.source_id === "string" ? e.source_id.trim() : "";
      if (sid) return sid;
    }
  }
  return null;
}

export function userConfirmationEntry(
  userId: string,
  evidence?: Record<string, unknown>,
): ProvenanceEntry {
  const ev: Record<string, unknown> = { ...(evidence ?? {}) };
  if (ev.channel === undefined) ev.channel = "explicit_user_action";
  return {
    source_type: "user_confirmation",
    source_id: userId,
    source_trust: "user_confirmed",
    evidence_json: ev,
  };
}

/**
 * An importer's copy of a published memory. The entry records the importer's
 * act (as a `user_confirmation` source: the person who took the copy), but
 * taking a copy is not a confirmation of what it says. So the entry carries
 * the trust the publisher's row had, and a memory built from untrusted text
 * stays untrusted when it crosses into another Space. An unrecognized or
 * absent trust leaves the entry without one rather than defaulting upward.
 */
export function publicationImportEntry(importerUserId: string, snapshotTrust: string | null): ProvenanceEntry {
  return {
    source_type: "user_confirmation",
    source_id: importerUserId,
    ...(snapshotTrust && SOURCE_TRUST_VALUES.has(snapshotTrust) ? { source_trust: snapshotTrust } : {}),
    evidence_json: { channel: "publication_import" },
  };
}

export function proposalProvenanceEntry(
  proposalId: string,
  evidence?: Record<string, unknown>,
): ProvenanceEntry {
  return {
    source_type: "proposal",
    source_id: proposalId,
    source_trust: "internal_system",
    evidence_json: { ...(evidence ?? {}) },
  };
}

/** Stable de-dup by (source_type, source_id, source_trust). */
export function mergeDistinctProvenanceEntries(
  ...lists: ReadonlyArray<readonly ProvenanceEntry[]>
): ProvenanceEntry[] {
  const seen = new Set<string>();
  const out: ProvenanceEntry[] = [];
  for (const list of lists) {
    for (const e of list) {
      if (typeof e.source_type !== "string" || typeof e.source_id !== "string") continue;
      const tr = typeof e.source_trust === "string" ? e.source_trust : null;
      const key = `${e.source_type} ${e.source_id} ${tr ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}

/** INSERT provenance rows; returns count inserted. Does not commit. */
export async function writeProvenanceLinks(
  db: Queryable,
  input: {
    spaceId: string;
    targetType: string;
    targetId: string;
    entries: readonly ProvenanceEntry[];
  },
): Promise<number> {
  // Validation lives here, not at the call sites. A bad value is a rejected
  // write. Do not keep a private copy of the vocabulary at a caller: an
  // unrecognized value then drops provenance with no error. B12F means the
  // registry owns the closed set while the column keeps only a format constraint.
  for (const e of input.entries) {
    if (typeof e.source_id !== "string" || !isProvenanceSourceType(e.source_type)) {
      throw new Error(`Unknown provenance source type: ${String(e.source_type)}`);
    }
  }
  const valid = input.entries.filter(
    (e) => typeof e.source_type === "string" && typeof e.source_id === "string",
  );
  if (valid.length === 0) return 0;

  const cols =
    "id, space_id, target_type, target_id, source_type, source_id, source_trust, evidence_json, created_at";
  const now = new Date().toISOString();
  const groups: string[] = [];
  const params: unknown[] = [];
  for (const e of valid) {
    const base = params.length;
    groups.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, ` +
        `$${base + 6}, $${base + 7}, $${base + 8}::jsonb, $${base + 9})`,
    );
    params.push(
      randomUUID(),
      input.spaceId,
      input.targetType,
      input.targetId,
      e.source_type,
      e.source_id,
      typeof e.source_trust === "string" ? e.source_trust : null,
      e.evidence_json && typeof e.evidence_json === "object" ? JSON.stringify(e.evidence_json) : null,
      now,
    );
  }
  // A polymorphic provenance insert alone cannot conflict with a reader of
  // the target's old snapshot. Version the target tuple in the same statement
  // so a release that share-locks it either precedes this insert or retries.
  // Existing-object writers already take the root before their extension.
  const targetTable = input.targetType === TARGET_MEMORY ? "memory_entries"
    : input.targetType === "note" || input.targetType === "knowledge" ? "space_objects" : null;
  const touchTarget = targetTable
    ? `WITH target AS (
         UPDATE ${targetTable} SET updated_at=updated_at
          WHERE space_id=$${params.length + 1} AND id=$${params.length + 2}
       ) `
    : "";
  if (targetTable) params.push(input.spaceId, input.targetId);
  await db.query(`${touchTarget}INSERT INTO provenance_links (${cols}) VALUES ${groups.join(", ")}`, params);
  return valid.length;
}

interface ProvenanceLinkRow {
  source_type: string;
  source_id: string;
  source_trust: string | null;
  evidence_json: Record<string, unknown> | null;
}

/** Copy a memory's provenance rows onto a new memory id (versioning). */
export async function copyProvenanceToMemory(
  db: Queryable,
  input: { spaceId: string; fromMemoryId: string; toMemoryId: string },
): Promise<number> {
  const rows = await db.query<ProvenanceLinkRow>(
    `SELECT source_type, source_id, source_trust, evidence_json
       FROM provenance_links
      WHERE space_id = $1 AND target_type = $2 AND target_id = $3`,
    [input.spaceId, TARGET_MEMORY, input.fromMemoryId],
  );
  const entries: ProvenanceEntry[] = rows.rows.map((pl) => ({
    source_type: pl.source_type,
    source_id: pl.source_id,
    ...(pl.source_trust !== null ? { source_trust: pl.source_trust } : {}),
    ...(pl.evidence_json ? { evidence_json: { ...pl.evidence_json } } : {}),
  }));
  return writeProvenanceLinks(db, {
    spaceId: input.spaceId,
    targetType: TARGET_MEMORY,
    targetId: input.toMemoryId,
    entries,
  });
}

/** INSERT a `supersedes` memory_relations edge (new → old). Does not commit. */
export async function recordMemorySupersedesRelation(
  db: Queryable,
  // `proposalId` is null for an Agent's own bounded revision (ADR 0003 §2):
  // the version chain is the same chain whether or not a proposal produced it,
  // and a synthetic id here would be a foreign key to a proposal that never
  // existed.
  input: { spaceId: string; newMemoryId: string; oldMemoryId: string; proposalId: string | null },
): Promise<void> {
  await db.query(
    `INSERT INTO memory_relations
       (id, space_id, source_type, source_id, target_type, target_id,
        relation_type, created_from_proposal_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'supersedes', $7, $8)`,
    [
      randomUUID(),
      input.spaceId,
      TARGET_MEMORY,
      input.newMemoryId,
      TARGET_MEMORY,
      input.oldMemoryId,
      input.proposalId,
      new Date().toISOString(),
    ],
  );
}
