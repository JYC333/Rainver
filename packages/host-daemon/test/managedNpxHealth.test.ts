import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { confirmedManagedInstall, installTool } from "../src/tools.js";

it.skipIf(process.platform === "win32")("probes an npm ACP entry exactly as launched, before and after promotion", async () => {
  const root = await mkdtemp(join(tmpdir(), "rainver-npx-"));
  try {
    vi.stubEnv("RAINVER_HOST_CONFIG_DIR", root);
    vi.stubEnv("PATH", root);
    // Offline npm fixture. Like code-acp, the launcher requires acp as its first argument.
    const script = `
      if (process.argv.length !== 3 || process.argv[2] !== "acp") process.exit(1);
      process.stdin.once("data", data => {
        const { id, method } = JSON.parse(data);
        if (method !== "initialize") process.exit(2);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }));
      });
    `;
    await writeFile(join(root, "npm"), `#!${process.execPath}
      const fs = require("node:fs");
      const dir = "node_modules/@fixture/code-acp";
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dir + "/package.json", JSON.stringify({ bin: { "code-acp": "acp.js" } }));
      fs.writeFileSync(dir + "/acp.js", ${JSON.stringify(script)});
    `, { mode: 0o755 });
    const frame = {
      request_id: "fixture", runtime_key: "acp_fixture", version: "1.0.0",
      distribution: { kind: "npx" as const, package: "@fixture/code-acp@1.0.0", args: ["acp"], env: {} },
      login: null, health_check_protocol: "acp" as const,
    };
    const manifest = await installTool(frame, () => {}, undefined, "install-id");
    expect(manifest.args).toEqual([expect.stringMatching(/acp\.js$/), "acp"]);
    expect(manifest.entry_args).toEqual([manifest.args[0]]);
    await expect(confirmedManagedInstall(frame, "install-id")).resolves.toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
