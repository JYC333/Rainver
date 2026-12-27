import { createRoot } from 'react-dom/client'
import '../i18n'
import { localSource } from '../api/fileContent'
import { PdfViewer } from '../components/pdf/PdfViewer'

// The viewer alone, for pdf-surface.browser.mjs: `open` shows a file, and the page's own checks hold its surface.
const root = createRoot(document.getElementById('root')!)
Object.assign(window, { surfaces: [], open: async (address: string) => {
  const source = localSource(await (await fetch(address)).blob())
  root.render(<PdfViewer documentKey={address} label={address} source={source} onSurface={surface => { (window as unknown as { surfaces: unknown[] }).surfaces.push(surface) }} />)
} })
