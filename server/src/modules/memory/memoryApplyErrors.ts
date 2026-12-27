export class MemoryApplyError extends Error {
  readonly statusCode = 422;
}

/**
 * A maintenance finding that needs a person's revision was accepted as it
 * was generated: accepting it would write the old content back under a
 * "fixed" label. The revision is written first, then accepted.
 */
export class MemoryOperatorEditRequiredError extends Error {
  readonly statusCode = 409;
  readonly code = "memory_operator_edit_required";
  constructor() {
    super("Revise this memory in the proposal before accepting it; the finding cannot be fixed by accepting it unchanged");
    this.name = "MemoryOperatorEditRequiredError";
  }
}

/**
 * The accepted change would show this Memory to someone it may not reach: a
 * person other than its owner widened it, or a reader it adds cannot read
 * what it was derived from.
 */
export class MemoryAudienceError extends Error {
  readonly statusCode = 409;
  constructor(readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "MemoryAudienceError";
  }
}
