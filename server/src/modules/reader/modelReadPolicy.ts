export const READER_DOCUMENT_READS: ReadonlySet<string> = new Set([
  "reader.documents.position", "reader.documents.note", "reader.documents.annotations", "reader.documents.get",
]);

/**
 * The selectors whose reading position, document Note or annotations never reach the model from any Space
 * (`readerPositionWithheld`): a Source snapshot's (its Reader gate also reads the body Artifact and the Sources it copies,
 * which no gate of the release pins as the Reader judges them), a research report's (no gate of its own to pin
 * anything of it on) and a PDF version's (nothing has proven its quotes against the page text). Their delivered receipts of earlier versions are never continued (`PROJECTED_READS`).
 */
export const WITHHELD_READER_DOCUMENTS = [
  { param: "documentType", value: "source_snapshot" },
  { param: "documentType", value: "research_report" },
  { param: "documentType", value: "file_version" },
] as const;

/**
 * Whether a Reader document read names a Source snapshot, a research report or a version of a PDF: from any Space its result — a document's
 * text, a position, none, annotations, an empty list or a refusal alike — is withheld whole before any gate (`entryDelivery`,
 * `snapshot_position`),
 * as the Reader's own document gate matches the type exactly, so the model learns neither whether the document exists
 * nor whether the person marked it. The browser route and the person's card keep it.
 */
export const readerPositionWithheld = (input: { params?: Readonly<Record<string, string>> }) =>
  WITHHELD_READER_DOCUMENTS.some(({ param, value }) => input.params?.[param] === value);
