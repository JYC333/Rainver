export class ProposalApplyHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly detail: unknown,
  ) {
    super(typeof detail === "string" ? detail : "proposal apply failed");
    this.name = "ProposalApplyHttpError";
  }
}
