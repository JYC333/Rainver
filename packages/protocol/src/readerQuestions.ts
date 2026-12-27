import { z } from "zod";
import { PdfAnchorSchema, ReaderFileColorSchema } from "./readerFiles.js";
import { storable } from "./storedText.js";

/*
 * What a person asks a model about a PDF in the reader's panel. The browser
 * names the place and the server takes the text of it from the PDF, so what is
 * shown before sending is what is sent. Nothing of it is kept unless the
 * person saves the answer.
 */

const id = z.string().min(1).max(64);
const words = (max: number) => storable(z.string().trim().min(1).max(max));

export const READER_QUESTION_LIMITS = Object.freeze({
  question: 4_000,
  /** Earlier questions with their answers that go along, and the characters of all of them. */
  history: 6, history_characters: 12_000,
  /** Before and after a selected passage, on its pages. */
  context: 1_500,
  /** Of a document that is asked about as a whole. */
  pages: 300, characters: 200_000,
  image_bytes: 4 * 1024 * 1024,
  /** Of an answer that is saved. */
  answer: 20_000,
});

export const ReaderQuestionKindSchema = z.enum(["explain", "translate", "summarise", "ask"]);
export type ReaderQuestionKind = z.infer<typeof ReaderQuestionKindSchema>;
export type ReaderQuestionAbout = "text" | "area" | "document";
/** What can be asked about each. */
export const READER_QUESTION_KINDS: Readonly<Record<ReaderQuestionAbout, readonly ReaderQuestionKind[]>> = Object.freeze({
  text: ["explain", "translate", "summarise", "ask"], area: ["explain", "ask"], document: ["summarise", "ask"],
});

const question = {
  version_id: id,
  kind: ReaderQuestionKindSchema,
  /** The selected text or area as an annotation of it would have it; null for the whole document. */
  anchor: PdfAnchorSchema.nullable(),
  /** The person's own words; required to ask. */
  question: words(READER_QUESTION_LIMITS.question).optional(),
  history: z.array(z.object({ question: storable(z.string().max(READER_QUESTION_LIMITS.question)), answer: storable(z.string().max(READER_QUESTION_LIMITS.history_characters)) }).strict())
    .max(READER_QUESTION_LIMITS.history).default([]),
  /** The language of the answer, and what a translation is made into. */
  language: z.enum(["en", "zh"]),
  /** Who answers, for this panel only; without one the Assistant's own choice. */
  responder: z.object({ runtime_profile_id: id, model: z.string().min(1).max(200) }).strict().optional(),
};
export const ReaderQuestionPreviewSchema = z.object(question).strict();
export type ReaderQuestionPreview = z.input<typeof ReaderQuestionPreviewSchema>;

export const ReaderQuestionResponderSchema = z.object({
  runtime_profile_id: id, name: z.string(), model: z.string(), model_name: z.string(),
  /** Whether its runtime says that it takes images. One that says nothing does not. */
  takes_images: z.boolean(),
}).strict();
export type ReaderQuestionResponder = z.infer<typeof ReaderQuestionResponderSchema>;

export const ReaderQuestionPreviewResultSchema = z.object({
  title: z.string(),
  /** Those whose text goes along, counted from 0; `label` as the PDF prints it. */
  pages: z.array(z.object({ page_index: z.number().int().min(0), label: z.string() }).strict()),
  /** The selected passage, the words in the area, or null for the whole document. */
  passage: z.string().nullable(), before: z.string(), after: z.string(),
  /** Of all text of the document that goes along. */
  characters: z.number().int().min(0),
  image: z.enum(["none", "sent", "not_taken"]),
  /** Who answers; null when there is none to choose from or the choice is gone. */
  responder: ReaderQuestionResponderSchema.nullable(),
  responders: z.array(z.object({ runtime_profile_id: id, name: z.string(), takes_images: z.boolean(), models: z.array(z.object({ id: z.string(), name: z.string() }).strict()) }).strict()),
  /** The person's Personal Space, where the answer is written and its picture is handed in. */
  answer_space_id: id,
}).strict();
export type ReaderQuestionPreviewResult = z.infer<typeof ReaderQuestionPreviewResultSchema>;

/** Why nothing was sent. The panel has words for each. */
export const READER_QUESTION_REFUSALS = [
  "reader_model_withheld", "reader_source_withheld", "reader_quote_unproven", "reader_no_text", "reader_document_unreadable", "reader_document_too_long",
  "reader_no_responder", "reader_image_missing", "reader_question_invalid",
] as const;
export type ReaderQuestionRefusal = (typeof READER_QUESTION_REFUSALS)[number];

export const ReaderQuestionCitationSchema = z.object({ version_id: id, page_index: z.number().int().min(0), open_path: z.string() }).strict();
export type ReaderQuestionCitation = z.infer<typeof ReaderQuestionCitationSchema>;

export const ReaderQuestionAnswerSchema = z.object({
  question_id: id,
  status: z.enum(["working", "answered", "failed", "forgotten"]),
  /** With `[[p:N]]` where it cites a page, N counted from 1 in the file. */
  text: z.string().nullable(),
  /** Of the pages it cites, those that were sent. */
  citations: z.array(ReaderQuestionCitationSchema),
  error_code: z.string().nullable(),
}).strict();
export type ReaderQuestionAnswer = z.infer<typeof ReaderQuestionAnswerSchema>;

const receipt = z.object({ question_id: id, version_id: id, answer_space_id: id }).strict();
export const READER_QUESTION_OPERATION_SCHEMAS = {
  "reader.question.ask": {
    input: z.object({ ...question, /** The picture of the area, handed in as conversation input of the Personal Space. */ image_id: id.optional() }).strict(),
    output: receipt,
  },
  "reader.question.forget": { input: z.object({ question_id: id }).strict(), output: receipt },
  /** Writes the answer as the person let it stand: on the place that was asked about, or in the note of the document. */
  "reader.answer.save": {
    input: z.discriminatedUnion("as", [
      z.object({ question_id: id, as: z.literal("annotation"), text: words(READER_QUESTION_LIMITS.answer), anchor: PdfAnchorSchema, color: ReaderFileColorSchema.optional() }).strict(),
      z.object({ question_id: id, as: z.literal("note"), text: words(READER_QUESTION_LIMITS.answer), question: words(READER_QUESTION_LIMITS.question),
        pages: z.array(z.number().int().min(0).max(99_999)).max(50).default([]) }).strict(),
    ]),
    output: z.object({ question_id: id, version_id: id, annotation_id: id.nullable(), note: z.object({ id, space_id: id }).strict().nullable() }).strict(),
  },
} as const;
export type ReaderQuestionOperationId = keyof typeof READER_QUESTION_OPERATION_SCHEMAS;
export const READER_QUESTION_OPERATION_TITLES: Record<ReaderQuestionOperationId, string> = {
  "reader.question.ask": "Ask about a PDF", "reader.question.forget": "Forget a question about a PDF", "reader.answer.save": "Save an answer about a PDF",
};
