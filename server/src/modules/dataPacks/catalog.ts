import { createHash } from "node:crypto";
import { PHD_OPPORTUNITY_SOURCES } from "./packs/phdOpportunitySources.js";

/**
 * A system Data Pack: read-only reference data Rainver maintains and ships.
 *
 * - `id` is the stable identifier a Role references; it never changes.
 * - `content_version` is the pack's own release, independent of any Role or
 *   Skill release. Changing `content` requires a new `content_version` and
 *   its `content_sha256`; a pack whose content does not match its declared
 *   hash is never delivered (`systemDataPack`).
 * - `consumers` is the controlled-reference allowlist: the catalog Role keys
 *   whose Agents may receive the pack. An empty list permits general-purpose use.
 *
 * Packs carry no instructions, grant no tools, network or credentials, and are
 * never written by a person or an Agent. They reach a Run only as a Runtime
 * Context reference item (`runtimeContext/roleSystemResources.ts`), whose
 * source ref records the exact version delivered.
 */
export interface SystemDataPack {
  id: string;
  title: string;
  content_version: string;
  content_sha256: string;
  consumers: readonly string[];
  /** Markdown, reference data only. */
  content: string;
}

// Keep published files and their original hashes in the release history.
export const SYSTEM_DATA_PACK_RELEASES: readonly SystemDataPack[] = [PHD_OPPORTUNITY_SOURCES];
const CURRENT_RELEASES = new Map([["phd_opportunity_sources", "1"]]);

export const SYSTEM_DATA_PACKS = SYSTEM_DATA_PACK_RELEASES.filter(
  pack => CURRENT_RELEASES.get(pack.id) === pack.content_version,
);

export function dataPackApplies(pack: SystemDataPack, roleKey: string | null | undefined): boolean {
  return !pack.consumers.length || (roleKey != null && pack.consumers.includes(roleKey));
}

const PACK_ID = /^[a-z][a-z0-9_]{2,63}$/;
const CONTENT_VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

export function dataPackContentSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Why a shipped pack is not deliverable, or null when it is. */
export function dataPackDefect(pack: SystemDataPack): string | null {
  if (!PACK_ID.test(pack.id)) return "invalid id";
  if (!CONTENT_VERSION.test(pack.content_version)) return "invalid content_version";
  if (!pack.title.trim() || !pack.content.trim()) return "empty title or content";
  if (dataPackContentSha256(pack.content) !== pack.content_sha256) return "content does not match content_sha256";
  return null;
}

/**
 * The deliverable pack `id` for an Agent created from `roleKey`, or null when
 * it is not shipped, not valid, or does not admit that Role.
 */
export function systemDataPack(id: string, roleKey: string | null | undefined,
  packs: readonly SystemDataPack[] = SYSTEM_DATA_PACKS): SystemDataPack | null {
  const pack = packs.find(entry => entry.id === id);
  if (!pack || dataPackDefect(pack) || !dataPackApplies(pack, roleKey)) return null;
  return pack;
}

/** The version a Delivery records: content release plus the content hash. */
export function dataPackDeliveryVersion(pack: SystemDataPack): string {
  return `${pack.content_version}+sha256:${pack.content_sha256}`;
}

/** The reference text delivered to the model; the heading names id and version for citation. */
export function renderDataPack(pack: SystemDataPack): string {
  return [
    `[Rainver Data Pack: ${pack.id} @ ${pack.content_version}]`,
    `${pack.title}. Read-only reference data maintained by Rainver. Verify claims against their original sources. Cite it as`
      + ` "Rainver Data Pack ${pack.id} @ ${pack.content_version}".`,
    "",
    pack.content.trim(),
  ].join("\n");
}

/** The `system_data_pack` source ref version of a declared pack that is not deliverable this turn. */
export const UNAVAILABLE_DATA_PACK_VERSION = "unavailable";

/**
 * The per-turn reference for a pack the resumed vendor session already holds
 * at exactly this version: the turn records which version it relies on
 * without sending the content again.
 */
export function renderHeldDataPack(pack: SystemDataPack): string {
  return `[Rainver Data Pack: ${pack.id} @ ${pack.content_version} — unchanged]\n`
    + `The block "[Rainver Data Pack: ${pack.id} @ ${pack.content_version}]" earlier in this session is still the current version; use it for this turn.`;
}

/**
 * The per-turn notice for a declared pack that is not deliverable now
 * (withdrawn, failed its hash, or no longer admitting the Role), so a resumed
 * session does not keep relying on a copy delivered in an earlier turn.
 */
export function renderUnavailableDataPack(id: string): string {
  return `[Rainver Data Pack: ${id} unavailable]\n`
    + `The Rainver Data Pack ${id} is not available for this turn. Do not use any copy of it from earlier in this session; follow your missing-pack instructions.`;
}
