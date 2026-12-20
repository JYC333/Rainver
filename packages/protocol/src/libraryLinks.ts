import { z } from "zod";

/**
 * Saving a web link from the person's own personal Assistant conversation to their private Reading library, and
 * finding it again (`.agent/modules/library.md`, "Saving links from a conversation"). Only the signed-in person's
 * Web personal Assistant has these tools. The link is always the person's own personal item in the Assistant's
 * Space; naming a Project there adds only a private link that the person alone sees in that Project's Reading.
 * Only links the person saved by hand are named; an address that reaches their Library from a Source subscription is
 * refused, and the Space's model egress setting and each item's Source release gate what the model is told.
 * Nothing here shares, widens access or reaches another Space: sharing with a Project goes through the app's
 * existing sharing flow, never through an Agent.
 */
const id = z.string().trim().min(1).max(64);

/** http(s) only, without credentials in the link; the fetch itself still goes through the outbound guard. */
export const LibraryLinkUrlSchema = z.string().trim().min(1).max(4000).refine(value => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch { return false; }
}, { message: "url must be an http(s) link without credentials" });

/** Strict: a share, visibility or Space field is refused (422), never ignored. */
export const LibraryLinkSaveInputSchema = z.object({
  url: LibraryLinkUrlSchema.describe("The link exactly as the person wrote it in their current message; any other link is refused."),
  title: z.string().trim().min(1).max(300).optional()
    .describe("Only a title the person wrote in their current message. Never text from the page."),
  project_id: id.optional()
    .describe("Only when the person named a Project: copy the id from personal.account.read kind projects in this turn (ask when several match). It must be in this conversation's Space. Adds a private link only the person sees; it never shares the link."),
  fetch_content: z.boolean().optional()
    .describe("Default true: start the existing body fetch when the link has no retained body yet (a failed fetch is retried)."),
}).strict();
export type LibraryLinkSaveInput = z.infer<typeof LibraryLinkSaveInputSchema>;

/** The body's state, from the item's content state and its latest fetch. */
export const LIBRARY_LINK_CONTENT_STATUSES = ["fetching", "saved", "failed", "link_only"] as const;
export type LibraryLinkContentStatus = (typeof LIBRARY_LINK_CONTENT_STATUSES)[number];

const content = z.object({
  status: z.enum(LIBRARY_LINK_CONTENT_STATUSES),
  /** A fetch was queued by this call (save) — never a claim that it finished. */
  requested: z.boolean().optional(),
  /** Why the body was not (re)requested or why it failed: a code, never page text. */
  reason: z.string().max(64).nullable(),
}).strict();

/** One private Project link of the person's item, with the Reader route that returns to that Project's materials. */
const projectLink = z.object({
  project_id: id,
  reader_path: z.string().max(512),
}).strict();

export const LibraryLinkSaveOutputSchema = z.object({
  source_item_id: id,
  space_id: id,
  /** only_me unless the person earlier shared their own item with the Space in the app: this tool never shares. */
  access: z.enum(["only_me", "space_members"]),
  /** created: a new Library item; existing: the person already had this link (nothing duplicated). */
  outcome: z.enum(["created", "existing"]),
  /** The private Project link, when project_id was given: linked now, or already_linked earlier. */
  project: projectLink.extend({ outcome: z.enum(["linked", "already_linked"]) }).strict().nullable(),
  content,
  /** The in-app Reader route of the personal item (returns to the personal Reading list). */
  reader_path: z.string().max(512),
}).strict();
export type LibraryLinkSaveOutput = z.infer<typeof LibraryLinkSaveOutputSchema>;

export const LibraryLinkStatusInputSchema = z.object({
  source_item_id: id.optional().describe("Copy it from library.link.save or an earlier library.link.status result."),
  url: LibraryLinkUrlSchema.optional().describe("Find a link the person saved by hand by its address instead (exactly as they wrote it)."),
}).strict().refine(value => (value.source_item_id ? 1 : 0) + (value.url ? 1 : 0) === 1, {
  message: "Give exactly one of source_item_id or url",
});
export type LibraryLinkStatusInput = z.infer<typeof LibraryLinkStatusInputSchema>;

export const LibraryLinkStatusItemSchema = z.object({
  source_item_id: id,
  space_id: id,
  /** Stated at save time, or the link itself: never text taken from the page. */
  title: z.string().max(1024).nullable(),
  url: z.string().max(4000).nullable(),
  saved_at: z.string(),
  content,
  reader_path: z.string().max(512),
  /** The person's private links of this item to Projects they still read. */
  projects: z.array(projectLink).max(20),
}).strict();

export const LibraryLinkStatusOutputSchema = z.object({
  ok: z.literal(true),
  /** This conversation's Space (the personal Assistant's): only its Projects can be linked by library.link.save. */
  space_id: id,
  items: z.array(LibraryLinkStatusItemSchema).max(5),
  next_step: z.string().max(1000),
}).strict();
export type LibraryLinkStatusOutput = z.infer<typeof LibraryLinkStatusOutputSchema>;

/** The in-app Reader route of a saved link in its Space: the personal Reading list, or that Project's materials. */
export function libraryLinkReaderPath(spaceId: string, itemId: string, projectId: string | null): string {
  const query = projectId
    ? new URLSearchParams({ from: "project", projectId, returnTo: `/projects/${projectId}/sources?tab=materials` })
    : new URLSearchParams({ from: "library", returnTo: "/library/reading?view=all" });
  return `/spaces/${encodeURIComponent(spaceId)}/library/items/${encodeURIComponent(itemId)}?${query}`;
}

/** The status tool's executor envelope: the model sees `modelResult`; Run evidence keeps only `summary`. */
export const LibraryLinkStatusToolOutputSchema = z.object({
  modelResult: z.discriminatedUnion("ok", [
    LibraryLinkStatusOutputSchema,
    z.object({ ok: z.literal(false), error: z.enum(["library_personal_assistant_required", "library_link_withheld"]), message: z.string().max(600) }).strict(),
  ]),
  summary: z.object({ tool_name: z.literal("library.link.status"), ok: z.boolean(), error: z.string().max(64).optional(), items: z.number().int().min(0).optional() }).strict(),
}).strict();
