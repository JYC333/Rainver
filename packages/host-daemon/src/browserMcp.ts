// Dedicated stdio child. The public contextGetter pins the MCP backend to
// one approved connection even if the backend is recreated by Playwright.
import { createRequire } from 'node:module';

for (const key of Object.keys(process.env)) {
  if (/^(PLAYWRIGHT_|PWTEST_|DEBUG$)/i.test(key)) delete process.env[key];
}
const load = createRequire(import.meta.url);
const official = createRequire(load.resolve('@playwright/mcp'));
const { createConnection } = load('@playwright/mcp') as typeof import('@playwright/mcp');
const { chromium } = official('playwright-core');
// Use the same stdio implementation shipped with the pinned extension backend.
const { StdioServerTransport } = official('playwright-core/lib/utilsBundle');
const [, , endpoint, group] = process.argv;
if (endpoint === '--version') {
  console.log('Version ' + load('@playwright/mcp/package.json').version);
  process.exit(0);
}
if (!endpoint?.startsWith('extension://') || !group) process.exit(1);

async function connect() {
  const browser = await chromium.connectOverCDP(endpoint, {
    noDefaults: true,
    timeout: 30_000,
    headers: {
      'x-playwright-extension-client-name': 'Rainver',
      'x-playwright-extension-tab-group-title': group,
      'x-playwright-extension-background': 'true',
    },
  });
  browser.once('disconnected', () => process.exit(0));
  return browser.contexts()[0];
}

let approved: ReturnType<typeof connect> | undefined;
const server = await createConnection(
  {
    background: true,
    webmcp: false,
    codegen: 'none',
    snapshot: { mode: 'none' },
    outputDir: process.cwd(),
  },
  () => (approved ??= connect()),
);
process.stdin.once('end', () => process.exit(0));
await server.connect(new StdioServerTransport());
