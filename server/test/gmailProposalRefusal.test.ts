import { expect, it } from "vitest";
import { ProposalApplyHttpError } from "../src/modules/proposals/applyErrors.js";
import { applyConflict } from "../src/modules/sources/gmail/gmailApplicationSharedConversation.js";

it("preserves the canonical Proposal refusal identity and structured Gmail conflict detail", () => {
  const error = applyConflict("gmail_digest_changed", "Draft a new card.", { reason: "stale" });

  expect(error).toBeInstanceOf(ProposalApplyHttpError);
  expect(error).toMatchObject({
    statusCode: 409,
    detail: {
      code: "gmail_digest_changed",
      message: "Draft a new card.",
      reason: "stale",
    },
  });
});
