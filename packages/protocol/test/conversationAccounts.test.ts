import { expect, it } from "vitest";
import { AGENT_OPERATION_SCHEMAS, CLI_ACCOUNT_AUTO_DEFAULTS, CliAccountChoiceSaveSchema } from "../src/index.js";

const auto = { mode: "auto", accounts: ["default", "aaaaaaaaaa"], ...CLI_ACCOUNT_AUTO_DEFAULTS };

it("lets only an automatic choice, or none, stand for a person's other conversations", () => {
  const ok = (body: unknown) => CliAccountChoiceSaveSchema.safeParse(body).success;
  expect(ok({ scope: "cli", choice: auto, save_as_default: true })).toBe(true);
  expect(ok({ scope: "cli", choice: null, save_as_default: true })).toBe(true);
  expect(ok({ choice: { mode: "fixed", account: "aaaaaaaaaa" } })).toBe(true);
  expect(ok({ scope: "cli", choice: { mode: "fixed", account: "aaaaaaaaaa" }, save_as_default: true })).toBe(false);
  // One Agent's exception says nothing about other conversations.
  expect(ok({ scope: "agent", choice: auto, save_as_default: true })).toBe(false);
  expect(ok({ choice: { ...auto, accounts: [] } })).toBe(false);
  expect(ok({ choice: { ...auto, accounts: ["default", "default"] } })).toBe(false);
});

it("saves the choice through the conversation settings command", () => {
  const input = AGENT_OPERATION_SCHEMAS["conversation.session_config.save"].input;
  expect(input.safeParse({ agent_id: "a", session_id: "s", account_choice: { choice: auto } }).success).toBe(true);
  expect(input.safeParse({ agent_id: "a", session_id: "s", idle_summary: { setting: { enabled: true, min_tokens: 200_000 } } }).success).toBe(true);
  // A confirmed account and its model travel together, and with nothing else.
  const account_model = { account: "aaaaaaaaaa", model: "large" };
  expect(input.safeParse({ agent_id: "a", session_id: "s", account_model }).success).toBe(true);
  expect(input.safeParse({ agent_id: "a", session_id: "s", account_model, account_choice: { choice: auto } }).success).toBe(false);
});
