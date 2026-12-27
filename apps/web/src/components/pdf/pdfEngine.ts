import type * as Pdfjs from 'pdfjs-dist'
import type * as PdfjsViewer from 'pdfjs-dist/web/pdf_viewer.mjs'

export interface PdfEngine { pdfjs: typeof Pdfjs; viewer: typeof PdfjsViewer; assets: string }

let engine: Promise<PdfEngine> | undefined

/**
 * pdf.js, loaded when the first PDF is opened. The legacy build carries the polyfills older phone browsers need. Its
 * viewer half reads the library from a global while it is evaluated, so the two are loaded in order.
 */
export function loadPdfEngine(): Promise<PdfEngine> {
  engine ??= (async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as typeof Pdfjs
    ;(globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjs
    const [viewer] = await Promise.all([
      import('pdfjs-dist/legacy/web/pdf_viewer.mjs') as unknown as Promise<typeof PdfjsViewer>, import('./pdfViewer.css'),
    ])
    // pdfjsAssets.ts serves these files, from the same installed version.
    const assets = `/assets/pdfjs-${pdfjs.version}/`
    pdfjs.GlobalWorkerOptions.workerSrc = `${assets}pdf.worker.min.js`
    return { pdfjs, viewer, assets }
  })()
  engine.catch(() => { engine = undefined })
  return engine
}
