/**
 * Thread references — content a person picks from one conversation and copies
 * into another.
 *
 * A reference is **content, not a pointer**. It is resolved once, at the
 * moment a person attaches it, and lands in the target thread as a message
 * carrying its provenance. It never re-reads its source afterwards
 * (ADR 0018; `.agent/modules/rooms.md` §Thread References), which keeps a single
 * act of disclosure from becoming an ongoing one and keeps the agent's
 * knowledge inside a thread the same for everyone who speaks in it.
 *
 * What may be picked, and at what grain:
 *
 * - `thread` — another Room conversation, carried as its summary *as it stands
 *   now*. A whole thread is otherwise far past any turn's budget.
 * - `messages` — specific messages from another conversation, any set, not
 *   only a tail.
 * - `imported_session` — an imported CLI session, referenced for on-demand original-history reads.
 * - `imported_records` — specific records from one.
 *
 * The two grains may be combined in a single attach.
 */

import { z } from "zod";
import { IdSchema } from "./common.js";

export const THREAD_REFERENCE_SOURCE_KINDS = [
  "thread",
  "messages",
  "imported_session",
  "imported_records",
  // One highlight of a briefing (`id` the briefing, `highlight` its index), copied with its evidence.
  "briefing_highlight",
] as const;
export const ThreadReferenceSourceKindSchema = z.enum(THREAD_REFERENCE_SOURCE_KINDS);
export type ThreadReferenceSourceKind = z.infer<typeof ThreadReferenceSourceKindSchema>;

/**
 * One pick. `id` names the conversation or imported session it comes from;
 * `item_ids` names the messages or records when the grain is specific ones.
 */
export const ThreadReferencePickSchema = z.object({
  kind: ThreadReferenceSourceKindSchema,
  id: IdSchema,
  item_ids: z.array(IdSchema).max(200).optional(),
  /** `briefing_highlight` only: the highlight's index in its version. */
  highlight: z.number().int().nonnegative().max(32).optional(),
}).strict();
export type ThreadReferencePick = z.infer<typeof ThreadReferencePickSchema>;

export const AttachThreadReferencesRequestSchema = z.object({
  references: z.array(ThreadReferencePickSchema).min(1).max(20),
  /**
   * Required when the pick's audience is narrower than the target's. The
   * server refuses without it and says who would gain access, rather than
   * copying quietly across a boundary somebody chose
   * (ADR 0013, ADR 0018 decision 3).
   *
   * Prefer echoing back the `gains_access_user_ids` the refusal named: a
   * roster can grow between the refusal and the confirmation, and a bare
   * `true` would then consent to people the person was never shown.
   */
  confirm_disclosure: z.union([z.boolean(), z.array(IdSchema)]).optional(),
}).strict();
export type AttachThreadReferencesRequest = z.infer<typeof AttachThreadReferencesRequestSchema>;

/** The 409 raised when a whole source has no summary to carry. */
export const ThreadReferenceSummaryUnavailableSchema = z.object({
  code: z.literal("reference_summary_unavailable"),
  detail: z.string().trim().min(1),
}).strict();
export type ThreadReferenceSummaryUnavailable = z.infer<typeof ThreadReferenceSummaryUnavailableSchema>;

/**
 * The 409 a cross-audience attach is refused with. `gains_access_user_ids`
 * names who is being let in. A confirmation that cannot name them is not
 * informed consent.
 */
export const ThreadReferenceDisclosureRequiredSchema = z.object({
  code: z.literal("reference_disclosure_confirmation_required"),
  detail: z.string().trim().min(1),
  gains_access_user_ids: z.array(IdSchema),
}).strict();
export type ThreadReferenceDisclosureRequired = z.infer<typeof ThreadReferenceDisclosureRequiredSchema>;

/**
 * What a `reference` message carries in `metadata_json.reference`.
 *
 * `trust` follows provenance, not the attacher: content from another Rainver
 * thread is `domain_approved`, content from a vendor CLI transcript is
 * `external_untrusted`. Neither is user evidence — the checkpoint extractor
 * derives confirmation from `role = 'user'` alone, and a reference is a
 * system-role message.
 *
 * This is a *provenance* label, recorded on the message and read by whatever
 * displays or later consumes it. It is deliberately not the engine's
 * `ContextItem.trust`: a reference reaches a turn inside the Room continuity
 * item, which carries one trust for the whole block, and giving each
 * reference its own would mean splitting that item — a change to the
 * acquisition path, not to what a reference is.
 */
/**
 * Sensitive reads (ADR 0030/0033 §6, e.g. a person's Gmail) that content
 * copied into a conversation carries: whose data and which read. The
 * conversation it lands in holds that data, so its later Runs inherit them.
 */
export const SensitiveReadProvenanceSchema = z.array(z.object({
  plugin_id: z.string().min(1).max(200),
  owner_user_id: IdSchema.nullable(),
}).strict()).max(100);

/**
 * The source facts besides sensitive reads that a conversation's history holds (whoever brought them in): the owners
 * of ordinary private content, the personal Memory grants delivered and the personal plugin reads with their owners
 * (`null`: unknown). A copy records its source's, so the conversation it lands in keeps them for its later Runs.
 */
export const SourceFactsProvenanceSchema = z.object({
  ordinary_source_owner_user_ids: z.array(IdSchema).max(100),
  personal_memory_grant_ids: z.array(IdSchema).max(100),
  personal_reads: z.array(z.object({
    plugin_id: z.string().min(1).max(200),
    owner_user_id: IdSchema.nullable(),
  }).strict()).max(100),
}).strict();

export const ThreadReferenceProvenanceSchema = z.object({
  kind: ThreadReferenceSourceKindSchema,
  source_id: IdSchema,
  /**
   * The Room the source conversation lives in, so a reader can open it. Null
   * for an imported session, which is reached by its own page and has no Room.
   *
   * Recorded at attach time like everything else here: a reference is a
   * snapshot, and re-deriving this later would mean re-reading a source the
   * reader may no longer be allowed to see.
   */
  source_room_id: IdSchema.nullable(),
  source_title: z.string().nullable(),
  /**
   * `briefing_highlight` only: the highlight's index in that briefing
   * version, so each Delivery can re-verify the copy against the execution
   * it actually reaches (its dependencies and their Source egress).
   */
  highlight: z.number().int().nonnegative().max(32).optional(),
  item_ids: z.array(IdSchema),
  trust: z.enum(["domain_approved", "external_untrusted"]),
  /** Set when the copy was fitted to the context budget. */
  clipped: z.boolean(),
  /**
   * The source conversation's Project, recorded when the copy carries data an
   * Agent read from a person's private source there (`sensitive_reads`). A
   * reference never leaves its Project; this names the constraint the copy
   * keeps.
   */
  source_project_id: IdSchema.optional(),
  /**
   * Sensitive reads the source conversation held (ADR 0030/0033 §6, e.g. the
   * person's Gmail): whose data it is and which read. Every later Run of the
   * conversation this copy lands in inherits them as its own read taint, so
   * the copy keeps the source's constraints there — no Memory, nothing
   * materialized, no outward writes.
   */
  sensitive_reads: SensitiveReadProvenanceSchema.optional(),
  /**
   * `2`: `sensitive_reads` lists every read with its real owner. A copy
   * without it predates that; its list is not taken at its word but checked
   * against the source conversation.
   */
  sensitive_reads_version: z.literal(2).optional(),
  /**
   * A conversation copy (`thread`, `messages`) only: the source conversation's other source facts when copied.
   * Every later Run of the conversation this copy lands in inherits them, weighed against its own instructing person.
   */
  source_facts: SourceFactsProvenanceSchema.optional(),
  /**
   * `2`: `source_facts` is complete. `1` was recorded from older Run summaries and is also answered by its source, as
   * a conversation copy without it is.
   *
   * `source_project_id`, `sensitive_reads`, `source_facts` and their versions are the server's inheritance record:
   * stored with the copy, never returned by a message read.
   */
  source_facts_version: z.union([z.literal(1), z.literal(2)]).optional(),
  attached_by_user_id: IdSchema,
  attached_at: z.string().min(1),
}).strict();
export type ThreadReferenceProvenance = z.infer<typeof ThreadReferenceProvenanceSchema>;
