import { useCallback, useEffect, useLayoutEffect, useState } from 'react'

/** The list keeps room for its toolbar and rows; the detail keeps room for its header and composer. */
export const LIST_MIN = 280
export const LIST_MAX = 720
export const DETAIL_MIN = 360
/** Before the person drags, the list takes this share of the workspace (the former column split). */
const DEFAULT_SHARE = 0.36
const FALLBACK_WIDTH = 360

type Stored = { width: number | null; collapsed: boolean }

function readStored(key: string): Stored {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Stored> | null
    return {
      width: typeof saved?.width === 'number' && Number.isFinite(saved.width) ? saved.width : null,
      collapsed: saved?.collapsed === true,
    }
  } catch { return { width: null, collapsed: false } }
}

/**
 * The desktop workspace's list column: the width the person dragged to and
 * whether the list is hidden, remembered per account in this browser. The
 * shown width is that preference clamped to the current workspace, so a
 * narrower window shrinks the list without forgetting the preference, and the
 * detail keeps at least `DETAIL_MIN` while the list keeps at least `LIST_MIN`.
 *
 * `fits` is whether the measured frame holds both minimums side by side. It
 * follows the frame, not the window: an expanded Global Rail or a narrow
 * window both leave less room, and below that the page shows one pane at a
 * time instead of squeezing the detail.
 */
export function useListLayout(storageKey: string) {
  const [stored, setStored] = useState(() => readStored(storageKey))
  const [frame, setFrame] = useState<HTMLElement | null>(null)
  const [frameWidth, setFrameWidth] = useState(0)
  useLayoutEffect(() => {
    if (!frame || typeof ResizeObserver === 'undefined') return
    // Inside the frame's border, less the 1px divider: the width list and detail share.
    const measure = () => setFrameWidth(Math.max(0, frame.clientWidth - 1))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [frame])
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(stored)) } catch { /* Storage is optional. */ }
  }, [storageKey, stored])
  const max = frameWidth > 0 ? Math.max(LIST_MIN, Math.min(LIST_MAX, Math.floor(frameWidth - DETAIL_MIN))) : LIST_MAX
  const preferred = stored.width ?? (frameWidth > 0 ? Math.round(frameWidth * DEFAULT_SHARE) : FALLBACK_WIDTH)
  const width = Math.max(LIST_MIN, Math.min(max, preferred))
  const setWidth = useCallback((value: number) => setStored(current => ({ ...current, width: value })), [])
  const setCollapsed = useCallback((collapsed: boolean) => setStored(current => ({ ...current, collapsed })), [])
  const fits = frameWidth === 0 || frameWidth >= LIST_MIN + DETAIL_MIN
  return { frameRef: setFrame, width, min: LIST_MIN, max, fits, collapsed: stored.collapsed, setWidth, setCollapsed }
}
