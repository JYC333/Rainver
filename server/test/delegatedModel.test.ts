import { describe, expect, it } from "vitest";
import type { RuntimeSessionConfigOption } from "@rainver/protocol";
import { delegatedSessionConfig } from "../src/modules/agentGroups/delegatedModel.js";

const select = (id: string, category: string, choices: Array<[string, string]>): RuntimeSessionConfigOption => ({
  id, name: id, category, type: "select", description: null, current_value: choices[0]?.[0] ?? "",
  options: choices.map(([value, name]) => ({ value, name, description: null, group: null })),
});
const pick = (id: string, category: string, value: string) => ({ id, type: "select" as const, category, value });
/** Option ids differ by CLI; only the reported categories are relied on. */
const options = [
  select("llm", "model", [["m-large", "Large 5"], ["m-small", "Small 5"], ["m-twin", "Twin"], ["m-twin-2", "Twin"]]),
  select("reasoning", "thought_level", [["low", "Low"], ["high", "High"]]),
  select("mode", "mode", [["ask", "Ask"]]),
];
const resolve = (named: { model?: string; effort?: string }, clone: ReturnType<typeof pick>[] | null = null, offered = options) => delegatedSessionConfig({
  backend: { runtime_key: "acp_anything", session_config_options: offered }, clone, named,
  own: [pick("llm", "model", "m-large"), pick("reasoning", "thought_level", "high"), pick("mode", "mode", "ask")],
});

describe("the model a delegated Run starts with", () => {
  it("names a model by id or whole display name on any CLI that reports one", () => {
    for (const model of ["m-small", "small 5"]) {
      expect(resolve({ model })).toEqual({ source: "request", dropped: [], selections: [pick("mode", "mode", "ask"), pick("llm", "model", "m-small")] });
    }
  });
  it("keeps the effort when only the effort, or the model already in use, is named", () => {
    expect(resolve({ effort: "low" }).selections).toEqual([pick("llm", "model", "m-large"), pick("mode", "mode", "ask"), pick("reasoning", "thought_level", "low")]);
    expect(resolve({ model: "m-large" }).selections).toContainEqual(pick("reasoning", "thought_level", "high"));
  });
  it.each([["Small", "Small 5 (m-small)"], ["Twin", "Twin (m-twin)"]])("refuses the partial or ambiguous name %s with the list", (model, listed) => {
    expect(() => resolve({ model })).toThrow(listed);
  });
  it("refuses a saved model that only another account has, unless this delegation names one", () => {
    const model = (value: string, accounts: string[]) => ({ value, name: value, description: null, group: null, accounts });
    const backend = { runtime_key: "acp_anything", session_config_options: options, account_models: { mode: "auto" as const,
      accounts: [{ account: "default" as const, label: null }, { account: "aaaaaaaaaa", label: "Paid" }], models: [model("m-small", ["default"]), model("m-paid", ["aaaaaaaaaa"])] } };
    const own = [pick("llm", "model", "m-large")], clone = [pick("llm", "model", "m-paid")];
    expect(() => delegatedSessionConfig({ backend, own, clone, named: {} })).toThrow("clone model 'm-paid' is not offered");
    expect(() => delegatedSessionConfig({ backend, own: clone, clone: null, named: { effort: "low" } })).toThrow("Nothing was started");
    expect(delegatedSessionConfig({ backend, own, clone, named: { model: "m-small" } }).selections).toEqual([pick("llm", "model", "m-small")]);
    // A model no account lists is the live session's to answer.
    expect(delegatedSessionConfig({ backend, own: [pick("llm", "model", "m-gone")], clone: null, named: {} }).selections).toEqual([pick("llm", "model", "m-gone")]);
  });
  it("refuses a name, and otherwise follows the Agent, on a CLI that reports no choices", () => {
    expect(() => resolve({ model: "m-small" }, null, [])).toThrow("reports no model choices");
    expect(delegatedSessionConfig({ backend: { runtime_key: "acp_anything", session_config_options: [] }, own: [], clone: null, named: {} }))
      .toEqual({ selections: [], dropped: [], source: "saved" });
  });
});
