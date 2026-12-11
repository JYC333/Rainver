import { z } from "zod";

export const NOTE_BLOCK_REFERENCE_NODE = "noteBlockReference";
export const NoteBlockReferenceSchema = z.object({
  noteId: z.string().min(1).max(36),
  sourceBlockId: z.string().min(1).max(256),
  version: z.number().int().min(1).max(2147483647).nullable(),
});

export type NoteBlockReference = z.infer<typeof NoteBlockReferenceSchema>;

export interface NoteBlockReferenceRead {
  version: number;
  content_json: Record<string, unknown>;
}
