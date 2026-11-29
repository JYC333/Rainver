import { describe, expect, it } from "vitest";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";

describe("official plugin registry", () => {
  it("does not load a research_atlas package", () => {
    expect(BUILT_IN_PLUGINS.some((plugin) => plugin.id === "research_atlas")).toBe(false);
  });
});
