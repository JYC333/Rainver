import { randomBytes, randomUUID } from "node:crypto";
import { AllSpacesReadingQuerySchema } from "@rainver/protocol";
import { describe, expect, it } from "vitest";
import { decodeReadingCursor, encodeReadingCursor, START, type SpacePlace } from "../src/modules/frontendSupport/readingCursor.js";

const me = randomUUID(), asked = ["pending", "", "newest", ""], asOf = "2026-01-02T00:00:00.000Z";
const place = (n: number) => ({ at: `2026-01-01T00:00:00.${String(n).padStart(6, "0")}+00:00`, key: `capture:${randomBytes(32).toString("hex")}` });
const check = () => randomBytes(16).toString("base64url");
const over = (count: number, of: (index: number) => SpacePlace) => new Map(Array.from({ length: count }, (_, i) => [randomUUID() as string, of(i)]));

describe("the cursor of a reading over every Space", () => {
  it("fits a request line with 161 Spaces, ended, partly read or not begun", () => {
    // Spaces that could not be read keep an earlier place, so a few places live side by side.
    const shared = Array.from({ length: 5 }, (_, i) => place(i));
    for (const ended of [90, 120, 161]) {
      const spaces = over(161, i => i < ended ? { ...shared[i % 5]!, check: check() } : START);
      const cursor = encodeReadingCursor({ asOf, spaces }, me, asked);
      expect(cursor.length).toBeLessThan(6_500);
      expect(AllSpacesReadingQuerySchema.parse({ cursor }).cursor).toBe(cursor);
      expect(decodeReadingCursor(cursor, me, asked).over([...spaces.keys(), randomUUID()])).toEqual({ asOf, spaces });
    }
  });

  it("starts again without a Space it names, and refuses another person's or a broken one", () => {
    const spaces = over(3, i => i ? { ...place(i), check: check() } : START), ids = [...spaces.keys()];
    const cursor = encodeReadingCursor({ asOf, spaces }, me, asked);
    const status = (code: number) => expect.objectContaining({ statusCode: code });
    for (const left of ids) expect(() => decodeReadingCursor(cursor, me, asked).over(ids.filter(id => id !== left))).toThrow(status(409));
    expect(() => decodeReadingCursor(cursor, me, ["all", "", "newest", ""])).toThrow(status(409));
    expect(() => decodeReadingCursor(cursor, randomUUID(), asked)).toThrow(status(422));
    for (const broken of [cursor.slice(0, -4), `${cursor}.x`, `3${cursor.slice(1)}`, "2.e30.", "nonsense"]) {
      expect(() => decodeReadingCursor(broken, me, asked), broken).toThrow(status(422));
    }
  });
});
