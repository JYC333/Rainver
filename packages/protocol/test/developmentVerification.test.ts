import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { DevelopmentVerificationCheckSchema, HostDevelopmentVerificationSchema } from "../src/developmentVerification.js";

it("accepts a preview-relative route and a named repo-local test only", () => {
  expect(DevelopmentVerificationCheckSchema.parse({ kind: "browser" })).toEqual({ kind: "browser", path: "/" });
  expect(DevelopmentVerificationCheckSchema.safeParse({ kind: "browser", path: "/room/1?mode=preview", fixture: "src/__tests__/workspace-concurrency.browser.mjs" }).success).toBe(true);
  for (const path of ["https://example.invalid", "//example.invalid", "/\\example.invalid", "/two words"]) {
    expect(DevelopmentVerificationCheckSchema.safeParse({ kind: "browser", path }).success).toBe(false);
  }
  for (const test of ["test/../restoreDatabase.test.ts", "test/sub/foo.test.ts", "test/foo.test.ts --inspect"]) {
    expect(DevelopmentVerificationCheckSchema.safeParse({ kind: "postgres", test }).success).toBe(false);
  }
  expect(DevelopmentVerificationCheckSchema.safeParse({ kind: "postgres", test: "test/restoreDatabase.test.ts" }).success).toBe(true);
  expect(HostDevelopmentVerificationSchema.safeParse({
    job_id: randomUUID(), launch_id: randomUUID(), workspace_id: randomUUID(), workspace_location_id: randomUUID(),
    check: { kind: "browser" }, image: "supplied-by-caller",
  }).success).toBe(false);
});
