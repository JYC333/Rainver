import type { OperationErrorBody } from "@rainver/protocol";
import { HttpError } from "../routeUtils/common.js";
import { OperationError } from "../systemActions/operations/errors.js";
import { StoreUnavailableError } from "./store/index.js";

/** What the module's own refusal is called, or null for an error that carries no name. */
export const refusalName = (error: HttpError): string | null => {
  const code = (error.responseBody as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : null;
};

/** A refusal that is named for the person and never stored under the key: a 403, or one that may well pass when tried again. */
export class FileOperationError extends OperationError {
  constructor(private readonly refusal: HttpError) {
    super(refusal.statusCode === 403 ? "operation_policy_denied" : refusal.statusCode === 409 ? "operation_conflict" : "operation_temporarily_unavailable",
      refusal.statusCode, refusal.statusCode !== 403, "files");
  }
  override body(requestId: string): OperationErrorBody {
    const body = super.body(requestId);
    body.error.message = this.refusal.message;
    body.error.metadata = { code: refusalName(this.refusal) };
    return body;
  }
}

/** Keeps the name of a refusal that the operation core would otherwise answer without one. */
export async function naming<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      throw new FileOperationError(new HttpError(503, "The file storage is not available", { code: error.message }));
    }
    if (error instanceof HttpError && refusalName(error) && [403, 503, 507].includes(error.statusCode)) throw new FileOperationError(error);
    throw error;
  }
}
