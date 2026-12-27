import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../providers/secretRefCrypto.js";

/*
 * Where a list goes on that leaves out what the reader cannot open: `file.list`
 * and the lists of the Reader. A page ends at the last row it looked at, which
 * may be one that was left out, so the place is sealed: it tells neither
 * the row nor its time, and is taken back only for the same list. It grants
 * nothing; every page is decided anew.
 */

export interface ListPlace {
  /** The time of a row as PostgreSQL writes it, and its id. */
  at: string;
  id: string;
}

const NONCE = 12, TAG = 16;
/** Every place is padded to this, so that its length tells nothing either: the longest is a time and the key of a document, 109. The cursor stays within its 200 characters. */
const PLACE_BYTES = 120;

/** The key of the instance this process serves. A cursor that a replaced master key sealed is refused, as a stale one is. */
let kept: { home: string; key: Buffer } | null = null;

async function cursorKey({ rainverHome: home }: ServerConfig): Promise<Buffer> {
  if (kept?.home === home) return kept.key;
  const key = Buffer.from(hkdfSync("sha256", await loadOrCreateModelProviderApiKeyMasterKey(home), Buffer.alloc(0), "file-list-cursor-v1", 32));
  kept = { home, key };
  return key;
}

/** `list` names the Space, the person, what is listed and what narrows it. */
export async function sealPlace(config: ServerConfig, list: readonly string[], place: ListPlace): Promise<string> {
  const nonce = randomBytes(NONCE), cipher = createCipheriv("aes-256-gcm", await cursorKey(config), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(list)));
  const body = Buffer.concat([cipher.update(`${place.at}|${place.id}`.padEnd(PLACE_BYTES), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

/** The place, or null for anything that was not sealed for this list. */
export async function openPlace(config: ServerConfig, list: readonly string[], cursor: string): Promise<ListPlace | null> {
  const sealed = Buffer.from(cursor, "base64url");
  // Decoding passes over what is no base64url, so only the one spelling of a cursor is taken.
  if (sealed.length <= NONCE + TAG || sealed.toString("base64url") !== cursor) return null;
  const decipher = createDecipheriv("aes-256-gcm", await cursorKey(config), sealed.subarray(0, NONCE), { authTagLength: TAG });
  decipher.setAAD(Buffer.from(JSON.stringify(list)));
  decipher.setAuthTag(sealed.subarray(NONCE, NONCE + TAG));
  let text: string;
  try {
    text = Buffer.concat([decipher.update(sealed.subarray(NONCE + TAG)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
  // No time has a bar in it, but an id may.
  const [, at, id] = /^([^|]+)\|(.+)$/s.exec(text.trimEnd()) ?? [];
  return at && id ? { at, id } : null;
}
