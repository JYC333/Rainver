import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GenericContainer, Wait } from "testcontainers";

const webDir = join(import.meta.dirname, "../../../apps/web");
const read = (name: string) => readFileSync(join(webDir, name), "utf8");
export const buildId = (dist: string) => (JSON.parse(readFileSync(join(dist, "version.json"), "utf8")) as { id: string }).id;

/**
 * The production frontend image without its build stage: the nginx image and
 * command from the Dockerfile, the shipped configuration and entrypoint hook,
 * and an already built `dist`. Only the listen address and the API port
 * differ, so it can run on the host network beside the test API.
 *
 * `previous` is a build an earlier container recorded in the asset store.
 * `policy: "before"` serves the headers from before the SQLite worker could
 * compile WebAssembly.
 */
export async function startNotesNginx(options: {
  port: number; apiPort: number; dist: string; previous?: string; policy?: "before";
}) {
  const { port, apiPort, dist, previous } = options;
  const dockerfile = read("Dockerfile");
  const image = /^FROM (nginx:\S+) AS prod$/m.exec(dockerfile)![1]!;
  const command = JSON.parse(/^CMD (\["nginx".*\])$/m.exec(dockerfile)![1]!) as string[];
  let conf = read("nginx.conf")
    .replace("listen 80;", `listen 127.0.0.1:${port};`)
    .replaceAll("http://server:8010", `http://server:${apiPort}`);
  if (options.policy === "before") conf = conf.replace(`" 'wasm-unsafe-eval'"`, `""`);
  const store = "/var/cache/rainver-web";
  const container = await new GenericContainer(image)
    .withNetworkMode("host")
    .withExtraHosts([{ host: "server", ipAddress: "127.0.0.1" }])
    .withCopyDirectoriesToContainer([
      { source: dist, target: "/usr/share/nginx/html" },
      ...(previous ? [{ source: join(previous, "assets"), target: `${store}/releases/${buildId(previous)}/assets` }] : []),
    ])
    .withCopyContentToContainer([
      { content: conf, target: "/etc/nginx/conf.d/default.conf" },
      { content: read("security-headers.conf"), target: "/etc/nginx/security-headers.conf" },
      { content: read("docker/retain-previous-assets.sh"), target: "/docker-entrypoint.d/40-rainver-retain-previous-assets.sh", mode: 0o755 },
      ...(previous ? [{ content: buildId(previous) + "\n", target: `${store}/order` }] : []),
    ])
    .withCommand(command)
    .withWaitStrategy(Wait.forLogMessage(/start worker process/))
    .start();
  return { origin: `http://127.0.0.1:${port}`, close: async () => { await container.stop(); } };
}
