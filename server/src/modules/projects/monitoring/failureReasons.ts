/** Reasons a Project monitoring run ends on that are a fault, not a quota, a cap or partial coverage (ADR 0040). */
const MONITORING_FAILURE_REASONS = /(failed|unavailable|refused|error|revoked|denied)/;

export const isMonitoringFailureReason = (reason: unknown): boolean =>
  typeof reason === "string" && (reason === "processing_failed" || MONITORING_FAILURE_REASONS.test(reason));
