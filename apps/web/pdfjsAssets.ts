import { readFileSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { Plugin } from 'vite'

/** What pdf.js fetches at run time, beside the code Vite bundles: its worker, CJK character maps, the standard fonts a
 * PDF may leave out, image decoders (WebAssembly, and the JavaScript ones the page's CSP falls back to) and icons. */
const DIRECTORIES = [
  ['cmaps', 'cmaps', /^/], ['standard_fonts', 'standard_fonts', /^/], ['iccs', 'iccs', /^/],
  ['wasm', 'wasm', /^(?!.*quickjs)/i], ['legacy/web/images', 'images', /^annotation-/],
] as const

/**
 * Serves pdf.js's own files from this origin, under an address naming the installed version, so the worker always
 * matches the bundled library (pdf.js refuses a mismatch) and the immutable cache of `/assets/` stays correct. The
 * worker is named `.js`: nginx's stock MIME table has no `.mjs`. Nothing here is loaded before a PDF is opened, and
 * the offline Notes inventory (top-level `assets/*worker*.js`) does not take it in.
 */
export function pdfjsAssets(webRoot: string): Plugin {
  const root = join(webRoot, 'node_modules/pdfjs-dist')
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
  const base = `assets/pdfjs-${version}`
  const files = new Map<string, string>([[`${base}/pdf.worker.min.js`, join(root, 'legacy/build/pdf.worker.min.mjs')]])
  for (const [from, to, wanted] of DIRECTORIES) {
    for (const name of readdirSync(join(root, from))) if (wanted.test(name)) files.set(posix.join(base, to, name), join(root, from, name))
  }
  return {
    name: 'rainver-pdfjs-assets',
    generateBundle() {
      for (const [fileName, path] of files) this.emitFile({ type: 'asset', fileName, source: readFileSync(path) })
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = files.get((request.url ?? '').split('?')[0].slice(1))
        if (!path) return next()
        response.setHeader('Content-Type', path.endsWith('js') ? 'text/javascript' : path.endsWith('.wasm') ? 'application/wasm'
          : path.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream')
        response.end(readFileSync(path))
      })
    },
  }
}
