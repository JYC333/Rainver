import type { FastifyReply, FastifyRequest } from "fastify";
import { getCookies } from "better-auth/cookies";
import type { ServerConfig } from "../../config.js";
import type { AuthenticatedIdentity } from "../../gateway/requestContext.js";
import { getDbPool, type Pool } from "../../db/pool.js";
import { createBetterAuth } from "./betterAuth.js";
import { hashOpaqueToken } from "./securityPolicy.js";
import { activeBrowserSession, refreshCookiesForBrowser } from "./browserAccounts.js";
import type { Queryable } from "../routeUtils/common.js";

const API_KEYS_NOT_IMPLEMENTED = "API key storage is not in the canonical schema (ApiKey is deferred).";

/**
 * `setCookies` carries whatever Better Auth set while validating the session
 * — a sliding-window refresh of the session cookie, with its own expiry,
 * `Secure`, `HttpOnly` and `SameSite` flags — for the route to forward on its
 * own response. Better Auth decides when a session is refreshed; nothing here
 * writes a session of its own.
 */
export type IntrospectionResult =
  | { ok: true; spaceId: string; userId: string; sessionId?: string; setCookies?: readonly string[] }
  | { ok: false; reason: "denied" | "unavailable" | "contract_violation"; statusCode: number; body: string };
/** Receives Better Auth's refreshed session cookies for a response that carries no `resolveIdentity`. */
export type SessionRefreshSink = (setCookies: readonly string[]) => void;
export function sessionRefreshSink(reply: FastifyReply): SessionRefreshSink {
  return (setCookies) => {
    // With a browser account jar the refresh lands on the active entry's own
    // cookie only, so a late response cannot switch the browser's account.
    const cookies = reply.request ? refreshCookiesForBrowser(reply.request, setCookies) : [...setCookies];
    if (cookies.length) reply.header("set-cookie", cookies);
  };
}
/** `default_space_id`: the Space a session lands in when it names none — the person's own personal Space, else their oldest active membership. */
export interface CurrentUser { id: string; email: string | null; display_name: string; avatar_url: string | null; is_instance_admin: boolean; default_space_id: string | null; created_at: string; last_login_at: string | null }
export interface UserSpace { id: string; name: string; type: string; role: string; oversight_mode: string; egress_notifications_enabled: boolean; member_count: number; created_at: string; updated_at: string }
export interface SpaceView extends UserSpace { created_by_user_id: string | null }
export interface AuthFailure { statusCode: number; detail: string }

/** The repository surface consumed by protected product modules. */
export interface AuthRepository {
  resolveIdentity(input: { authorization?: string; sessionToken?: string; requestedSpaceId?: string }): Promise<IntrospectionResult>;
  getCurrentUser(sessionToken?: string, refresh?: SessionRefreshSink): Promise<CurrentUser | AuthFailure>;
  /** The session row behind a cookie, for a route that binds something to the session itself. A fake without sessions leaves it out. */
  currentSession?(sessionToken?: string, refresh?: SessionRefreshSink): Promise<{ id: string; user_id: string } | null>;
  getUserSpaces(userId: string): Promise<UserSpace[]>;
  getSpaceForUser(userId: string, spaceId: string): Promise<SpaceView | AuthFailure | null>;
  logout(sessionToken?: string): Promise<void>;
}

type BetterAuthInstance = ReturnType<typeof createBetterAuth>;
export interface AuthRuntime { auth: BetterAuthInstance; repository: PgAuthRepository; pool: Pool }

let repositoryOverride: AuthRepository | null = null;
let identityOverride:
  | (AuthenticatedIdentity & { sessionId?: string })
  | ((request: FastifyRequest) => Promise<(AuthenticatedIdentity & { sessionId?: string }) | null> | (AuthenticatedIdentity & { sessionId?: string }) | null)
  | null = null;
let compositionRuntime: AuthRuntime | null = null;

export function __setAuthRepositoryForTests(repository: AuthRepository | null): void { repositoryOverride = repository }
export function __setAuthIdentityForTests(identity: typeof identityOverride): void { identityOverride = identity }

/** Bound once by the server composition root; it is not a secret-key cache. */
export function setAuthRuntimeForComposition(runtime: AuthRuntime | null): void { compositionRuntime = runtime }
export function createAuthRuntime(config: ServerConfig): AuthRuntime | null {
  if (!config.databaseUrl || !config.betterAuthSecret) return null;
  const pool = getDbPool(config.databaseUrl);
  const auth = createBetterAuth(config, pool);
  return { auth, pool, repository: new PgAuthRepository(pool, config.instanceAdminEmail, auth) };
}
export function authRepositoryFromConfig(config: ServerConfig): AuthRepository | null {
  if (repositoryOverride) return repositoryOverride;
  if (compositionRuntime) return compositionRuntime.repository;
  if (!config.databaseUrl) return null;
  return new PgAuthRepository(getDbPool(config.databaseUrl), config.instanceAdminEmail);
}

/**
 * Resolves the request's identity. With `reply`, any session cookie Better
 * Auth refreshed while validating is set on the response, so the sliding
 * window reaches the browser from every route that resolves identity.
 */
/** `spaceId` is a Space an adapter's URL names; a header or query naming a different one is refused. */
export async function introspectIdentity(config: ServerConfig, request: FastifyRequest, reply?: FastifyReply, spaceId?: string): Promise<IntrospectionResult> {
  if (identityOverride) {
    const value = typeof identityOverride === "function" ? await identityOverride(request) : identityOverride;
    if (value) return { ok: true, spaceId: value.spaceId, userId: value.userId, sessionId: value.sessionId ?? "", setCookies: [] };
  }
  const repository = authRepositoryFromConfig(config);
  if (!repository) return { ok: false, reason: "unavailable", statusCode: 502, body: "" };
  const query = request.query as Record<string, unknown> | undefined;
  const requestedSpaceHeader = headerValue(request.headers["x-rainver-space-id"]);
  const selected = requestedSpaceHeader ?? (typeof query?.space_id === "string" ? query.space_id : undefined);
  if (spaceId !== undefined && selected !== undefined && selected !== spaceId) return { ok: false, reason: "denied", statusCode: 404, body: authFailureBody("Not found") };
  const identity = await repository.resolveIdentity({ authorization: headerValue(request.headers.authorization), sessionToken: sessionTokenFromRequest(request), requestedSpaceId: spaceId ?? selected });
  if (identity.ok && reply) sessionRefreshSink(reply)(identity.setCookies ?? []);
  return identity;
}
/** The signed-in person by session alone, with the Space a session lands in, or none when they have no active Space. */
export async function introspectSessionPerson(config:ServerConfig,request:FastifyRequest,reply:FastifyReply):Promise<{ok:true;userId:string;spaceId:string|null}|Extract<IntrospectionResult,{ok:false}>>{
  if(identityOverride){const value=typeof identityOverride==='function'?await identityOverride(request):identityOverride;if(value)return {ok:true,userId:value.userId,spaceId:value.spaceId};}
  const repository=authRepositoryFromConfig(config);
  if(!repository)return {ok:false,reason:'unavailable',statusCode:502,body:''};
  if(headerValue(request.headers.authorization)?.startsWith('Bearer '))return {ok:false,reason:'denied',statusCode:501,body:authFailureBody(API_KEYS_NOT_IMPLEMENTED)};
  const user=await repository.getCurrentUser(sessionTokenFromRequest(request),sessionRefreshSink(reply));
  if('statusCode' in user)return {ok:false,reason:'denied',statusCode:user.statusCode,body:authFailureBody(user.detail)};
  return {ok:true,userId:user.id,spaceId:user.default_space_id??null};
}
/** Session identity for the named person-scoped operations; ignores browsed Space. */
export async function introspectPersonIdentity(config:ServerConfig,request:FastifyRequest,reply:FastifyReply):Promise<IntrospectionResult>{
  const person=await introspectSessionPerson(config,request,reply);
  if(!person.ok)return person;
  // This is only the transport's locator. Core independently resolves canonical storage.
  if(!person.spaceId)return {ok:false,reason:'denied',statusCode:404,body:authFailureBody('Not found')};
  return {ok:true,userId:person.userId,spaceId:person.spaceId};
}
export function sessionCookieName(config: ServerConfig): string { return getCookies({ baseURL: config.frontendUrl }).sessionToken.name }
/** The signed session cookie value this request acts as: the browser's selected account (`browserAccounts.ts`). */
export function sessionTokenFromRequest(request: FastifyRequest): string | undefined {
  return activeBrowserSession(request)?.token;
}
function authFailureBody(detail: string): string { return JSON.stringify({ detail }) }
function headerValue(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value }
function logicalSessionToken(token: string): string { return token.split(".", 1)[0]! }
function asIso(value: Date | string | null): string | null { if (value === null) return null; return value instanceof Date ? value.toISOString() : new Date(value).toISOString() }
function isInstanceAdminEmail(email: string | null, admin: string | null): boolean { return Boolean(email && admin && email.trim().toLowerCase() === admin.trim().toLowerCase()) }

type UserRow = { id: string; email: string | null; display_name: string; avatar_url: string | null; status: string; created_at: Date | string; last_login_at: Date | string | null };
type SpaceRow = { id: string; name: string; type: string; role: string; created_by_user_id: string | null; oversight_mode: string; egress_notifications_enabled: boolean; created_at: Date | string; updated_at: Date | string; member_count?: string | number };
type SessionRow = { id: string; user_id: string; expires_at: Date | string };
type ValidatedSession = { row: SessionRow; setCookies: readonly string[] };
type QueryClient = { query<T = unknown>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }> };

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly pool: Queryable, private readonly instanceAdminEmail: string | null = null, private readonly auth?: BetterAuthInstance) {}
  async resolveIdentity(input: { authorization?: string; sessionToken?: string; requestedSpaceId?: string }): Promise<IntrospectionResult> {
    if (input.authorization?.startsWith("Bearer ")) return { ok: false, reason: "denied", statusCode: 501, body: authFailureBody(API_KEYS_NOT_IMPLEMENTED) };
    const validated = await this.validateSession(input.sessionToken);
    if (!validated) return { ok: false, reason: "denied", statusCode: 401, body: authFailureBody("Authentication required") };
    const session = validated.row;
    const user = await this.getUserRow(session.user_id);
    if (!user || user.status !== "active") return { ok: false, reason: "denied", statusCode: 401, body: authFailureBody("Authentication required") };
    const spaceId = input.requestedSpaceId ?? await this.selectDefaultSpace(user.id);
    if (!spaceId) return { ok: false, reason: "denied", statusCode: 403, body: authFailureBody("No active space selected") };
    if (!(await this.hasActiveMembership(user.id, spaceId))) return { ok: false, reason: "denied", statusCode: 403, body: authFailureBody("Not a member of this space") };
    return { ok: true, spaceId, userId: user.id, sessionId: session.id, setCookies: validated.setCookies };
  }
  async getCurrentUser(sessionToken?: string, refresh?: SessionRefreshSink): Promise<CurrentUser | AuthFailure> {
    const validated = await this.validateSession(sessionToken); if (!validated) return { statusCode: 401, detail: "Authentication required" };
    refresh?.(validated.setCookies);
    const user = await this.getUserRow(validated.row.user_id); if (!user || user.status !== "active") return { statusCode: 401, detail: "Authentication required" };
    return currentUserFromRow(user, this.instanceAdminEmail, await this.selectDefaultSpace(user.id));
  }
  async currentSession(sessionToken?: string, refresh?: SessionRefreshSink): Promise<{ id: string; user_id: string } | null> {
    const validated = await this.validateSession(sessionToken); if (!validated) return null;
    refresh?.(validated.setCookies);
    return { id: validated.row.id, user_id: validated.row.user_id };
  }
  async getUserSpaces(userId: string): Promise<UserSpace[]> {
    const result = await this.pool.query<SpaceRow>(`SELECT s.id, s.name, s.type, m.role, s.created_by_user_id, s.oversight_mode,
      s.egress_notifications_enabled, s.created_at, s.updated_at,
      (SELECT count(*) FROM space_memberships active WHERE active.space_id = s.id AND active.status = 'active') AS member_count
      FROM space_memberships m JOIN spaces s ON s.id = m.space_id WHERE m.user_id = $1 AND m.status = 'active' ORDER BY m.created_at ASC, m.id ASC`, [userId]);
    return result.rows.map(spaceFromRow);
  }
  async getSpaceForUser(userId: string, spaceId: string): Promise<SpaceView | AuthFailure | null> {
    const result = await this.pool.query<SpaceRow>(`SELECT s.id, s.name, s.type, m.role, s.created_by_user_id, s.oversight_mode,
      s.egress_notifications_enabled, s.created_at, s.updated_at,
      (SELECT count(*) FROM space_memberships active WHERE active.space_id = s.id AND active.status = 'active') AS member_count
      FROM spaces s JOIN space_memberships m ON m.space_id = s.id WHERE s.id = $1 AND m.user_id = $2 AND m.status = 'active' LIMIT 1`, [spaceId, userId]);
    if (result.rows[0]) return { ...spaceFromRow(result.rows[0]), created_by_user_id: result.rows[0].created_by_user_id };
    // A Space this person is not an active member of reads as absent: a 403
    // here would tell any signed-in user which Space ids exist.
    return null;
  }
  async logout(sessionToken?: string): Promise<void> { if (sessionToken) await this.pool.query("DELETE FROM user_sessions WHERE token_hash = $1", [hashOpaqueToken(logicalSessionToken(sessionToken))]) }

  private async validateSession(token?: string): Promise<ValidatedSession | null> {
    if (!token) return null;
    if (this.auth) {
      // Better Auth is the only judge of a cookie it issued: it checks the
      // signature, which the raw-token read below cannot. A cookie it rejects
      // is not a session, however the raw token in front of the signature
      // was obtained. It is also the only writer of a session: when the
      // sliding window (`session.updateAge`) has it refresh the session, the
      // refreshed cookie comes back in `headers` and the route forwards it.
      try {
        const result = await this.auth.api.getSession({
          headers: new Headers({ cookie: `${getCookies(this.auth.options).sessionToken.name}=${encodeURIComponent(token)}` }),
          returnHeaders: true,
        });
        const session = result.response;
        if (session?.session?.userId) {
          return {
            row: { id: session.session.id, user_id: session.session.userId, expires_at: session.session.expiresAt },
            setCookies: setCookiesOf(result.headers),
          };
        }
      } catch { /* an unreadable cookie is no session */ }
      return null;
    }
    const result = await this.pool.query<SessionRow>("SELECT id, user_id, expires_at FROM user_sessions WHERE token_hash = $1 LIMIT 1", [hashOpaqueToken(logicalSessionToken(token))]);
    const row = result.rows[0]; if (!row || new Date(row.expires_at).getTime() <= Date.now()) return null;
    await this.pool.query("UPDATE user_sessions SET updated_at = now() WHERE id = $1", [row.id]); return { row, setCookies: [] };
  }
  private async getUserRow(userId: string, client: QueryClient = this.pool as unknown as QueryClient): Promise<UserRow | null> { const result = await client.query<UserRow>("SELECT id, email, display_name, avatar_url, status, created_at, last_login_at FROM users WHERE id = $1 LIMIT 1", [userId]); return result.rows[0] ?? null }
  private async hasActiveMembership(userId: string, spaceId: string): Promise<boolean> { const result = await this.pool.query("SELECT 1 FROM space_memberships WHERE user_id = $1 AND space_id = $2 AND status = 'active' LIMIT 1", [userId, spaceId]); return Boolean(result.rowCount) }
  // The person's own personal Space is the one they own; a personal Space
  // someone else owns is never their default, whatever its age.
  private async selectDefaultSpace(userId: string): Promise<string | null> { const result = await this.pool.query<{ space_id: string }>(`SELECT m.space_id FROM space_memberships m JOIN spaces s ON s.id = m.space_id WHERE m.user_id = $1 AND m.status = 'active' ORDER BY (s.type = 'personal' AND m.role = 'owner') DESC, m.created_at ASC, m.id ASC LIMIT 1`, [userId]); return result.rows[0]?.space_id ?? null }
}

/** Every cookie a Better Auth response set, each with its own attributes intact. */
function setCookiesOf(headers: Headers | undefined): readonly string[] {
  if (!headers) return [];
  const all = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.();
  if (all?.length) return all;
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function spaceFromRow(row: SpaceRow): UserSpace { return { id: row.id, name: row.name, type: row.type, role: row.role, oversight_mode: row.oversight_mode, egress_notifications_enabled: row.egress_notifications_enabled, member_count: Number(row.member_count ?? 1), created_at: asIso(row.created_at)!, updated_at: asIso(row.updated_at)! } }
function currentUserFromRow(user: UserRow, admin: string | null, defaultSpaceId: string | null): CurrentUser { return { id: user.id, email: user.email, display_name: user.display_name, avatar_url: user.avatar_url, is_instance_admin: isInstanceAdminEmail(user.email, admin), default_space_id: defaultSpaceId, created_at: asIso(user.created_at)!, last_login_at: asIso(user.last_login_at) } }
