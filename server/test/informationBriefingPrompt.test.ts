import { expect, it } from "vitest";
import { excerptHead } from "../src/text.js";
import { clip, renderBlock } from "../src/modules/informationDigest/briefing/prompt.js";

it.each([[0, 6000], [1, 3000], [2, 1500]])(
  "renders the retained original excerpt at level %i up to %i characters",
  (level, cap) => {
    const excerpt = "x".repeat(cap);
    const render = (text: string) => renderBlock({
      ref_key: "material",
      delta_class: "baseline",
      unverified: false,
      lenses: [],
      signals: [],
      lead: {
        source_item_id: "item",
        family_key: "family",
        content_revision: "revision",
        connection_id: null,
        title: "Synthetic item",
        source_domain: null,
        occurred_at: null,
        first_seen_at: "2026-10-01T00:00:00.000Z",
        activity_at: "2026-10-01T00:00:00.000Z",
        change_at: null,
        unverified: false,
        summary: null,
        excerpt: null,
        annotation: null,
        original: { snapshot_id: "snapshot", artifact_id: "artifact", content_hash: "hash", text, uri: null },
        signals: [],
      },
    }, level);

    const expected = `  retained original (bounded excerpt): ${excerpt}`;
    expect(render(excerpt).split("\n")).toContain(expected);
    expect(render(excerpt + "y").split("\n")).toContain(expected);
    const prefix = excerpt.slice(1);
    const rendered = render(prefix + "😀");
    expect(rendered.split("\n")).toContain(`  retained original (bounded excerpt): ${prefix}`);
    expect(rendered).toBe(Buffer.from(rendered).toString("utf8"));
  },
);


it("keeps a surrogate pair intact when clipping text before the ellipsis", () => {
  expect(clip("a😀bc", 3)).toBe("a…");
});

it.each([64, 120, 200, 400, 1200, 2000])("keeps excerpt clipping at %i UTF-16 units on a character boundary", (cap) => {
  const prefix = "x".repeat(cap - 1);
  expect(excerptHead(prefix + "😀", cap)).toBe(prefix);
  const fits = prefix.slice(1) + "😀";
  expect(excerptHead(fits + "y", cap)).toBe(fits);
});
