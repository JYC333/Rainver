/** Only an explicit preset chooses a region. A legacy row may have omitted its URL. */
export const MINIMAX_CN_ORIGIN = "https://api.minimax.cn";
export const MINIMAX_GLOBAL_ORIGIN = "https://api.minimax.io";
export const MINIMAX_LEGACY_ANTHROPIC = "https://api.minimaxi.com/anthropic";

/** Accept the SDK root and OpenCode's versioned variant. Never infer a different origin. */
export function miniMaxOfficialOrigin(baseUrl: string): string | null {
  return /^(https:\/\/api\.(?:minimax\.cn|minimaxi\.com|minimax\.io))\/(?:anthropic(?:\/v1)?|v1)\/?$/.exec(baseUrl)?.[1] ?? null;
}

/** A MiniMax chat model name as the official catalog lists it (`MiniMax-M4`, `MiniMax-M2.7-highspeed`). */
export const MINIMAX_CHAT_MODEL = /^MiniMax-M\d[\w.-]*$/i;

/**
 * The official Anthropic root a URL names (`<origin>/anthropic`, optionally with `/v1`), or null.
 * The OpenAI-compatible `/v1` root of the same origin is a different protocol and is not one.
 */
export function miniMaxOfficialAnthropicOrigin(baseUrl: string): string | null {
  return /\/anthropic(?:\/v1)?\/?$/.test(baseUrl) ? miniMaxOfficialOrigin(baseUrl) : null;
}
