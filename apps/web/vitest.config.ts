import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { endFirstWhenOutOfMemory, workerBudget } from '../../tools/vitest/workerBudget.mjs'
import react from '@vitejs/plugin-react'
import { bundledPluginAliases } from './bundledPluginDeps'

// Dedicated test config — avoids the Tailwind/PWA plugins used by the app build.
endFirstWhenOutOfMemory()

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Matches the app build: the shadcn CLI writes `@/…` into the components
    // it copies.
    alias: [{ find: /^@\//, replacement: `${resolve(import.meta.dirname, 'src')}/` }, ...bundledPluginAliases(import.meta.dirname),
      // Its entry for Node sends with node:http. Tests use the browser's, as the build does.
      { find: /^tus-js-client$/, replacement: resolve(import.meta.dirname, 'node_modules/tus-js-client/lib.esm/browser/index.js') }],
  },
  server: {
    fs: {
      allow: ['../..'],
    },
  },
  test: {
    maxWorkers: workerBudget({ workerMb: 500 }),
    environment: 'jsdom',
    // Node 25+ has a `localStorage` of its own, which would stand in for jsdom's.
    execArgv: ['--no-experimental-webstorage'],
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    server: { deps: { inline: [/tus-js-client/] } },
    include: ['src/**/*.test.{ts,tsx}'],
    // Elapsed runtime is advisory; CI or the operator cancels stuck runs.
    testTimeout: 0,
    hookTimeout: 0,
    // Per-package cache path: the default resolves to the workspace-root
    // node_modules, which the other packages' runs would share and race on.
    experimental: {
      fsModuleCache: true,
      fsModuleCachePath: "node_modules/.vitest-cache",
      // Keep slow imports visible without turning machine load into failure.
      importDurations: { print: "on-warn", failOnDanger: false, thresholds: { warn: 3_000, danger: 8_000 } },
    },
    reporters: ['default', ['../../tools/vitest/budgetReporter.mjs', { budgetPath: 'src/test/perf-budget.json' }]],
  },
})
