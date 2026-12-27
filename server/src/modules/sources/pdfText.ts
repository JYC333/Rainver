import type { ServerConfig } from "../../config.js";
import { type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { OperationPreparationNeeded } from "../systemActions/operations/errors.js";
import { currentPdfOriginal, pdfTextFailure, pdfTextOfRaw } from "./pdfOriginals.js";
import { SourceDispatchBusyError } from "./sourceDispatchExecution.js";
import { SourceObjectRefusal } from "./sourceObjectErrors.js";
import { assertPdfVersionReadable, queueStoredPdfText } from "./pdfTextJobs.js";

/** The saved PDF an authorized analysis needs has no usable text. The file and every earlier version stay as they are. */
export class PdfTextUnavailable extends SourceObjectRefusal {
  constructor(readonly reason: string) {
    super(422, `The saved PDF's text is unavailable: ${reason}. The PDF itself and its earlier versions are kept.`, { code: "pdf_text_unavailable", reason });
    this.name = "PdfTextUnavailable";
  }
}

/**
 * An otherwise admitted analysis lacks only the text of the saved PDF. It is thrown inside the analysis's own
 * transaction, which rolls back; the text is then taken (`ensureCurrentPdfText`) and the analysis started again.
 */
export class SavedPdfTextNeeded extends OperationPreparationNeeded {}

const VERSION_ATTEMPTS = 3;
const BUSY_WAIT_MS = 120_000;

/**
 * Before an authorized analysis freezes its input: the text of the PDF the item currently is, prepared from the bytes
 * already saved when no text of that version exists. It never fetches the address and never lets an earlier version's
 * text stand in; callers read the text themselves afterwards. The requester must be able to read that exact version,
 * and any version that replaces it meanwhile. Runs outside any caller transaction: parsing is slow and the extraction
 * job settles on its own.
 */
export async function ensureCurrentPdfText(
  db: Queryable, config: ServerConfig, input: { identity: SpaceUserIdentity; itemId: string; source: string },
): Promise<"not_pdf" | "ready"> {
  const { identity, itemId } = input;
  for (let attempt = 0; attempt < VERSION_ATTEMPTS; attempt += 1) {
    const saved = await currentPdfOriginal(db, identity.spaceId, itemId);
    if (!saved) return "not_pdf";
    await assertPdfVersionReadable(db, identity, itemId, saved.snapshot_id);
    if (await pdfTextOfRaw(db, identity.spaceId, itemId, saved.snapshot_id)) return "ready";
    await settle(db, config, await queueStoredPdfText(db, { identity, itemId, snapshotId: saved.snapshot_id, source: input.source }), identity.spaceId);
    const now = await currentPdfOriginal(db, identity.spaceId, itemId);
    if (now?.snapshot_id !== saved.snapshot_id) continue;
    await assertPdfVersionReadable(db, identity, itemId, saved.snapshot_id);
    if (await pdfTextOfRaw(db, identity.spaceId, itemId, saved.snapshot_id)) return "ready";
    throw new PdfTextUnavailable(await pdfTextFailure(db, identity.spaceId, itemId, saved.snapshot_id) ?? "its text could not be prepared");
  }
  throw new SourceObjectRefusal(409, "The saved PDF kept changing while its text was being prepared");
}

async function settle(db: Queryable, config: ServerConfig, jobId: string, spaceId: string): Promise<void> {
  const { SourceExtractionWorker } = await import("./extractionWorker.js");
  const deadline = Date.now() + BUSY_WAIT_MS;
  for (;;) {
    try {
      await new SourceExtractionWorker(db, config).runPendingJob(jobId, spaceId);
      return;
    } catch (error) {
      // Another worker holds this very job: wait for its settlement instead of parsing the file twice.
      if (!(error instanceof SourceDispatchBusyError)) throw error;
      if (Date.now() > deadline) throw new SourceObjectRefusal(409, "The saved PDF's text is still being prepared; try again shortly");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
