import { BROWSER_CAPTURE_MAX_BASE64, BROWSER_PAGE_EXCHANGE, BrowserPageCommandSchema, BrowserPageExchangeSchema, type BrowserConnectorState } from '@rainver/protocol';
import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from '../../config.js';
import { dbPool, HttpError, jsonBody, parseBody, resolvePerson, sendRouteError, withQueryableTransaction } from '../routeUtils/common.js';
import { allowedBrowserPageOrigin, browserPageBridge } from '../runs/browserPageBridge.js';
import { browserPageRunAuthority } from '../runs/browserPageAuthority.js';
import { acceptBrowserInvitation, authenticateBrowser, browserTokenDigest, browserBindingDigest, issueBrowserInvitation } from './browserPairing.js';

const path = '/api/v1/me/connectors/browser';

export function registerBrowserConnectorRoutes(app: FastifyInstance, config: ServerConfig) {
  app.get(path, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    const state = (await dbPool(config).query<{ token_digest: string | null; pairing: boolean }>(
      'SELECT token_digest, invite_expires_at>now() AS pairing FROM browser_connectors WHERE user_id=$1',
      [person.userId],
    )).rows[0];
    const share = browserPageBridge.lookup(person.userId);
    const active = share && share.tokenDigest === state?.token_digest ? share : null;
    return {
      paired: Boolean(state?.token_digest),
      pairing: state?.pairing === true,
      tab_origin: active?.origin ?? null,
      share_id: active?.id ?? null,
    } satisfies BrowserConnectorState;
  });

  app.post(path + '/binding', async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    return issueBrowserInvitation(dbPool(config), person.userId);
  });

  app.delete(path, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    await withQueryableTransaction(dbPool(config), async db => {
      await db.query('DELETE FROM browser_connectors WHERE user_id=$1', [person.userId]);
      browserPageBridge.lookup(person.userId)?.close();
    });
    return reply.code(204).send();
  });

  app.post(path + '/page', async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const input = parseBody(BrowserPageCommandSchema, jsonBody(request));
      // Captured images go only to an Agent Run, whose Host keeps them as private files.
      if (input.action === 'capture') throw new HttpError(422, 'Capture is available to Agent Runs only.');
      const share = browserPageBridge.lookup(person.userId);
      if (!share || share.tokenDigest !== await browserBindingDigest(dbPool(config), person.userId)) {
        return { status: 'waiting_for_browser' };
      }
      const expectedShare = (request.query as { share_id?: string }).share_id;
      if (expectedShare !== undefined && expectedShare !== share.id) return { status: 'disconnected' };
      const result = await browserPageBridge.execute(share, input);
      if (share.tokenDigest !== await browserBindingDigest(dbPool(config), person.userId) ||
          browserPageBridge.lookup(person.userId) !== share) return { status: 'disconnected' };
      return result;
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // The relay request must come through a signed-in Rainver page. Its browser
  // credential must belong to that same person before it can attach or poll.
  // A capture result carries up to BROWSER_CAPTURE_MAX_BASE64 characters of image data.
  app.post(BROWSER_PAGE_EXCHANGE, { bodyLimit: BROWSER_CAPTURE_MAX_BASE64 + 128 * 1024 }, async (request, reply) => {
    const person = await resolvePerson(config, request, reply);
    if (!person) return reply;
    try {
      const input = parseBody(BrowserPageExchangeSchema, jsonBody(request));
      if ((input.interactive && !input.select) || ((input.focused_field || input.capture || input.masked_capture) && (input.select || input.disconnect || input.result)) || !allowedBrowserPageOrigin(input.origin) || [input.select, input.disconnect, input.result].filter(Boolean).length > 1) {
        throw new HttpError(422, 'Invalid browser exchange.');
      }
      if (!input.select && !input.disconnect && !input.result && (request.query as { wait?: string }).wait === '1') {
        const share = browserPageBridge.lookup(person.userId);
        if (share && share.tabId === input.tab_id && share.origin === input.origin && share.tokenDigest === browserTokenDigest(input.token)) {
          const controller = new AbortController();
          const closed = () => controller.abort();
          reply.raw.once('close', closed);
          try { await browserPageBridge.waitForCommand(share, controller.signal); }
          finally { reply.raw.off('close', closed); }
          if (controller.signal.aborted) return;
          const current = await resolvePerson(config, request, reply);
          if (!current) return reply;
          if (current.userId !== person.userId) throw new HttpError(403, 'Browser account changed.');
        }
      }
      const result = await withQueryableTransaction(dbPool(config), async db => {
        const existing = await authenticateBrowser(db, person.userId, input.token);
        const paired = !existing && input.select ? await acceptBrowserInvitation(db, person.userId, input.token) : undefined;
        const binding = existing ?? paired?.binding;
        if (!binding) throw new HttpError(403, 'Browser pairing is unavailable for this account.');
        const share = input.select
          ? browserPageBridge.select(binding, input.tab_id, input.origin, input.interactive)
          : browserPageBridge.lookup(binding.userId);
        if (!share || share.tokenDigest !== binding.tokenDigest ||
            share.tabId !== input.tab_id || share.origin !== input.origin) {
          if (input.select) throw new HttpError(429, 'Browser sharing is busy.');
          return null;
        }
        if (input.disconnect) {
          share.close();
          return { command: null };
        }
        if (input.select) return { command: null, supports_interaction: true, supports_interaction_feedback: true, supports_focused_field: true, supports_focused_field_poll: true, supports_wide_occurrence: true, supports_capture: true, supports_masked_capture: true, supports_continuation: true, supports_wait: true, ...(paired ? { session_token: paired.token } : {}) };
        const pending = share.pending;
        if (pending?.run && !await browserPageRunAuthority(db, pending.run)) pending.finish({ status: 'disconnected' });
        return browserPageBridge.exchange(share, input, pending);
      });
      return result ? reply.send(result) : reply.code(410).send({ detail: 'Browser tab sharing ended.' });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}
