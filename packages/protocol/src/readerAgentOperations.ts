import { z } from "zod";
import { AgentAnnotationSchema, ReaderFileColorSchema } from "./readerFiles.js";
import { storable } from "./storedText.js";

/*
 * What an Agent may do with the annotations of a PDF and with the person's note
 * of it, for the person who asks it in that message (`reader/agents.ts`).
 * There is none to share, change, remove or archive.
 */

const id = z.string().min(1).max(64);
const words = (max: number) => storable(z.string().trim().min(1).max(max));
export const READER_AGENT_LIMITS = Object.freeze({ quote: 4_000, comment: 4_000, heading: 200, note_blocks: 1_000 });

export const READER_AGENT_OPERATION_SCHEMAS = {
  "reader.annotation.list": {
    input: z.object({ file_id: id, cursor: z.string().min(1).max(400).optional() }).strict(),
    output: z.object({
      file_id: id, title: z.string(), open_path: z.string(), annotations: z.array(AgentAnnotationSchema).max(50),
      /** Of those this answer looked at: left out, because their words were not found in the PDF. */
      unproven_count: z.number().int().min(0),
      next_cursor: z.string().nullable(),
    }).strict(),
  },
  "reader.annotation.add": {
    input: z.object({
      file_id: id, page: z.number().int().min(1).max(100_000), quote: words(READER_AGENT_LIMITS.quote), color: ReaderFileColorSchema.optional(),
      comment: words(READER_AGENT_LIMITS.comment).optional(),
    }).strict(),
    output: z.object({ annotation_id: id, file_id: id, page: z.number().int().min(1) }).strict(),
  },
  "reader.annotation.comment": {
    input: z.object({ annotation_id: id, comment: words(READER_AGENT_LIMITS.comment) }).strict(),
    output: z.object({ annotation_id: id, thread_id: id }).strict(),
  },
  "reader.annotation.note": {
    input: z.object({ annotation_id: id }).strict(),
    output: z.object({ annotation_id: id, note_id: id }).strict(),
  },
  "reader.note.read": {
    input: z.object({ file_id: id }).strict(),
    output: z.object({
      note_id: id, revision: z.number().int().min(1),
      blocks: z.array(z.object({
        position: z.number().int().min(0), block_id: z.string().nullable(), kind: z.string(),
        /** What a quote from a document reads, or the line that stands for one that is not given. */
        quote: z.object({ text: z.string(), annotation_id: id.nullable(), page: z.number().int().min(1).nullable() }).strict().nullable(),
      }).strict()).max(READER_AGENT_LIMITS.note_blocks),
    }).strict(),
  },
  "reader.note.organise": {
    input: z.object({
      file_id: id, revision: z.number().int().min(1),
      order: z.array(z.union([z.object({ block: z.number().int().min(0) }).strict(), z.object({ heading: words(READER_AGENT_LIMITS.heading) }).strict()])).min(1).max(READER_AGENT_LIMITS.note_blocks * 2),
    }).strict(),
    output: z.object({ note_id: id, revision: z.number().int().min(1) }).strict(),
  },
} as const;
export type ReaderAgentOperationId = keyof typeof READER_AGENT_OPERATION_SCHEMAS;
