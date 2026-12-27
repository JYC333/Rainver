import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { frontendHeaders } from "./support/frontendHeaders.js";

// The production web image is the only public entrypoint of a hosted
// instance, so what its nginx forwards to the server is a security boundary
// as much as a routing table. The daemon's WebSocket path must be forwarded.
// Do not let it fall through to the SPA fallback. Pairing would die with a
// 1006 before hello.
const repoRoot = join(import.meta.dirname, "..", "..");
const webDir = join(repoRoot, "apps", "web");
const nginxConf = readFileSync(join(webDir, "nginx.conf"), "utf8");
const securityHeaders = readFileSync(join(webDir, "security-headers.conf"), "utf8");
const HEADERS_INCLUDE = "include /etc/nginx/security-headers.conf;";

function locationBlock(matcher: string): string {
  const start = nginxConf.indexOf(`location ${matcher} {`);
  expect(start, `no location block for ${matcher}`).toBeGreaterThan(-1);
  return nginxConf.slice(start, nginxConf.indexOf("\n    }", start));
}

const scriptSrc = (path: string) =>
  (/script-src ([^;]+);/.exec(frontendHeaders(path)["content-security-policy"]!)?.[1] ?? "").split(/\s+/).filter(Boolean);

describe("production nginx proxy", () => {
  it("forwards the API with WebSocket upgrade to the server service", () => {
    const api = locationBlock("/api/");
    expect(api).toContain("proxy_pass http://server:8010;");
    expect(api).toContain('proxy_set_header Connection "upgrade";');
  });

  it("forwards the paired-host daemon WebSocket by exact path", () => {
    const ws = locationBlock("= /internal/hosts/ws");
    expect(ws).toContain("proxy_pass http://server:8010;");
    expect(ws).toContain("proxy_set_header Upgrade $http_upgrade;");
    expect(ws).toContain('proxy_set_header Connection "upgrade";');
  });

  it("never lets the app shell or the service worker be cached", () => {
    expect(locationBlock("= /index.html")).toContain('add_header Cache-Control "no-cache";');
    expect(locationBlock("= /sw.js")).toContain("no-store");
    expect(locationBlock("/assets/")).toContain("immutable");
  });

  it("keeps the web release stream on the static frontend's connection without buffering or credentials", () => {
    const stream = locationBlock("= /web-release/stream");
    expect(stream).toContain("proxy_pass http://server:8010/api/v1/server/web-release/stream;");
    expect(stream).toContain("proxy_buffering off;");
    expect(stream).toContain("gzip off;");
    expect(stream).toContain('proxy_set_header Cookie "";');
    expect(stream).toContain('proxy_set_header Authorization "";');
    expect(locationBlock("= /version.json")).toContain('add_header Cache-Control "no-store";');
  });

  it("bounds graceful frontend replacement below the default Compose stop timeout", () => {
    const image = readFileSync(join(webDir, "Dockerfile"), "utf8");
    expect(image).toContain('CMD ["nginx", "-g", "daemon off; worker_shutdown_timeout 3s;"]');
  });

  it("serves a missing hashed asset from the previous build only, never the app shell", () => {
    expect(locationBlock("/assets/")).toContain("try_files $uri @previous_build_assets;");
    const previous = locationBlock("@previous_build_assets");
    expect(previous).toContain("root /run/rainver-web/previous;");
    expect(previous).toContain("try_files $uri =404;");
    expect(previous).toContain("immutable");
    for (const mode of ["test", "prod"]) {
      const compose = readFileSync(join(repoRoot, "ops", "compose", `docker-compose.${mode}.yml`), "utf8");
      const frontend = compose.slice(compose.indexOf("\n  frontend:"), compose.indexOf("\n  deployer:"));
      expect(frontend, mode).toContain("- frontend-previous-assets:/var/cache/rainver-web");
    }
    expect(readFileSync(join(webDir, "Dockerfile"), "utf8")).toContain("/docker-entrypoint.d/40-rainver-retain-previous-assets.sh");
  });

  it("compresses static text but never a proxied server response", () => {
    const server = nginxConf.slice(0, nginxConf.indexOf("    location "));
    expect(server).toContain("gzip on;");
    expect(server).toMatch(/gzip_types[^;]*application\/javascript[^;]*;/);
    expect(server).toMatch(/gzip_types[^;]*text\/css[^;]*;/);
    // Many reverse proxies in front of this container speak HTTP/1.0 or add Via.
    expect(server).toContain("gzip_http_version 1.0;");
    expect(server).toContain("gzip_proxied any;");
    // Authenticated responses that reflect request input stay uncompressed (BREACH).
    const proxied = [...nginxConf.matchAll(/location\s+(=\s+)?(\S+)\s*\{/g)].map((m) => `${m[1] ?? ""}${m[2]}`)
      .filter((location) => locationBlock(location).includes("proxy_pass"));
    expect(proxied).toEqual(expect.arrayContaining(["/api/", "= /internal/hosts/ws", "= /web-release/stream"]));
    for (const location of proxied) expect(locationBlock(location), location).toContain("gzip off;");
  });

  it("exposes nothing else under /internal", () => {
    const internalLocations = [...nginxConf.matchAll(/location\s+(=\s+)?(\S*\/internal\S*)\s*\{/g)].map((m) => `${m[1] ?? ""}${m[2]}`);
    expect(internalLocations).toEqual(["= /internal/hosts/ws"]);
  });

  it("sends browser security headers on the public shell", () => {
    expect(securityHeaders).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(securityHeaders).toContain('add_header X-Frame-Options "DENY" always;');
    expect(securityHeaders).toContain("Content-Security-Policy");
    expect(securityHeaders).toContain("frame-ancestors 'none'");
    expect(securityHeaders).toContain("Cross-Origin-Opener-Policy");
    expect(securityHeaders).toContain("Permissions-Policy");
  });

  /**
   * nginx *replaces* rather than inherits the `add_header` set as soon as a
   * location adds one of its own, so a location that sets a cache header and
   * forgets the security set serves the app shell with no CSP at all. Every
   * such location includes the one file. Do not keep a second copy of the
   * header set.
   */
  it("repeats that set in every location that sets a header of its own", () => {
    expect(nginxConf).toContain(HEADERS_INCLUDE);
    const locations = [...nginxConf.matchAll(/location\s+(=\s+)?(\S+)\s*\{/g)].map((m) => `${m[1] ?? ""}${m[2]}`);
    for (const matcher of locations) {
      const block = locationBlock(matcher);
      if (!block.includes("add_header")) continue;
      expect(block, matcher).toContain(HEADERS_INCLUDE);
    }
  });

  /**
   * An `<img>` the page did not choose is a zero-click request to whatever host
   * a model named. Chat markdown renders an external image as a link instead
   * (D5), and this is the half that holds if a renderer ever slips.
   */
  it("keeps http and wildcards out of img-src, and every bare scheme out of the rest", () => {
    // `img-src https:` is deliberate and is the one place a bare scheme is
    // allowed. The Library reader renders captured articles with their own
    // remote images, so the *renderer* is the boundary for a model-authored
    // document, not this header — see `safeMarkdown.tsx` and
    // `ReadOnlyTiptapReader`'s `remoteImages`. `http:` stays out: a captured
    // article's images are https or they do not load.
    const imgSrc = (/img-src ([^;]+);/.exec(securityHeaders)?.[1] ?? "").split(/\s+/).filter(Boolean);
    expect(imgSrc.length).toBeGreaterThan(0);
    for (const source of ["http:", "*", "'unsafe-inline'"]) {
      expect(imgSrc, source).not.toContain(source);
    }
    expect(imgSrc).toContain("'self'");
    // An inline `<script>` must stay unrunnable. Otherwise it comes back
    // silently and works in dev while doing nothing in production.
    expect(scriptSrc("/index.html")).toEqual(["'self'"]);
    // Nowhere but img-src may take a bare scheme.
    for (const directive of ["connect-src", "font-src", "frame-src", "object-src", "worker-src"]) {
      const sources = (new RegExp(`${directive} ([^;]+);`).exec(securityHeaders)?.[1] ?? "").split(/\s+/).filter(Boolean);
      for (const bad of ["https:", "http:", "*"]) {
        expect(sources, `${directive} ${bad}`).not.toContain(bad);
      }
    }
  });

  // Offline Notes runs SQLite in a dedicated worker. It compiles WebAssembly
  // under the policy of its own script response, so first use failed in
  // production while dev and header-less fixtures worked.
  it("lets only the SQLite worker script compile WebAssembly", () => {
    expect(scriptSrc("/assets/sqlite.worker-DfW7_j-r.js")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    for (const path of ["/", "/index.html", "/sw.js", "/theme.js", "/notes-static-1.js", "/assets/index-DfW7fjwr.js",
      "/assets/sqlite3-worker1-B5SCQ7OI.js", "/assets/sqlite3-1OfyVWLO.wasm", "/assets/other-sqlite.worker-DfW7fjwr.js",
      "/assets/sqlite.worker-DfW7fjwr.js.map", "/assets/x/sqlite.worker-DfW7fjwr.js", "/api/assets/sqlite.worker-DfW7fjwr.js"]) {
      expect(scriptSrc(path), path).toEqual(["'self'"]);
    }
    const worker = frontendHeaders("/assets/sqlite.worker-DfW7fjwr.js");
    expect({ ...worker, "content-security-policy": worker["content-security-policy"]!.replace(" 'wasm-unsafe-eval'", "") })
      .toEqual(frontendHeaders("/index.html"));
    // Neither file may grant JavaScript eval or inline scripts on any path.
    for (const conf of [securityHeaders, nginxConf]) {
      expect(conf.replace(/^\s*#.*$/gm, "")).not.toMatch(/(?<!wasm-)unsafe-eval|script-src[^;]*unsafe-inline/);
    }
  });

  // Caches keep an immutable script with the headers it arrived with. The
  // worker's address therefore has to change with its policy, or an installed
  // app keeps the refused one until the person clears site data.
  it("gives the SQLite worker a new address when only its response policy changes", async () => {
    const webRequire = createRequire(join(webDir, "package.json"));
    const { build } = await import(pathToFileURL(webRequire.resolve("vite")).href);
    const { sqliteWorkerAddress, sqliteWorkerPolicy } = await import(pathToFileURL(join(webDir, "sqliteWorkerAddress.ts")).href);
    const policy: string = sqliteWorkerPolicy(webDir);
    expect(policy).toContain("add_header Content-Security-Policy");
    expect(policy).toContain("'wasm-unsafe-eval'");
    const names = async (served: string) => {
      const [{ output }] = await build({
        root: webDir, configFile: false, logLevel: "silent",
        worker: { format: "es", plugins: () => [sqliteWorkerAddress(served)] },
        build: { write: false, lib: { entry: "src/modules/knowledge/offline/store.ts", formats: ["es"] } },
      }) as [{ output: { fileName: string }[] }];
      const assets = output.map((file) => file.fileName).filter((file) => file.startsWith("assets/")).sort();
      const worker = assets.find((file) => file.includes("sqlite.worker"))!;
      return { worker, rest: assets.filter((file) => file !== worker) };
    };
    const first = await names(policy);
    expect(scriptSrc("/" + first.worker)).toContain("'wasm-unsafe-eval'");
    expect(await names(policy)).toEqual(first);
    const changed = await names(policy.replace("connect-src 'self'", "connect-src 'none'"));
    expect(changed.worker).not.toBe(first.worker);
    expect(changed.rest).toEqual(first.rest);
  });
});
