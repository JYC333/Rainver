import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";

const host = "127.0.0.1";
const name = "proxy_session";
/** Text only the proxy's own pages contain, to find one that reached a cache. */
export const signInPage = "Sign in to continue to this site";

/**
 * A sign-in proxy that covers the whole site, static files included, the way
 * an access gateway does. A request without its current cookie never reaches
 * `upstreamPort`. It gets a redirect to a page that answers 200 on the same
 * origin (the easiest one to mistake for a file) or a plain 403.
 */
export async function startSignInProxy(upstreamPort: number, port: number) {
  let server: Server | undefined;
  let session = randomUUID();
  let refusal: 302 | 403 = 302;
  const refused: string[] = [];
  const proxy = {
    origin: `http://${host}:${port}`,
    /** Paths turned away since the last `expire`, with the cookie missing or stale. */
    refused,
    /** The cookie a person gets by signing in. It outlives a browser restart. */
    cookie: () => ({
      name, value: session, domain: host, path: "/", httpOnly: true, sameSite: "Lax" as const,
      expires: Math.floor(Date.now() / 1000) + 3600,
    }),
    /** Ends every session. Browsers keep sending the cookie they hold. */
    expire(status: 302 | 403) { session = randomUUID(); refusal = status; refused.length = 0; },
    refuseWith(status: 302 | 403) { refusal = status; refused.length = 0; },
    async open() {
      const next = createServer((incoming, outgoing) => {
        const path = incoming.url ?? "/";
        if (path === "/proxy-sign-in") {
          outgoing.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<title>${signInPage}</title>`);
          return;
        }
        if (!incoming.headers.cookie?.split("; ").includes(`${name}=${session}`)) {
          refused.push(path);
          incoming.resume();
          outgoing.writeHead(refusal, refusal === 302 ? { location: "/proxy-sign-in" } : { "content-type": "text/html" })
            .end(refusal === 302 ? undefined : `<title>${signInPage}</title>`);
          return;
        }
        const forwarded = httpRequest({ host, port: upstreamPort, path, method: incoming.method, headers: incoming.headers }, (answer) => {
          outgoing.writeHead(answer.statusCode!, answer.rawHeaders);
          answer.pipe(outgoing);
        });
        forwarded.on("error", () => { if (outgoing.headersSent) outgoing.destroy(); else outgoing.writeHead(502).end(); });
        outgoing.on("close", () => forwarded.destroy());
        incoming.pipe(forwarded);
      });
      await new Promise<void>((done, fail) => next.once("error", fail).listen(port, host, done));
      server = next;
    },
    /** Refuses connections, so a browser is without a network rather than signed out. */
    async close() {
      const current = server;
      server = undefined;
      if (!current) return;
      await new Promise<void>((done) => { current.close(() => done()); current.closeAllConnections(); });
    },
  };
  await proxy.open();
  return proxy;
}
