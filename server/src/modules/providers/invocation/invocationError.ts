import { type ProviderResilienceDecision } from "./resilience.js";

/**
 * Safe diagnostics for a structured-output failure.
 *
 * These describe the provider response shape plus a bounded normalized-text
 * preview for triage. They never retain prompt text, credentials, or request
 * headers. The full raw response, when available, is carried separately on
 * ProviderInvocationError for failure logging only.
 */
export type StructuredOutputDiagnostics = Record<string, unknown>;

export class ProviderInvocationError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly resilience?: ProviderResilienceDecision,
    /** Stable code so callers can branch (e.g. degrade) without string-matching. */
    readonly code?: string,
    readonly diagnostics?: StructuredOutputDiagnostics,
    /** Provider text is retained only for the failure logger, not run evidence. */
    readonly responseText?: string,
  ) {
    super(message);
    this.name = "ProviderInvocationError";
  }
}
