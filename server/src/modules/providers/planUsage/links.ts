import { z } from "zod";
import { API_PLAN_USAGE_LINK_VENDORS, type ApiPlanUsageCliCopy, type ApiPlanUsageProvider } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import { isInstanceAdminIn } from "../../routeUtils/access.js";
import { ScopedSettingsStore, defineScopedSetting, spaceUserSettingsScopeId } from "../../settings/scopedSettings.js";
import { lockManagedCliCopyIn, readManagedCliCopies } from "../../hosts/index.js";
import { hidden, OperationRefusal } from "../../systemActions/operations/errors.js";

/**
 * Which API plan connection a person chose as the billing source of each CLI
 * copy (Host + runtime + installation) they manage, kept per person and Space
 * in the existing scoped settings store. A link is the person's statement
 * only: it never identifies the CLI's own login, never changes dispatch,
 * native login, Host quota probes or Room admission, and confers no authority
 * — every read re-derives it against the current Host management gate, the
 * copies the Host reports and the person's own usable plan connections.
 */
const LinkSchema = z.object({
  host_id: z.string().min(1).max(36), runtime_key: z.string().min(1).max(64), installation: z.string().min(1).max(64),
  provider_id: z.string().min(1).max(36), linked_at: z.string(),
  /** The copy's lifecycle marker when linked (`host_cli_copy_generations`); another one means another copy. */
  generation: z.string().max(36).nullable().default(null),
}).strict();
const LinksSchema = z.object({ links: z.array(LinkSchema).max(200).default([]) });
type Links = z.infer<typeof LinksSchema>;
const descriptor = defineScopedSetting({
  key: "usage.cli_plan_links", scopeType: "space_user", defaults: { links: [] } as Links,
  parse: (value: unknown) => LinksSchema.parse(value),
});
type Copy = { host_id: string; runtime_key: string; installation: string };
const sameCopy = (a: Copy, b: Copy) => a.host_id === b.host_id && a.runtime_key === b.runtime_key && a.installation === b.installation;
/** The link was made on this very copy: same id and no disappearance in between. */
const linkedOn = (link: Links["links"][number], copy: Copy & { generation: string | null }) => sameCopy(link, copy) && link.generation === copy.generation;
const scopeOf = (spaceId: string, userId: string) => spaceUserSettingsScopeId(spaceId, userId);

export function linkableProvider(provider: ApiPlanUsageProvider): boolean {
  return (API_PLAN_USAGE_LINK_VENDORS as readonly string[]).includes(provider.vendor);
}

/**
 * The person's managed copies with each one's current link state. A link to
 * a connection that is no longer one of `providers` (deleted, disabled, grant
 * revoked, another vendor) reads `unavailable` with no id; a link on a copy
 * the Host no longer reports, or on a Host no longer managed, is not listed,
 * and one made before the copy last disappeared from a Host report reads
 * `unlinked` (the Host's report rotated the copy's generation).
 */
export async function readCliPlanLinksIn(db: Queryable, config: ServerConfig, spaceId: string, userId: string, providers: readonly ApiPlanUsageProvider[]): Promise<ApiPlanUsageCliCopy[]> {
  const copies = await readManagedCliCopies(db, userId, await isInstanceAdminIn(db, config, userId));
  const { value } = await new ScopedSettingsStore(db).get(descriptor, scopeOf(spaceId, userId));
  const usable = new Set(providers.filter(linkableProvider).map(provider => provider.provider_id));
  return copies.map(copy => {
    const link = value.links.find(item => linkedOn(item, copy));
    const { generation: _internal, ...out } = copy;
    if (!link) return { ...out, state: "unlinked", provider_id: null };
    return usable.has(link.provider_id) ? { ...out, state: "linked", provider_id: link.provider_id } : { ...out, state: "unavailable", provider_id: null };
  });
}

/** Serializes this person's link writes in this Space. */
async function lockLinks(db: Queryable, spaceId: string, userId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`cli-plan-links:${scopeOf(spaceId, userId)}`]);
}

/**
 * The authority of a link write, read through the operation transaction: the
 * person manages the Host (share-locked) and, for a link, the Host currently
 * reports the copy and the connection is the person's own usable plan
 * connection of a linkable vendor in this Space. Anything else is the
 * hidden 404; a usable connection of another vendor is 422.
 */
export async function assertCliPlanLinkAuthorityIn(db: Queryable, config: ServerConfig, spaceId: string, userId: string, copy: Copy, providerId: string | null, plans: (db: Queryable) => Promise<ApiPlanUsageProvider[]>): Promise<void> {
  const host = await lockManagedCliCopyIn(db, userId, await isInstanceAdminIn(db, config, userId), copy.host_id, copy.runtime_key, copy.installation);
  if (!host) throw hidden();
  if (providerId === null) return;
  if (!host.copy) throw hidden();
  const provider = (await plans(db)).find(item => item.provider_id === providerId);
  if (!provider) throw hidden();
  if (!linkableProvider(provider)) throw new OperationRefusal(422, "providers", "This plan connection cannot be linked to a CLI copy", { code: "plan_usage_link_vendor" });
}

/**
 * Replaces the copy's link, recording the copy's current generation under the
 * Host share lock; entries that no longer apply to a managed copy are dropped
 * with it (housekeeping only — reads already ignore them).
 */
export async function setCliPlanLinkIn(db: Queryable, config: ServerConfig, spaceId: string, userId: string, copy: Copy, providerId: string | null): Promise<void> {
  await withQueryableTransaction(db, async tx => {
    const admin = await isInstanceAdminIn(tx, config, userId);
    const current = (await lockManagedCliCopyIn(tx, userId, admin, copy.host_id, copy.runtime_key, copy.installation))?.copy ?? null;
    if (providerId && !current) throw hidden();
    await lockLinks(tx, spaceId, userId);
    const managed = await readManagedCliCopies(tx, userId, admin);
    await new ScopedSettingsStore(tx).update(descriptor, scopeOf(spaceId, userId), value => ({
      links: [
        ...value.links.filter(item => !sameCopy(item, copy) && managed.some(present => linkedOn(item, present))),
        ...(providerId && current ? [{ ...copy, provider_id: providerId, linked_at: new Date().toISOString(), generation: current.generation }] : []),
      ],
    }), { updatedByUserId: userId });
  });
}
