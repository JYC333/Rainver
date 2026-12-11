import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { stableJsonStringify } from "../evolution/hash.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../providers/secretRefCrypto.js";

/** The query value a model page's continuation is passed back by (`next_page_token`), never a browser query. */
export const MODEL_PAGE_TOKEN_QUERY = "page_token";

/**
 * Where a releasable model page (`releasablePage`) continues: the read's own position among all its rows (`raw`: an
 * offset for an offset page, the row id to read after for a cursor page; null from the start), the releasable rows
 * still to pass over before the page (`skip`: what remains of the model's own `offset`), and how many releasable rows
 * the model was given before it (`taken`, the next page's `offset`).
 */
export interface ModelPagePosition { raw: number | string | null; skip: number; taken: number }

/**
 * A sealed continuation of one model page, bound to the person, the read and its selector without its page position
 * (`modelPageScope`). AES-256-GCM under a key derived from the instance master key (HKDF, as the account read's selector
 * key and Gmail cursors are), so the model can neither read the position — how many rows of the read the scan passed
 * over, withheld ones among them — nor forge or move it; it authorizes nothing: every page is read and judged again as
 * the person now.
 */
interface SealedPage extends ModelPagePosition { v: 1; scope: string }

async function pageKey(config: ServerConfig): Promise<Buffer> {
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), "personal-model-page-v1", 32));
}

/**
 * The scope a token is bound to: the person, the read, its Space and path parameters, and its query less what positions
 * a page (`limit`, `offset`, the cursor parameter and the token itself). A page size may change between pages (a
 * smaller `limit` offered for a page too large); nothing else may.
 */
export function modelPageScope(
  userId: string,
  request: { read: string; space_id?: string | null; params?: Readonly<Record<string, string>>; query?: Readonly<Record<string, string>> },
  positionKeys: readonly string[],
  /** An account read's scanned Spaces (`PersonReadInput.spaces`): positions count only their rows. */
  spaces?: readonly string[],
): string {
  const query = Object.fromEntries(Object.entries(request.query ?? {})
    .filter(([key]) => key !== "limit" && key !== MODEL_PAGE_TOKEN_QUERY && !positionKeys.includes(key)));
  return createHash("sha256").update(stableJsonStringify({
    user: userId, read: request.read, space: request.space_id ?? null, params: request.params ?? {}, query,
    ...(spaces && { spaces: [...spaces].sort() }),
  }), "utf8").digest("base64url");
}

/**
 * Every sealed position is padded to this many bytes (or a multiple of it, for a cursor id longer than any Rainver id),
 * so a token's length tells nothing of the position it holds — how far the scan went, or how many digits that took.
 * Its token (`MODEL_PAGE_TOKEN_CHARS`) stays within a selector value's 512 characters.
 */
const SEALED_BYTES = 192;
/** The length of every `next_page_token` whose position fits `SEALED_BYTES`: IV, sealed position and tag, base64url. */
export const MODEL_PAGE_TOKEN_CHARS = 16 + 1 + Math.ceil(SEALED_BYTES * 4 / 3) + 1 + 22;

export async function sealModelPage(config: ServerConfig, scope: string, position: ModelPagePosition): Promise<string> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await pageKey(config), iv);
  const payload: SealedPage = { v: 1, scope, raw: position.raw, skip: position.skip, taken: position.taken };
  const plain = Buffer.from(JSON.stringify(payload), "utf8");
  // Trailing spaces, which the JSON reading ignores.
  const padded = Buffer.alloc(Math.ceil(plain.length / SEALED_BYTES) * SEALED_BYTES, 0x20);
  plain.copy(padded);
  const body = Buffer.concat([cipher.update(padded), cipher.final()]);
  return [iv, body, cipher.getAuthTag()].map(part => part.toString("base64url")).join(".");
}

/** The position a token continues, or null when it is not one sealed for this scope. */
export async function openModelPage(config: ServerConfig, scope: string, token: string): Promise<ModelPagePosition | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 2048) return null;
  try {
    const [iv, body, tag] = parts.map(part => Buffer.from(part, "base64url"));
    if (iv!.length !== 12 || tag!.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", await pageKey(config), iv!);
    decipher.setAuthTag(tag!);
    const payload = JSON.parse(Buffer.concat([decipher.update(body!), decipher.final()]).toString("utf8")) as Partial<SealedPage>;
    const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
    if (payload.v !== 1 || payload.scope !== scope || !count(payload.skip) || !count(payload.taken)
      || !(payload.raw === null || count(payload.raw) || (typeof payload.raw === "string" && !!payload.raw))) return null;
    return { raw: payload.raw as ModelPagePosition["raw"], skip: payload.skip!, taken: payload.taken! };
  } catch {
    return null;
  }
}
