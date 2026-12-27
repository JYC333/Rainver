import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { requireCurrentWebDist, webRoot } from './webDist.js';

/** What a GET of one exact path gets, read anew for each request. */
export type FixtureAnswers = Readonly<Record<string, () => { readonly status?: number; readonly body: unknown }>>;

/**
 * The built web app at a port of the test's own, with `/api` answered by its server.
 * A development server would send every module by itself on each page load, and
 * several at once share one dependency cache.
 *
 * `answers` stands in for modules the test's server does not have. Prefer it to a `page.route`
 * that stays: Playwright turns the browser's HTTP cache off while a page has a route, so every
 * page load would fetch and compile the whole app again.
 */
export async function serveBuiltWeb(port: number, api: string, answers: FixtureAnswers = {}): Promise<{ readonly url: string; close(): Promise<void> }> {
  await requireCurrentWebDist();
  const { preview } = await import(pathToFileURL(join(webRoot, 'node_modules/vite/dist/node/index.js')).href);
  const server = await preview({ root: webRoot, configFile: false, preview: {
    host: '127.0.0.1', port, strictPort: true,
    proxy: { '/api': { target: api, changeOrigin: true, xfwd: true } },
  }, plugins: [{ name: 'fixture-answers', configurePreviewServer(preview: any) {
    preview.middlewares.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname;
      const answer = request.method === 'GET' && Object.hasOwn(answers, path) ? answers[path] : undefined;
      if (!answer) return next();
      const { status = 200, body } = answer();
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    });
  } }] });
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

/** Who is signed in, for a server without the account module. */
export function signedInPerson(signedIn: () => {
  readonly userId: string; readonly spaceId: string; readonly spaceType: string; readonly role: string; readonly displayName?: string;
}): FixtureAnswers {
  return {
    '/api/v1/me': () => {
      const { userId, spaceId, displayName = 'Fixture person' } = signedIn();
      return { body: { id: userId, email: 'fixture@test.invalid', display_name: displayName, default_space_id: spaceId, created_at: new Date().toISOString(), avatar_url: null, last_login_at: null } };
    },
    '/api/v1/me/spaces': () => {
      const { spaceId, spaceType, role } = signedIn();
      return { body: [{ id: spaceId, name: 'Test Space', type: spaceType, role, status: 'active' }] };
    },
  };
}
