import { z } from "zod";

/**
 * Why a write is gated behind per-instance human approval
 * ([ADR 0017](../../../.agent/decisions/0017-authorization-by-cost-not-authorship.md) §1).
 *
 * The list is exhaustive and an action that registers as a proposal must name
 * one. Authorship is not a gate class. Do not gate a write because an Agent
 * wrote it: under an Agent that advances work that becomes a rubber stamp on
 * the writes that matter. What is gated is what cannot be
 * taken back, costs money, changes who can see something, or changes the
 * Agent itself.
 */
export const SYSTEM_ACTION_GATE_CLASSES = [
  "self_modification",
  "belief_reach",
  "real_checkout",
  "exposure",
  "money",
  "credential_or_deployment",
  "direction",
] as const;
export type SystemActionGateClass = (typeof SYSTEM_ACTION_GATE_CLASSES)[number];
export const SystemActionGateClassSchema = z.enum(SYSTEM_ACTION_GATE_CLASSES);
