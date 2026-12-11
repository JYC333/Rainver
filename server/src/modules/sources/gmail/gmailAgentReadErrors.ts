import { OperationError, OperationRefusal } from "../../systemActions/operations/errors.js";
import type { GmailReadError } from "./gmailReadErrors.js";

function gmailReadFailureMessage(error: GmailReadError): string {
  const { stage, cause, upstream_status, upstream_reason } = error.diagnostic;
  const details = [
    stage?.replaceAll("_", " "), error.code, cause?.replaceAll("_", " "),
    upstream_status === undefined ? undefined : `Google HTTP ${upstream_status}`, upstream_reason,
  ].filter(Boolean);
  return `Gmail read failed (${details.join(", ")}).`;
}

class GmailAgentReadUnavailable extends OperationError {
  constructor(private readonly failure: GmailReadError) {
    super("operation_temporarily_unavailable", 503, true, "sources");
  }

  override body(requestId: string) {
    const body = super.body(requestId);
    body.error.message = gmailReadFailureMessage(this.failure);
    body.error.metadata = { code: this.failure.code, ...this.failure.diagnostic };
    return body;
  }
}

/** Use the same safe transport diagnostics for owner and shared Gmail reads. */
export function gmailAgentTransportFailure(error: GmailReadError): OperationError {
  if (error.status === 429) {
    return new OperationRefusal(429, "sources", gmailReadFailureMessage(error), {
      code: error.code, ...error.diagnostic, ...(error.retryAt ? { retry_at: error.retryAt } : {}),
    });
  }
  return new GmailAgentReadUnavailable(error);
}
