import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Windows Node cannot rely on pnpm's Linux symlinks through a WSL UNC
// share. Stage only the pinned official MCP entry and its core in the session dir.
export function stageWindowsCli(
  dir: string,
  cli: string,
  child: string,
  translate = (path: string) =>
    execFileSync('/usr/bin/wslpath', ['-w', path], { encoding: 'utf8', timeout: 2000 }).trim(),
) {
  const core = dirname(createRequire(cli).resolve('playwright-core/package.json'));
  const modules = join(dir, 'node_modules');
  mkdirSync(modules);
  cpSync(core, join(modules, 'playwright-core'), { recursive: true });
  const mcp = join(modules, '@playwright', 'mcp');
  mkdirSync(mcp, { recursive: true });
  for (const file of ['index.js', 'package.json']) copyFileSync(join(dirname(cli), file), join(mcp, file));
  const entry = join(dir, 'browserMcp.mjs');
  copyFileSync(child, entry);
  return { entry: translate(entry), output: translate(dir) };
}
