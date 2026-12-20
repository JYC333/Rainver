import { describe, expect, it } from "vitest";
import { MessageMetadataSchema, RUN_NOTICE_KEY, roomFailurePrefix, runNotice } from "../src/index";

const code = "runtime_nonzero_exit";
const content = `${roomFailurePrefix(code)}exit 1`;

describe("runNotice", () => {
  it("recognizes a saved failure by its trusted code or marker", () => {
    const expected = { kind: "failed", error_code: code, detail: "exit 1" };
    expect(runNotice({ role: "assistant", content, metadata_json: { status: "failed", error_code: code } })).toEqual(expected);
    expect(runNotice({ role: "assistant", content, metadata_json: { status: "failed", error_code: code, [RUN_NOTICE_KEY]: "failed" } })).toEqual(expected);
    expect(runNotice({ role: "assistant", content, metadata_json: null }, code)).toEqual(expected);
  });

  it("is stored metadata the message contract accepts", () => {
    const stored = { status: "failed", error_code: code, [RUN_NOTICE_KEY]: "failed" };
    expect(MessageMetadataSchema.parse(stored)).toEqual(stored);
  });

  it("recognizes a pause", () => {
    expect(runNotice({ role: "assistant", content: "I need your approval.", metadata_json: { status: "waiting_for_review", attention_kind: "authorization" } }))
      .toMatchObject({ kind: "review" });
  });

  it("never takes over what a person or an Agent wrote", () => {
    expect(runNotice({ role: "user", content, metadata_json: { error_code: code } })).toBeNull();
    expect(runNotice({ role: "assistant", content, metadata_json: null })).toBeNull();
    expect(runNotice({ role: "assistant", content, metadata_json: { status: "succeeded", error_code: code } })).toBeNull();
    expect(runNotice({ role: "assistant", content: "Useful findings", metadata_json: { status: "failed", error_code: "verification_failed" } })).toBeNull();
    expect(runNotice({ role: "assistant", content, metadata_json: { status: "failed", error_code: "verification_failed" } })).toBeNull();
  });
});
