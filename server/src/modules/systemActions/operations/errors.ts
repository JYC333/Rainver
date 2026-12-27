import type { OperationErrorCode, OperationErrorBody } from '@rainver/protocol';
export class OperationError extends Error {
  constructor(readonly code: OperationErrorCode, readonly httpStatus: number, readonly retryable = false, readonly domain = 'operations') {
    super(code);
  }
  get statusCode(): number {
    return this.httpStatus;
  }
  body(requestId: string): OperationErrorBody {
    return {
      error: {
        code: this.code,
        domain: this.domain,
        message: this.code.replaceAll('_', ' '),
        metadata: {},
        retryable: this.retryable,
        request_id: requestId
      }
    };
  }
}
/** Only explicitly classified domain failures may be cached. */
export class OperationBusinessError extends OperationError {
  constructor(code: 'operation_conflict' | 'operation_invalid_input' | 'operation_limit_exceeded', status: 409 | 422 | 429, domain: string) {
    super(code, status, false, domain);
  }
}
/**
 * Thrown by a command's `execute` when it was admitted in full and only lacks work its transaction must not hold. The
 * executor rolls the attempt back, runs the registration's `prepare`, and executes once more. Never an answer: a caller
 * that did not offer `mayPrepare` must not be thrown it.
 */
export class OperationPreparationNeeded extends Error {
  constructor() { super('The operation needs preparation outside its transaction'); this.name = 'OperationPreparationNeeded'; }
}
export const hidden = () => new OperationError('operation_not_found', 404);
/** Denials about identity, Space or an undisclosed scenario: naming them would confirm what the caller may not see. */
const HIDDEN_POLICY_RULES: ReadonlySet<string> = new Set([
  'space_boundary', 'hard_invariant_cross_space_memory', 'plugin_data_scenario_refused', 'unknown_action_deny',
]);
class OperationPolicyDenied extends OperationError {
  constructor(private readonly rule: string | null) { super('operation_policy_denied', 403, false, 'policy'); }
  override body(requestId: string): OperationErrorBody {
    const body = super.body(requestId);
    body.error.message = 'You can access this object, but a policy does not allow this action from here. Nothing was changed.';
    body.error.metadata = {code: 'policy_denied', ...(this.rule ? {policy_rule_id: this.rule} : {})};
    return body;
  }
}
/**
 * The answer to a policy denial reached after the operation's own authorization passed. The caller has already
 * proven it may see and change the target, so a 404 would only misdirect it. The rule id is a fixed code; the
 * decision's message and context stay in the audit record.
 */
export function policyDenied(decision: {policy_rule_id?: string | null}): OperationError {
  const rule = decision.policy_rule_id ?? null;
  return rule && HIDDEN_POLICY_RULES.has(rule) ? hidden() : new OperationPolicyDenied(rule);
}
/**
 * An explicitly marked domain refusal whose text and structured body were
 * always written for the person (for example a disclosure or sharing
 * confirmation naming who would gain access). Only a domain adapter's
 * classifier constructs one, from its own marked error class; the body is
 * JSON-copied, so no prototype or private field leaks. Cached like any
 * deterministic business failure.
 */
export class OperationRefusal extends OperationBusinessError {
  private readonly detail: string;
  private readonly details: Record<string, unknown>;
  constructor(status: 409 | 422 | 429, domain: string, detail: string, details: unknown = {}) {
    super(status === 429 ? 'operation_limit_exceeded' : status === 409 ? 'operation_conflict' : 'operation_invalid_input', status, domain);
    this.detail = detail.slice(0, 2000);
    this.details = details && typeof details === 'object' && !Array.isArray(details) ? JSON.parse(JSON.stringify(details)) as Record<string, unknown> : {};
  }
  override body(requestId: string): OperationErrorBody {
    const body = super.body(requestId);
    body.error.message = this.detail;
    body.error.metadata = this.details;
    return body;
  }
}
/**
 * A refusal as clear as `OperationRefusal`, for an answer that may be another one a moment later: it is never kept under
 * the idempotency key, so the same call is decided anew.
 */
export class OperationUnkeptRefusal extends OperationError {
  constructor(status: 409 | 429 | 503, domain: string, private readonly detail: string, private readonly reason: string) {
    super(status === 409 ? 'operation_conflict' : status === 429 ? 'operation_limit_exceeded' : 'operation_temporarily_unavailable', status, status === 503, domain);
  }
  override body(requestId: string): OperationErrorBody {
    const body = super.body(requestId);
    body.error.message = this.detail;
    body.error.metadata = {code: this.reason};
    return body;
  }
}
/**
 * A release gate's deliberate refusal: the result is withheld (the gate's audit
 * transaction rolls back, so nothing it wrote remains) and this fixed domain
 * refusal answers instead of the generic `operation_audit_unavailable`. Only a
 * release gate constructs one, for a change it can name (for example an
 * authorization ended after the work ran); every other release failure stays
 * generic.
 */
export class OperationReleaseRefusal extends Error {
  constructor(readonly refusal: OperationError) {
    super('operation_release_refused');
  }
}
/** Only marked business errors: 400/422 invalid input, 409 conflict, 429 limit. */
export function markedRefusal(error: {statusCode: number; message: string; responseBody?: unknown}, domain: string): OperationRefusal | undefined {
  if (error.statusCode === 429) return new OperationRefusal(429, domain, error.message, error.responseBody);
  if (error.statusCode === 409) return new OperationRefusal(409, domain, error.message, error.responseBody);
  if (error.statusCode === 400 || error.statusCode === 422) return new OperationRefusal(422, domain, error.message, error.responseBody);
  return undefined;
}

/** Request-schema failures expose only explicitly sanitized public fields. */
export class OperationInputError extends OperationError {
  constructor(private readonly details:Record<string,unknown>){super('operation_invalid_input',422);}
  override body(requestId:string):OperationErrorBody {
    const body=super.body(requestId);body.error.metadata=this.details;
    body.error.message='Invalid action input. Describe the listed action and correct the indicated fields.';
    return body;
  }
}
