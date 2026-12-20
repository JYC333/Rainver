/**
 * `library.link.save` (`.agent/modules/library.md`, "Saving links from a conversation"): the person's own Web
 * personal Assistant saves a link the person wrote in their current message to that person's private Reading
 * library, through the existing manual-URL writer, and queues the existing body fetch.
 *
 * - The item is always the person's own personal original in the Assistant's Space (`project_id` NULL, private,
 *   owned by them, deduplicated per owner), so two people saving the same address never meet and a Project slot
 *   is never claimed. Nothing is shared and no access is widened; this tool has no share parameter.
 * - A named Project adds only a private link (`source_item_private_project_links`) that the person alone sees in
 *   that Project's Reading. The Project must be in this Space and readable by the person; a Project of another
 *   Space the person reads is refused with `library_project_other_space` (no copy anywhere), any other id is 404.
 * - Admission: the personal Assistant turn of `turn.ts`; the link (and any title) must be in the person's current
 *   message, so the model cannot fetch an address of its own choosing; a Run context holding sensitive reads or
 *   another owner's restricted material is refused (`library_link_restricted_context`).
 * - Every check — write, receipt and replay — reads the person's own access without Space-admin oversight, and the
 *   Space's own model egress setting (`sourceVerdict`): with it off nothing is saved and no receipt is released.
 * - Only a link the person saved by hand counts (`manualLinkClause`): their personal slot for the address taken by an
 *   item of a Source subscription is refused (`library_link_other_source`), never reported as saved or retried.
 * - The fetch is the Sources extraction job, through the outbound guard; page text never reaches this tool.
 */
import type { LibraryLinkSaveInput, LibraryLinkSaveOutput, OperationActor, RegisteredSystemActionDefinition } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../../config.js";
import { assertProjectReadableLocked, canReadProject } from "../../projects/access.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { hasSensitivePluginRead, holdsRestrictedOrdinarySource, readRunContextTaint } from "../../runs/contextTaint.js";
import type { RunRecord } from "../../runs/repository.js";
import { hidden, OperationRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { PgSourcesRepository } from "../repository.js";
import { SourceObjectRefusal } from "../sourceObjectErrors.js";
import { SourceRetentionRefusal } from "../sourceConsent.js";
import { normalizeUrl } from "../sourceRepositoryMappers.js";
import { sourceVerdict } from "../../agents/personalModelSources.js";
import { linkContent, linkReaderPath, loadManualLink } from "./linkState.js";
import { assertLibraryLinkWriter, libraryLinkReader, messageHasLink, messageHasText } from "./turn.js";

const ACTION = "library.link.save";
type Normalized = { url: string; title: string | null; project_id: string | null; fetch_content: boolean };

const person = (actor: OperationActor) => ({ spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! });
const refuse = (code: string, message: string, status: 409 | 422 = 409) => new OperationRefusal(status, "sources", message, { code });

/** The Space's own model egress is off: nothing of the Library reaches this model, so nothing is saved through it. */
export const egressOff = () => refuse("library_link_withheld", "This Space's settings do not let its Library reach the Assistant's model, so nothing was saved. Do not retry; tell the person they can save it in the app.");
/** The address is in the person's Library from a Source subscription, not as a link they saved here. */
export const otherSource = () => refuse("library_link_other_source", "This address is already in the person's Library from a Source subscription, not as a link they saved here, so nothing was saved or changed. Do not retry or save it again; tell them to open it from their Library.");

function normalized(raw: unknown): Normalized {
  const input = raw as LibraryLinkSaveInput;
  return { url: input.url, title: input.title ?? null, project_id: input.project_id ?? null, fetch_content: input.fetch_content ?? true };
}

/** A named Project the person may privately link to: in this Space and readable by them. */
async function assertLinkableProject(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<void> {
  if (await canReadProject(db, spaceId, projectId, userId)) return;
  // A Project of another Space the person reads: say plainly that only this Space's Projects are reached.
  const elsewhere = (await db.query<{ space_id: string }>(
    `SELECT p.space_id FROM projects p JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=$2 AND m.status='active'
      WHERE p.id=$1 AND p.space_id<>$3 AND p.deleted_at IS NULL`, [projectId, userId, spaceId],
  )).rows[0];
  if (elsewhere && await canReadProject(db, elsewhere.space_id, projectId, userId)) {
    throw refuse("library_project_other_space", "That Project is in another Space. Links saved here reach only Projects of this personal Assistant's Space; nothing was saved. Offer to save it to the person's own Library without the Project.");
  }
  throw hidden();
}

export function libraryLinkRegistrations(config: ServerConfig, definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return [{
    definition: definitions.get(ACTION)!,
    successStatus: output => (output as LibraryLinkSaveOutput | null)?.outcome === "created" ? 201 : 200,
    async resolve(_db, raw, actor) {
      if (actor.principal.kind !== "agent" || !actor.on_behalf_of_user_id) throw hidden();
      const input = normalized(raw);
      return {
        authority: `library_link:${actor.space_id}:${actor.on_behalf_of_user_id}`,
        targets: { space_id: actor.space_id, project_id: input.project_id },
        resourceType: "space", resourceId: actor.space_id,
      };
    },
    // The stored input stays schema-shaped (absent, not null); `normalized` fills defaults per step.
    normalizeInput: raw => {
      const n = normalized(raw);
      return { url: n.url, fetch_content: n.fetch_content, ...(n.title ? { title: n.title } : {}), ...(n.project_id ? { project_id: n.project_id } : {}) };
    },
    // The named Project before the core pins person and Run (Project → person → Run). Refuses nothing.
    async lockBeforeActor(db, raw, actor) {
      const projectId = normalized(raw).project_id, userId = actor.on_behalf_of_user_id;
      if (actor.principal.kind !== "agent" || !projectId || !userId) return;
      if (!await canReadProject(db, actor.space_id, projectId, userId)) return;
      await assertProjectReadableLocked(db, actor.space_id, projectId, userId).catch((error: unknown) => {
        if (!(error instanceof HttpError)) throw error;
      });
    },
    async authorize(db, raw, actor) {
      const input = normalized(raw);
      const turn = await assertLibraryLinkWriter(db, actor);
      if (!messageHasLink(turn.message, input.url)) {
        throw refuse("library_link_not_in_message", "Only a link the person wrote in their current message can be saved. Ask them to send the link.", 422);
      }
      if (input.title && !messageHasText(turn.message, input.title)) {
        throw refuse("library_title_not_in_message", "Pass a title only when the person wrote it in their current message; otherwise leave title out.", 422);
      }
      const taint = await readRunContextTaint(db, actor.space_id, actor.run_id!, { forShare: true });
      if (hasSensitivePluginRead(taint) || holdsRestrictedOrdinarySource(taint, turn.person)) {
        throw refuse("library_link_restricted_context", "This conversation has read sensitive or other people's material, so saving links is refused here. Ask the person to save it in a new personal Assistant conversation.");
      }
      if ((await sourceVerdict(db, turn.person, actor.space_id, actor.space_id, false)).verdict) throw egressOff();
      if (input.project_id) await assertLinkableProject(db, actor.space_id, input.project_id, turn.person);
    },
    async execute(db, raw, actor): Promise<LibraryLinkSaveOutput> {
      const input = normalized(raw);
      const identity = person(actor);
      const repo = new PgSourcesRepository(db, config);
      const canonical = normalizeUrl(input.url);
      // The person's own personal slot for this address (normalized or as written, as status matches it), whatever its
      // state or origin: one that is not their own readable hand-saved link is never reported as saved (the slot is
      // unique per owner, so a second copy cannot be created either).
      const slot = (await db.query<{ id: string }>(
        `SELECT id FROM source_items WHERE space_id=$1 AND deleted_at IS NULL AND project_id IS NULL AND owner_user_id=$2
          AND (canonical_uri=$3 OR source_uri=$3 OR source_uri=$4) ORDER BY created_at, id LIMIT 1`,
        [identity.spaceId, identity.userId, canonical, input.url],
      )).rows[0]?.id ?? null;
      let itemId = slot;
      if (!slot) {
        itemId = (await repo.createManualUrl(identity, {
          url: input.url, ...(input.title ? { title: input.title } : {}), project_id: null, visibility: "private",
        })).id;
      }
      let row = await loadManualLink(db, identity.spaceId, identity.userId, itemId!);
      if (!row) {
        const manual = (await db.query<{ manual: boolean }>(
          `SELECT connection_id IS NULL AND metadata_json->>'created_by'='manual_url' AS manual FROM source_items WHERE space_id=$1 AND id=$2`,
          [identity.spaceId, itemId],
        )).rows[0]?.manual === true;
        if (!manual) throw otherSource();
        throw refuse("library_link_unavailable", "This link is already in the person's Library as an item they can no longer open, so it was not saved again. Tell them plainly; nothing else changed. Do not retry.");
      }
      const outcome: LibraryLinkSaveOutput["outcome"] = slot ? "existing" : "created";
      let project: LibraryLinkSaveOutput["project"] = null;
      if (input.project_id) {
        const inserted = await db.query(
          `INSERT INTO source_item_private_project_links (id,space_id,project_id,source_item_id,user_id,created_at)
           VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (space_id,user_id,source_item_id,project_id) DO NOTHING RETURNING id`,
          [randomUUID(), identity.spaceId, input.project_id, row.id, identity.userId],
        );
        project = { project_id: input.project_id, outcome: inserted.rowCount ? "linked" : "already_linked", reader_path: linkReaderPath(row, input.project_id) };
      }
      let requested = false, refused: string | null = null;
      const current = await linkContent(db, row);
      if (input.fetch_content && (row.content_state === "metadata_only" || row.content_state === "extraction_failed") && current.status !== "fetching") {
        try {
          await repo.itemAction(identity, row.id, { action: "queue_content" });
          requested = true;
        } catch (error) {
          // The item's own Source may forbid retaining text: keep the link, say why.
          if (!(error instanceof SourceRetentionRefusal)) throw error;
          refused = "retention_policy";
        }
        row = (await loadManualLink(db, identity.spaceId, identity.userId, row.id))!;
      }
      const content = await linkContent(db, row);
      return {
        source_item_id: row.id, space_id: row.space_id, access: row.visibility === "private" ? "only_me" : "space_members", outcome, project,
        content: { status: content.status, requested, reason: refused ?? content.reason },
        reader_path: linkReaderPath(row, null),
      };
    },
    // A receipt or its replay is released only to the same person's personal Assistant, while the item is still
    // their own readable Library item and any linked Project is still one they read — never by oversight.
    async authorizeResult(db, raw, actor) {
      const output = raw as LibraryLinkSaveOutput;
      const { spaceId, userId } = person(actor);
      if (output.space_id !== spaceId || actor.principal.kind !== "agent" || !actor.run_id) throw hidden();
      const run = (await db.query<RunRecord>("SELECT * FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, spaceId])).rows[0];
      if (!run || await libraryLinkReader(db, run) !== userId) throw hidden();
      if ((await sourceVerdict(db, userId, spaceId, spaceId, false)).verdict) throw hidden();
      if (!await loadManualLink(db, spaceId, userId, output.source_item_id)) throw hidden();
      if (output.project && !await canReadProject(db, spaceId, output.project.project_id, userId)) throw hidden();
    },
    classifyError(error) {
      if (error instanceof SourceObjectRefusal) return refuse("library_link_unavailable", error.message, error.statusCode === 422 ? 422 : 409);
      if (error instanceof SourceRetentionRefusal) return refuse("retention_policy", error.message);
      if (error instanceof HttpError && error.statusCode === 404) return hidden();
      return undefined;
    },
  }];
}
