import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

const root = "/work/repo/apps/web";
const outputs = "/out";
const maxPngBytes = 2 * 1024 * 1024;

const requireApp = createRequire(join(root, "package.json"));

function vite() {
  return import(pathToFileURL(join(dirname(requireApp.resolve("vite/package.json")), "dist/node/index.js")));
}

async function build() {
  process.chdir(root);
  // Keep the same project config and production build. Skip gzip-size reporting,
  // which compresses the output in parallel and can exceed the job's memory budget.
  const { build: buildWeb } = await vite();
  await buildWeb({ root, build: { reportCompressedSize: false } });
}

async function capture() {
  const { chromium } = requireApp("playwright-core");
  const { preview } = await vite();
  const server = await preview({ root, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
  try {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const target = new URL(process.env.RAINVER_VERIFICATION_BROWSER_PATH, origin);
    if (target.origin !== origin) throw new Error("Verification URL left its preview origin");
    const browser = await chromium.launch({
      executablePath: process.env.RAINVER_VERIFICATION_BROWSER,
      // Chromium shares the disposable, unprivileged, networkless container.
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    try {
      for (const [name, viewport] of Object.entries({ desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } })) {
        const page = await browser.newPage({ viewport, isMobile: name === "mobile", hasTouch: name === "mobile" });
        await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        try {
          const errors = [];
          page.on("pageerror", error => errors.push(error.message));
          const response = await page.goto(target.href, { waitUntil: "networkidle", timeout: 30_000 });
          await page.screenshot({ path: join(outputs, name + ".png"), timeout: 15_000, animations: "disabled" });
          if (!response?.ok()) throw new Error(`Preview returned HTTP ${response?.status() ?? "unknown"}`);
          if (errors.length) throw new Error(`Uncaught browser error: ${errors[0]}`);
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise(resolve => server.httpServer.close(resolve));
  }
}

async function collect() {
  const names = (await readdir(outputs)).sort().filter(name => /^[a-z0-9_-]{1,64}\.png$/.test(name));
  let sent = 0;
  for (const name of names) {
    if (sent === 4) break;
    const path = join(outputs, name);
    if (!(await lstat(path)).isFile()) continue;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const { size } = await handle.stat();
      if (size < 24 || size > maxPngBytes) continue;
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== size) continue;
      const frame = `RAINVER_VERIFICATION_SCREENSHOT ${name} ${bytes.toString("base64")}\n`;
      if (!process.stdout.write(frame)) await once(process.stdout, "drain");
      sent++;
    } finally {
      await handle.close();
    }
  }
}

if (process.argv[2] === "build") await build();
else if (process.argv[2] === "capture") await capture();
else if (process.argv[2] === "collect") await collect();
else throw new Error("Unknown verification action");
