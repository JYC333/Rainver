import { useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { cn } from '../../lib/utils'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip'

const isClipped = (node: Element | null) => node !== null && node.scrollWidth > node.clientWidth

/**
 * The whole of a one-line name, on hover and keyboard focus, only while the
 * `truncate` element in (or on) the trigger is cut off. `hint` says something
 * the row does not show, so it opens whether or not the name fits.
 */
export function OverflowTooltip({ text, hint, children }: { text: string; hint?: string; children: ReactElement }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const clipped = () => {
    const node = trigger.current
    return isClipped(node?.matches('.truncate') ? node : node?.querySelector('.truncate') ?? null)
  }
  return <TooltipProvider delayDuration={400}>
    {/* It lies over the next row: it never takes the pointer, and leaving the name closes it. */}
    <Tooltip disableHoverableContent open={open} onOpenChange={next => setOpen(next && (hint !== undefined || clipped()))}>
      <TooltipTrigger asChild ref={trigger}>{children}</TooltipTrigger>
      <TooltipContent side="bottom" align="start" sideOffset={2} collisionPadding={8}
        className="pointer-events-none max-w-[min(24rem,calc(100vw-1rem))] break-words">{hint ?? text}</TooltipContent>
    </Tooltip>
  </TooltipProvider>
}

/** One-line text that is no control: a keyboard stop only while something is cut off. */
export function TruncatedText({ text, className }: { text: string; className?: string }) {
  const node = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    if (!node.current || typeof ResizeObserver === 'undefined') return
    const measure = () => setClipped(isClipped(node.current))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node.current)
    return () => observer.disconnect()
  }, [text])
  return <OverflowTooltip text={text}>
    <span ref={node} tabIndex={clipped ? 0 : undefined}
      className={cn('block min-w-0 truncate rounded-sm focus-visible:outline-2 focus-visible:outline-ring', className)}>{text}</span>
  </OverflowTooltip>
}
