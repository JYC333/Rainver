import { createHash, randomBytes } from 'node:crypto';
import type { Queryable } from '../routeUtils/common.js';

const invitationMs = 2 * 60_000;
const newToken = () => randomBytes(32).toString('hex');
export const browserTokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');

export interface BrowserBinding {
  userId: string;
  tokenDigest: string;
}

export async function issueBrowserInvitation(db: Queryable, userId: string) {
  const token = newToken();
  const expiresAt = new Date(Date.now() + invitationMs).toISOString();
  await db.query(
    `INSERT INTO browser_connectors (user_id, invite_digest, invite_expires_at)
     VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET invite_digest=EXCLUDED.invite_digest, invite_expires_at=EXCLUDED.invite_expires_at`,
    [userId, browserTokenDigest(token), expiresAt],
  );
  return { token, expires_at: expiresAt };
}

/** Consume the invitation only once, in the same write that replaces the binding. */
export async function acceptBrowserInvitation(db: Queryable, userId: string, invitation: string) {
  const token = newToken();
  const tokenDigest = browserTokenDigest(token);
  const row = (await db.query<{ user_id: string }>(
    `UPDATE browser_connectors b
     SET token_digest=$1, invite_digest=NULL, invite_expires_at=NULL
     FROM users u
     WHERE b.user_id=$2 AND b.invite_digest=$3 AND b.invite_expires_at>now()
       AND u.id=b.user_id AND u.status='active'
     RETURNING b.user_id`, [tokenDigest, userId, browserTokenDigest(invitation)],
  )).rows[0];
  return row && { binding: { userId: row.user_id, tokenDigest }, token };
}

/** Hold the binding during one browser exchange, so an older request can't reattach after revoke. */
export async function authenticateBrowser(db: Queryable, userId: string, token: string): Promise<BrowserBinding | undefined> {
  const tokenDigest = browserTokenDigest(token);
  const row = (await db.query<{ user_id: string }>(
    `SELECT b.user_id FROM browser_connectors b JOIN users u ON u.id=b.user_id
     WHERE b.user_id=$1 AND b.token_digest=$2 AND u.status='active' FOR SHARE OF b`, [userId, tokenDigest],
  )).rows[0];
  return row && { userId: row.user_id, tokenDigest };
}

export async function browserBindingDigest(db: Queryable, userId: string, lock = false) {
  const row = (await db.query<{ token_digest: string | null }>(
    `SELECT b.token_digest FROM browser_connectors b JOIN users u ON u.id=b.user_id
     WHERE b.user_id=$1 AND u.status='active' ${lock ? 'FOR SHARE OF b' : ''}`, [userId],
  )).rows[0];
  return row?.token_digest ?? null;
}
