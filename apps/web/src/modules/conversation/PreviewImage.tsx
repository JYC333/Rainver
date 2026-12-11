import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppTranslation } from '../../i18n'

const MIN_SCALE = 1
const MAX_SCALE = 8
const FITTED = { scale: MIN_SCALE, x: 0, y: 0 }

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function PreviewImage({ src, alt, onError }: { src: string; alt: string; onError: () => void }) {
  const { t } = useAppTranslation()
  const viewport = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)
  const [view, setView] = useState(FITTED)
  const [dragging, setDragging] = useState(false)

  const update = useCallback((change: (current: typeof FITTED) => typeof FITTED) => {
    const container = viewport.current
    const picture = image.current
    if (!container || !picture) return
    const width = container.clientWidth
    const height = container.clientHeight
    const imageWidth = picture.offsetWidth
    const imageHeight = picture.offsetHeight
    setView(current => {
      const next = change(current)
      const edgeX = Math.max(0, (imageWidth * next.scale - width) / 2)
      const edgeY = Math.max(0, (imageHeight * next.scale - height) / 2)
      return { scale: next.scale, x: clamp(next.x, -edgeX, edgeX), y: clamp(next.y, -edgeY, edgeY) }
    })
  }, [])

  const zoom = useCallback((factor: number, x = 0, y = 0) => {
    update(current => {
      const scale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE)
      const ratio = scale / current.scale
      return { scale, x: x + (current.x - x) * ratio, y: y + (current.y - y) * ratio }
    })
  }, [update])

  useEffect(() => {
    const container = viewport.current!
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      event.preventDefault()
      const bounds = container.getBoundingClientRect()
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1
      zoom(Math.exp(-event.deltaY * units * 0.002), event.clientX - bounds.left - bounds.width / 2, event.clientY - bounds.top - bounds.height / 2)
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    const observer = new ResizeObserver(() => update(current => current))
    observer.observe(container)
    return () => {
      container.removeEventListener('wheel', onWheel)
      observer.disconnect()
    }
  }, [update, zoom])

  const stopDrag = (pointerId: number) => {
    if (drag.current?.id !== pointerId) return
    drag.current = null
    setDragging(false)
  }

  return <div
    ref={viewport}
    role="group"
    aria-label={t('file_preview.image_navigation')}
    tabIndex={0}
    className={`flex h-[70dvh] min-h-0 items-center justify-center overflow-hidden rounded-md focus-visible:outline focus-visible:outline-ring ${view.scale > MIN_SCALE ? 'touch-none select-none' : ''} ${dragging ? 'cursor-grabbing' : view.scale > MIN_SCALE ? 'cursor-grab' : 'cursor-zoom-in'}`}
    onKeyDown={event => {
      const step = 48
      const pan = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key]
      if (event.key === '+' || event.key === '=') zoom(1.25)
      else if (event.key === '-') zoom(0.8)
      else if (event.key === '0') setView(FITTED)
      else if (pan) update(current => ({ ...current, x: current.x + pan[0], y: current.y + pan[1] }))
      else return
      event.preventDefault()
    }}
    onPointerDown={event => {
      if (event.button !== 0 || view.scale <= MIN_SCALE || drag.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
      setDragging(true)
    }}
    onPointerMove={event => {
      const start = drag.current
      if (start?.id !== event.pointerId) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      drag.current = { id: start.id, x: event.clientX, y: event.clientY }
      update(current => ({ ...current, x: current.x + dx, y: current.y + dy }))
    }}
    onLostPointerCapture={event => stopDrag(event.pointerId)}
  >
    <img ref={image} src={src} alt={alt} draggable={false} onError={onError}
      className="max-h-full max-w-full object-contain"
      style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
  </div>
}
