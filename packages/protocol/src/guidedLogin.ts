import { z } from "zod";

/**
 * A guided login: the vendor's own program signs a copy in on its Host, and
 * the browser shows buttons instead of that program's terminal. It travels on
 * the same `login_open` / `login_input` / `login_callback` / `login_close`
 * frames as the terminal login; only `login_action: "guided"` and the typed
 * `login_prompt` event are its own. The Host keeps every credential: what
 * crosses is an official page address, a short device code, and how it ended.
 */

/** Runtimes with a guided login, and the official sites its links may open. */
const GUIDED_LOGIN_HOSTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["codex_cli", ["auth.openai.com", "chatgpt.com"]],
  ["claude_code", ["claude.com", "claude.ai", "platform.claude.com", "console.anthropic.com"]],
  ["acp_antigravity_acp", ["accounts.google.com"]],
]);

/**
 * Runtimes whose official page ends on a page of the vendor that shows the
 * code. A person may bring back that page's whole address instead of the code.
 */
const CODE_PAGES: ReadonlyMap<string, string> = new Map([
  ["acp_antigravity_acp", "https://antigravity.google/oauth-callback"],
]);

export function supportsGuidedLogin(runtimeKey: string): boolean {
  return GUIDED_LOGIN_HOSTS.has(runtimeKey);
}

/** Whether a link is an https page on that vendor's own site; nothing else is ever offered to the person. */
export function isOfficialLoginUrl(runtimeKey: string, raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  return (GUIDED_LOGIN_HOSTS.get(runtimeKey)?.includes(url.hostname) ?? false);
}

/** The loopback address one official authorization returns to, as its own `redirect_uri` states it. */
export interface LoopbackLogin {
  /** Exactly as the vendor wrote it: the program may listen on only one of IPv4 and IPv6. */
  hostname: "127.0.0.1" | "localhost" | "[::1]";
  port: number;
  pathname: string;
  state: string | null;
}

export function loopbackLoginOf(authorizeUrl: string): LoopbackLogin | null {
  try {
    const page = new URL(authorizeUrl);
    const redirect = new URL(page.searchParams.get("redirect_uri") ?? "");
    const { hostname } = redirect;
    if (redirect.protocol !== "http:" || redirect.username || redirect.password) return null;
    if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]") return null;
    const port = Number(redirect.port || "80");
    return port > 0 ? { hostname, port, pathname: redirect.pathname, state: page.searchParams.get("state") } : null;
  } catch {
    return null;
  }
}

/**
 * The path and query to hand to the waiting login when `raw` is the address
 * this very authorization returned to: same host, port, path and `state`, with
 * the vendor's answer in it. Anything else is null and goes nowhere.
 */
export function loopbackReturnPath(login: LoopbackLogin, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.username || url.password) return null;
  if (url.hostname !== login.hostname || Number(url.port || "80") !== login.port || url.pathname !== login.pathname) return null;
  if (login.state !== null && url.searchParams.get("state") !== login.state) return null;
  if (!url.searchParams.get("code") && !url.searchParams.get("error")) return null;
  return `${url.pathname}${url.search}`;
}

/** Whether an authorization link is official and ends on that runtime's own code page, and nowhere else. */
export function endsOnCodePage(runtimeKey: string, authorizeUrl: string): boolean {
  const page = CODE_PAGES.get(runtimeKey);
  if (!page || !isOfficialLoginUrl(runtimeKey, authorizeUrl)) return false;
  const named = new URL(authorizeUrl).searchParams.getAll("redirect_uri");
  return named.length === 1 && named[0] === page;
}

/**
 * The one-time code in the address of the code page this very authorization
 * ended on: same page and same `state`. Null for any other address, which is
 * refused as one.
 */
export function codeOfReturnPage(runtimeKey: string, authorizeUrl: string, raw: string): string | null {
  if (!endsOnCodePage(runtimeKey, authorizeUrl)) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (`${url.origin}${url.pathname}` !== CODE_PAGES.get(runtimeKey) || url.username || url.password) return null;
  const state = new URL(authorizeUrl).searchParams.get("state");
  if (!state || url.searchParams.get("state") !== state) return null;
  return normalizeLoginCode(url.searchParams.get("code") ?? "");
}

/**
 * Whether a Host can run this runtime's guided login. Antigravity's came
 * later, so a Host says so separately.
 */
export function hostOffersGuidedLogin(
  capabilities: { guided_login?: 1; antigravity_guided_login?: 1 } | null | undefined, runtimeKey: string,
): boolean {
  if (!supportsGuidedLogin(runtimeKey)) return false;
  return (runtimeKey === "acp_antigravity_acp" ? capabilities?.antigravity_guided_login : capabilities?.guided_login) === 1;
}

/**
 * Whether the person brought back an address rather than a code. An address is
 * judged by `loopbackReturnPath` or refused; it is never handed over as a code.
 */
export function looksLikeLoginAddress(raw: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?]|$))/i.test(raw.trim());
}

/**
 * `device_code` works from any browser; `browser` ends on a loopback address
 * of the Host, so it is used only when the person says their browser runs
 * there. Only Codex has two: Claude Code offers both ways at once.
 */
export const GuidedLoginFlowSchema = z.enum(["device_code", "browser"]);
export type GuidedLoginFlow = z.infer<typeof GuidedLoginFlowSchema>;

const LoginUrlSchema = z.string().max(8192);

/**
 * Why what the person brought back did not finish the login, which is still
 * waiting: they may correct it. Never carries the code or the address.
 */
export const GuidedLoginProblemSchema = z.enum([
  "code_invalid", "address_mismatch", "address_refused", "address_unreachable",
]);
export type GuidedLoginProblem = z.infer<typeof GuidedLoginProblemSchema>;

export const GuidedLoginPromptSchema = z.discriminatedUnion("kind", [
  /** Open the page and enter the code; nothing comes back by hand. */
  z.object({ kind: z.literal("device_code"), url: LoginUrlSchema, user_code: z.string().min(1).max(64) }),
  /**
   * `url` ends by showing a code to type once (`accepts_code`); `loopback_url`
   * ends on `loopback_port` of the Host and needs nothing typed when the
   * browser runs there.
   */
  z.object({
    kind: z.literal("authorize"),
    url: LoginUrlSchema.nullable(),
    accepts_code: z.boolean(),
    loopback_url: LoginUrlSchema.nullable(),
    loopback_port: z.number().int().min(1).max(65535).nullable(),
    /** Set when this prompt repeats an earlier one because its answer failed. */
    problem: GuidedLoginProblemSchema.optional(),
  }),
]);
export type GuidedLoginPrompt = z.infer<typeof GuidedLoginPromptSchema>;

/** Whether every link a prompt offers is that vendor's own page. Asked by the Host, the server and the browser alike. */
export function isOfficialLoginPrompt(runtimeKey: string, prompt: GuidedLoginPrompt): boolean {
  const links = prompt.kind === "device_code" ? [prompt.url] : [prompt.url, prompt.loopback_url].filter((url) => url !== null);
  return links.length > 0 && links.every((url) => isOfficialLoginUrl(runtimeKey, url));
}

/**
 * How a guided login ended. `unsupported` — the program itself said this CLI
 * version has no such login; use the terminal. `unavailable` — it did not
 * start or answer, which says nothing about its version. `not_verified` — the
 * vendor reported success but the Host found no usable login afterwards, or
 * could not tell (`logged_in` null).
 */
export const GuidedLoginOutcomeSchema = z.enum([
  "completed", "denied", "timed_out", "cancelled", "unsupported", "unavailable", "not_verified", "failed",
]);
export type GuidedLoginOutcome = z.infer<typeof GuidedLoginOutcomeSchema>;

/** The one-time code a guided login accepts: one line of printable characters. */
export function normalizeLoginCode(raw: string): string | null {
  const code = raw.trim();
  return /^[\x21-\x7e]{4,2048}$/.test(code) ? code : null;
}
