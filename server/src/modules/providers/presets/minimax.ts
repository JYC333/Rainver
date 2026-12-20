import { MINIMAX_CN_ORIGIN, MINIMAX_GLOBAL_ORIGIN } from "../miniMaxEndpoints.js";
import type { ProviderPreset } from "./types.js";

function miniMaxPreset(id: string, name: string, origin: string): ProviderPreset {
  return {
    id,
    mode: "chat",
    label: name,
    description: "MiniMax Anthropic-compatible chat endpoint with optional CLI bridge URLs.",
    name,
    provider_type: "minimax",
    base_url: origin + "/anthropic",
    claude_compatible_base_url: origin + "/anthropic",
    openai_compatible_base_url: origin + "/v1",
    default_model: "MiniMax-M3",
    available_models: [
      "MiniMax-M4",
      "MiniMax-M3",
      "MiniMax-M2.7",
      "MiniMax-M2.7-highspeed",
      "MiniMax-M2.5",
      "MiniMax-M2.5-highspeed",
      "MiniMax-M2.1",
      "MiniMax-M2.1-highspeed",
      "MiniMax-M2",
    ],
    embedding_dimensions: null,
    embedding_dimension_options: [],
    api_key_required: true,
    task: null,
  };
}

export const MINIMAX_PRESETS: ProviderPreset[] = [
  // Keep the original ID on its original origin for existing clients.
  miniMaxPreset("minimax", "MiniMax (CN)", MINIMAX_CN_ORIGIN),
  miniMaxPreset("minimax_global", "MiniMax (Global)", MINIMAX_GLOBAL_ORIGIN),
];
