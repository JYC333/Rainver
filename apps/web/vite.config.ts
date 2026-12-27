import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type PluginOption } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { BUILD_INPUTS_FILE, collectBuildInputs } from './buildInputs.ts'
import { bundledPluginAliases } from './bundledPluginDeps.ts'
import { pdfjsAssets } from './pdfjsAssets.ts'
import { sqliteWorkerAddress, sqliteWorkerPolicy } from './sqliteWorkerAddress.ts'
import { isQuotaError } from './src/modules/knowledge/offline/storageFailure.ts'
import { sqliteWorkerBlocked } from './src/modules/knowledge/offline/workerPolicy.ts'
import release from './release.json'

// The runtimeCaching callbacks below run in the service worker, after
// notesStaticWorker.js has put this function on its global scope.
declare const self: ServiceWorkerGlobalScope & { sqliteWorkerBlocked: typeof sqliteWorkerBlocked }

// Browser code calls same-origin /api/v1/*; in dev the Vite proxy forwards
// those requests to the server service inside the compose network. API_URL is
// only a local-shell override; compose does not inject a backend URL.
const apiProxyTarget = process.env.API_URL || 'http://server:8010'
const { compatibilityEpoch, minimumCompatibilityEpoch } = release
if (!Number.isSafeInteger(compatibilityEpoch) || !Number.isSafeInteger(minimumCompatibilityEpoch)
  || minimumCompatibilityEpoch < 0 || minimumCompatibilityEpoch > compatibilityEpoch) {
  throw new Error('Invalid release.json compatibility epochs')
}
const appBuild = {
  id: `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 6)}`,
  builtAt: new Date().toISOString(),
  compatibilityEpoch,
  minimumCompatibilityEpoch,
}
const projectRoot = process.cwd()
const repoRoot = resolve(projectRoot, '../..')

function pwaPlugins(): PluginOption[] {
  const notesWorker = `notes-static-${appBuild.id}.js`
  const shellFiles = new Set(['index.html'])
  return [
    {
      name: 'rainver-pwa-shell',
      apply: 'build',
      generateBundle: { order: 'post', handler(_options, bundle) {
        const entry = Object.values(bundle).find(file => file.type === 'chunk' && file.isEntry && file.name === 'app')
        if (!entry) this.error('The PWA main entry is missing from the build output')

        const pending = [entry.fileName]
        for (const name of pending) {
          if (shellFiles.has(name)) continue
          const chunk = bundle[name]
          if (chunk?.type !== 'chunk') continue
          shellFiles.add(name)
          // Rollup's static imports and Vite's generated CSS/assets reach the
          // browser at boot. Dynamic imports wait for their feature to open.
          pending.push(...chunk.imports)
          for (const asset of chunk.viteMetadata?.importedCss ?? []) shellFiles.add(asset)
          for (const asset of chunk.viteMetadata?.importedAssets ?? []) {
            // Other Inter subsets are selected by CSS unicode-range as needed.
            // The offline shell can fall back to system fonts for those glyphs.
            if (/^assets\/inter-(?!latin-wght-normal-).*\.woff2$/.test(asset)) continue
            shellFiles.add(asset)
          }
        }
        const noteEntry = Object.values(bundle).find(file => file.type === 'chunk' &&
          Object.keys(file.modules).some(id => id.endsWith('/knowledge/NotesWorkbench.tsx')))
        if (!noteEntry) this.error('The Notes workbench is missing from the build output')
        const files = new Set<string>()
        const notes = [noteEntry.fileName, ...Object.values(bundle).flatMap(file =>
          file.type === 'chunk' && (
            /\/i18n\/resources\.(?:en|zh-CN)\.ts$/.test(file.facadeModuleId ?? '') ||
            Object.keys(file.modules).some(id => id.endsWith('/knowledge/offline/engine.ts'))
          ) ? [file.fileName] : [])]
        for (const name of notes) {
          if (files.has(name) || shellFiles.has(name)) continue
          const chunk = bundle[name]
          if (chunk?.type !== 'chunk') continue
          files.add(name)
          notes.push(...chunk.imports, ...chunk.dynamicImports)
          for (const asset of chunk.viteMetadata?.importedCss ?? []) files.add(asset)
          for (const asset of chunk.viteMetadata?.importedAssets ?? []) files.add(asset)
        }
        // Vite emits worker bundles separately from the main Rollup chunks.
        for (const name of Object.keys(bundle)) {
          if (/^assets\/(?:sqlite[^/]*\.wasm|[^/]*worker[^/]*\.js)$/i.test(name)) files.add(name)
        }
        const inventory = [...files].sort().map(name => {
          const output = bundle[name]
          if (!output) this.error(`Missing Notes asset: ${name}`)
          return {
            path: '/' + name,
            sha256: createHash('sha256').update(output.type === 'asset' ? output.source : output.code).digest('hex'),
          }
        })
        if (!inventory.some(asset => asset.path.endsWith('.wasm'))) this.error('SQLite WASM is missing from the offline Notes inventory')
        const manifest = JSON.stringify({ build: appBuild.id, assets: inventory })
        this.emitFile({ type: 'asset', fileName: notesWorker,
          source: readFileSync(resolve(projectRoot, 'notesStaticWorker.js'), 'utf8')
            .replace('__NOTES_MANIFEST__', () => manifest)
            .replace('__SQLITE_WORKER_BLOCKED__', () => sqliteWorkerBlocked.toString())
            .replace('__IS_QUOTA_ERROR__', () => isQuotaError.toString()) })
        this.emitFile({
          type: 'asset',
          fileName: 'notes-offline-assets.json',
          source: manifest,
        })
      } },
    },
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: ['theme.js', 'icons/*.png', 'icons/*.svg'],
      manifest: {
        name: 'Rainver',
        short_name: 'Rainver',
        description: 'Agent-first memory system',
        theme_color: '#161619',
        background_color: '#161619',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        importScripts: ['/' + notesWorker],
        // A waiting worker must leave the current tab's drafts and recordings
        // intact. Settings explicitly asks it to activate before reloading.
        // A full-page navigation to /api/... (the Google sign-in start and
        // callback are top-level redirects, not fetches) must reach the
        // server. Do not fall through to the SPA fallback. It serves the cached
        // index.html for it, the app loads at that URL, sees a 401 from /me,
        // and bounces to /login without ever leaving the browser.
        navigateFallbackDenylist: [/^\/api\//, /^\/version\.json$/, /^\/web-release\/stream$/, /^\/viewport-test(?:\/|$)/],
        globPatterns: ['index.html', 'assets/**/*'],
        manifestTransforms: [(entries) => {
          const manifest = entries.filter(entry => shellFiles.has(entry.url))
          const included = new Set(manifest.map(entry => entry.url))
          const missing = [...shellFiles].filter(file => !included.has(file))
          if (missing.length) throw new Error(`Missing PWA shell assets: ${missing.join(', ')}`)
          return { manifest, warnings: [] }
        }],
        runtimeCaching: [
          { urlPattern: /\/version\.json(?:\?|$)/, handler: 'NetworkOnly' },
          // No route for /api/: the browser sends those requests itself. A
          // worker that answers one, even from the network, has work in hand
          // until it ends, and a new worker cannot activate before that. The
          // open notification streams of any tab made every update time out.
          // Nor may an authenticated GET body land in Cache Storage: the cache
          // key is not per-user, and a later visitor (or an offline reopen
          // after logout) would otherwise read the previous session.
          // Cache immutable Vite assets on first use, including lazy feature
          // JavaScript, CSS and fonts. Only same-origin hashed files qualify.
          {
            urlPattern: ({ sameOrigin, url }) => sameOrigin && !url.search
              && /^\/assets\/[^/]+-[\w-]{8}\.(?:js|css|woff2?|wasm)$/.test(url.pathname),
            handler: 'CacheFirst',
            options: {
              cacheName: 'hashed-static-v1',
              // Both caches and the HTTP cache can hold the SQLite worker with
              // a policy that stops it, first fetched while an older release
              // was back. Skip such a copy, ask the server itself, and keep
              // only an answer that can run. The answer is passed on as sent.
              // Hashed files never redirect. A redirected answer is a page
              // from a sign-in proxy whose session ended, so neither keep it
              // nor use one an earlier worker kept.
              plugins: [{
                cachedResponseWillBeUsed: async ({ request, cachedResponse }) => {
                  const notes = await caches.match(request, { cacheName: 'rainver-notes-static-v1' })
                  return [notes, cachedResponse].find(copy => copy && !copy.redirected && !self.sqliteWorkerBlocked(request.url, copy))
                },
                requestWillFetch: async ({ request }) =>
                  request.url.includes('/assets/sqlite.worker-') ? new Request(request, { cache: 'reload' }) : request,
                cacheWillUpdate: async ({ request, response }) =>
                  response.redirected || self.sqliteWorkerBlocked(request.url, response) ? null : response,
              }],
              cacheableResponse: { statuses: [200] },
              expiration: {
                // One whole build is about 220 hashed files. Under 120, opening a
                // few areas evicted files the current build still uses; the rest
                // leaves room for the previous build until its entries age out.
                maxEntries: 400,
                maxAgeSeconds: 30 * 24 * 60 * 60,
              },
            },
          },
        ],
      },
    }),
  ]
}

export default defineConfig(({ mode }) => ({
  build: {
    rollupOptions: {
      input: { app: resolve(projectRoot, 'index.html'), viewportTest: resolve(projectRoot, 'viewport-test/index.html') },
      output: {
        // One file per icon and per shared helper made a Project conversation
        // about 160 requests, most under 3 KB. Icons change together with the
        // lucide version, so they share one file; Rollup folds other small
        // side-effect-free chunks into a neighbour. A larger limit saves few
        // more requests and gives each page more code it does not run.
        manualChunks: id => id.includes('/lucide-react/dist/esm/') ? 'icons' : undefined,
        experimentalMinChunkSize: 6_000,
        // Folding names a chunk after any module in it; keep the signed-in app's recognizable.
        chunkFileNames: chunk => `assets/${chunk.moduleIds.some(id => id.endsWith('/src/AuthenticatedApp.tsx')) ? 'AuthenticatedApp' : '[name]'}-[hash].js`,
      },
    },
  },
  worker: { plugins: () => [sqliteWorkerAddress(sqliteWorkerPolicy(projectRoot))] },
  resolve: {
    alias: [
      ...(mode === 'plugin-acceptance' ? [{
        find: /^\.\/acceptanceCatalog$/,
        replacement: resolve(projectRoot, 'src/__tests__/pluginAcceptanceCatalog.fixture.ts'),
      }] : []),
      // The shadcn CLI writes `@/…` imports into the components it copies.
      // Those imports resolve through this alias. Everything hand-written here stays on
      // relative paths.
      { find: /^@\//, replacement: `${resolve(projectRoot, 'src')}/` },
      ...bundledPluginAliases(projectRoot),
      { find: /^react$/, replacement: resolve(projectRoot, 'node_modules/react/index.js') },
      { find: /^react\/jsx-runtime$/, replacement: resolve(projectRoot, 'node_modules/react/jsx-runtime.js') },
      { find: /^react\/jsx-dev-runtime$/, replacement: resolve(projectRoot, 'node_modules/react/jsx-dev-runtime.js') },
    ],
    dedupe: ['react', 'react-dom'],
  },
  plugins: [
    {
      name: 'rainver-graph-optional-dependencies',
      apply: 'build',
      enforce: 'pre',
      transform(_code, id) {
        // G6's public ESM exports file is pure re-exports. One required transform
        // imports idOf through it, otherwise retaining every unrelated plugin.
        // html2canvas similarly exports one function. G's optional ImageExporter
        // imports it, while G6's canvas renderer supplies its own toDataURL.
        if (/\/@antv\/g6\/esm\/(?:exports|elements\/(?:nodes\/|edges\/|combos\/)?index)\.js$/.test(id)
          || id.endsWith('/html2canvas/dist/html2canvas.esm.js')) {
          return { moduleSideEffects: false }
        }
      },
    },
    // The update tests need a release whose page scripts have other names.
    // `--mode pwa-previous` builds one from the same source.
    mode === 'pwa-previous' && {
      name: 'rainver-pwa-previous-release',
      apply: 'build',
      augmentChunkHash: () => mode,
    },
    {
      name: 'rainver-plugin-fixture-boundary',
      apply: 'build',
      moduleParsed(info) {
        if (mode !== 'plugin-acceptance' && /\/(?:server\/test|src\/__tests__)\//.test(info.id.replaceAll('\\', '/'))) {
          this.error('Normal web builds must not parse test fixture modules');
        }
      },
      generateBundle() {
        const fixtures = [...this.getModuleIds()].filter(id => /plugin(?:AcceptanceCatalog|OperationViews)\.fixture|server\/test\/fixtures\/pluginOperation\/manifest/.test(id));
        console.info(`Plugin fixture build boundary (${mode}): ${fixtures.length} modules`);
      },
    },
    {
      name: 'rainver-build-version',
      generateBundle() { this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify(appBuild) }) },
      // The build identity lives only in the uncached HTML and version.json
      // (appVersion.ts reads these tags). Inlined into JavaScript, it changed
      // one chunk on every build and, through import names, renamed most
      // hashed assets even when no source had changed.
      transformIndexHtml: () => [
        { tag: 'meta', attrs: { name: 'rainver-build-id', content: appBuild.id }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'rainver-build-at', content: appBuild.builtAt }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'rainver-compatibility-epoch', content: String(compatibilityEpoch) }, injectTo: 'head' },
      ],
      configureServer(server) {
        server.middlewares.use('/version.json', (_req, res) => {
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Cache-Control', 'no-store')
          res.end(JSON.stringify(appBuild))
        })
      },
    },
    {
      // Lets a server browser case refuse a dist that no longer matches the
      // checkout (server/test/support/webDist.ts); see buildInputs.ts.
      name: 'rainver-build-inputs',
      apply: 'build',
      generateBundle: { order: 'post', handler(_options, bundle) {
        const inputs = collectBuildInputs(repoRoot, projectRoot, this.getModuleIds())
        const source = JSON.stringify(inputs)
        const inputsHash = createHash('sha256').update(source).digest('hex')
        for (const [name, html] of Object.entries(bundle)) {
          if (name.endsWith('.html') && html.type === 'asset' && typeof html.source === 'string') {
            if (name === 'viewport-test/index.html') {
              html.source = html.source.replace(/<link\b[^>]*rel="manifest"[^>]*>/g, '')
                .replace('</head>', '<link rel="manifest" href="/viewport-test/manifest.webmanifest" /></head>')
            }
            html.source = html.source.replace('</head>', `<meta name="rainver-build-inputs" content="${inputsHash}" /></head>`)
          }
        }
        const version = bundle['version.json']
        if (version?.type === 'asset') version.source = JSON.stringify({ ...appBuild, inputsHash })
        this.emitFile({ type: 'asset', fileName: BUILD_INPUTS_FILE, source })
      } },
    },
    pdfjsAssets(projectRoot),
    react(),
    tailwindcss(),
    ...pwaPlugins(),
  ],
  server: {
    port: 5173,
    host: true,  // bind 0.0.0.0 so Docker port mapping works
    fs: {
      // Official plugin frontend sources live at repo-root/plugins/official/*.
      allow: [repoRoot],
    },
    proxy: {
      // `xfwd` appends the address this proxy saw to X-Forwarded-For. The
      // server trusts this container as its one proxy hop
      // (SERVER_TRUSTED_PROXY_HOST), so without it the client's own header
      // would reach the server as the client address.
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
        xfwd: true,
      },
      // The trusted-host daemon uses the internal WebSocket endpoint directly
      // from the host machine during dev. Keep it on the same public dev
      // origin as the REST registration flow, and explicitly enable WS
      // upgrade forwarding.
      //
      // This one path, not all of `/internal`. Production nginx forwards
      // `/api/` and this endpoint and nothing else. Do not forward the whole
      // prefix. A path only reachable in dev would look like it works
      // everywhere. The Run tool surface is under `/api/v1`.
      '/internal/hosts/ws': {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
        xfwd: true,
      },
    },
    watch: {
      // polling needed in WSL2/Docker — inotify events don't propagate reliably
      usePolling: process.env.CHOKIDAR_USEPOLLING === 'true',
      interval: 300,
    },
  },
}))
