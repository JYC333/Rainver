import { useEffect, type RefObject } from 'react'

/**
 * Which Reader panels were open, for this browser (not a person or a
 * document: kept across logout, see sessionResidue's keep-list).
 */
const KEY = 'rainver:reader-layout'

export interface ReaderLayout { outline: boolean; inspector: boolean; outlineWidth: number; inspectorWidth: number }
const DEFAULT: ReaderLayout = { outline: false, inspector: false, outlineWidth: 248, inspectorWidth: 320 }

export function readReaderLayout(): ReaderLayout {
  try {
    const value = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<ReaderLayout> | null
    return { outline: value?.outline === true, inspector: value?.inspector === true,
      outlineWidth: panelWidth(value?.outlineWidth, 248, 200, 360),
      inspectorWidth: panelWidth(value?.inspectorWidth, 320, 280, 480) }
  } catch {
    return DEFAULT
  }
}

export function writeReaderLayout(change: Partial<ReaderLayout>): void {
  try { window.localStorage.setItem(KEY, JSON.stringify({ ...readReaderLayout(), ...change })) } catch { /* private mode */ }
}

function panelWidth(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.max(min, Math.min(max, value))) : fallback
}

/** Same breakpoint as the drawer CSS in index.css. */
export function narrowReaderViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)').matches === true
}

/**
 * Below this Reader width the text and a docked inspector do not both fit
 * (≈ a 640px reading column + the 320px panel): the inspector then overlays
 * the text on request instead of squeezing the article into a strip. Measured
 * on the Reader's own row, so Shell, Project navigation and side panes count.
 */
export const DOCKED_INSPECTOR_MIN_WIDTH = 960

/**
 * Publishes the soft keyboard's overlap on a Reader's root (`--reader-keyboard-inset`, `--reader-visual-height`),
 * so the drawer and the docked toolbar stay above it. `shown` is false while the root is not there: it can be another one after that.
 */
export function useSoftKeyboardInset(rootRef: RefObject<HTMLElement | null>, shown = true): void {
  useEffect(() => {
    const viewport = window.visualViewport, root = rootRef.current
    if (!viewport || !root) return
    const update = () => {
      // Pinch zoom also shrinks the visual viewport; only an unzoomed one means a keyboard.
      const inset = Math.abs(viewport.scale - 1) < 0.01 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0
      root.style.setProperty('--reader-keyboard-inset', `${Math.round(inset)}px`)
      root.style.setProperty('--reader-visual-height', `${Math.round(viewport.height)}px`)
    }
    update()
    viewport.addEventListener('resize', update); viewport.addEventListener('scroll', update)
    return () => { viewport.removeEventListener('resize', update); viewport.removeEventListener('scroll', update) }
  }, [rootRef, shown])
}
