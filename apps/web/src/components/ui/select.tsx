import { useRef, useState, useEffect, useId, useLayoutEffect, Fragment, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Check, Loader2 } from 'lucide-react'
import { cn } from '../../lib/utils'
import { focusBeside } from './focus-order'
import { Popover, PopoverAnchor, PopoverContent } from './popover'

export interface SelectOption {
  value: string
  label: string
  /** A second, quieter line that tells options of the same name apart. */
  description?: string
  /** Shown but not choosable — for example an offline host. */
  disabled?: boolean
  /** Activity adornment; never disables selection or changes the label. */
  busyLabel?: string
  unreadLabel?: string
  /** Shown once above this option and the following options that repeat it. Not itself a choice. */
  groupLabel?: string
}

interface SelectProps {
  options: SelectOption[]
  value: string
  onChange: (value: string) => void
  className?: string
  size?: 'sm' | 'md'
  variant?: 'default' | 'ghost'
  /** Use the shared Radix floating layer, including inside modal dialogs. */
  overlay?: boolean
  wrapLabels?: boolean
  /** Let the closed trigger grow to show the entire selection. */
  wrapValue?: boolean
  showChevron?: boolean
  dropUp?: boolean
  disabled?: boolean
  ariaLabel?: string
  triggerContent?: ReactNode
  /** Render inside the current stacking context. Useful for modal dialogs. */
  portal?: boolean
}

export function Select({ options, value, onChange, className, size = 'md', dropUp = false, disabled = false, ariaLabel, triggerContent, portal = true, variant = 'default', overlay = false, showChevron = true, wrapLabels = false, wrapValue = false }: SelectProps) {
  const [open, setOpen] = useState(false)
  const [insideDialog, setInsideDialog] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  // Focus has been placed on an option since this menu opened.
  const focusPlaced = useRef(false)
  const listboxId = useId()
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null)
  const selected = options.find(o => o.value === value)

  useEffect(() => {
    function handler(e: MouseEvent) {
      const target = e.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  useLayoutEffect(() => {
    if (overlay) return undefined
    if (!open) {
      setInsideDialog(false)
      setMenuStyle(null)
      return undefined
    }
    setInsideDialog(Boolean(triggerRef.current?.closest('[role="dialog"]')))
    function updatePosition() {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const gap = 4
      if (!portal || trigger.closest('[role="dialog"]')) {
        // In-place menus must fit every clipping ancestor, not just the viewport.
        let top = 8, bottom = window.innerHeight - 8
        for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
          if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) continue
          const bounds = parent.getBoundingClientRect()
          top = Math.max(top, bounds.top + parent.clientTop)
          bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight)
        }
        const above = Math.max(0, rect.top - top - gap)
        const below = Math.max(0, bottom - rect.bottom - gap)
        const upward = dropUp ? above >= below : below < Math.min(288, menuRef.current?.scrollHeight ?? 288) && above > below
        setMenuStyle({
          position: 'absolute', left: 0, right: 0,
          top: upward ? undefined : '100%', bottom: upward ? '100%' : undefined,
          marginTop: upward ? undefined : gap, marginBottom: upward ? gap : undefined,
          maxHeight: Math.min(288, upward ? above : below),
        })
        return
      }
      const viewportPadding = 8
      // Measure the menu's own natural content width (it's mounted off-screen with
      // `width: max-content` via measureStyle below until the first position is computed)
      // instead of assuming a fixed width. Do not use a fixed floor wider than
      // the content. The menu would be wider than narrow trigger/viewport
      // combinations can fit, and the viewport clamp would pin it far from
      // the trigger.
      const naturalWidth = menuRef.current?.getBoundingClientRect().width ?? rect.width
      const maxWidth = Math.min(Math.max(rect.width, naturalWidth), window.innerWidth - viewportPadding * 2)
      // Prefer aligning the menu's left edge with the trigger's left edge. If that would
      // overflow the viewport's right edge, align the menu's right edge with the trigger's
      // right edge instead, so the menu stays visually anchored to the trigger rather than
      // jumping to a position determined purely by viewport width.
      const preferredLeft = rect.left + maxWidth > window.innerWidth - viewportPadding
        ? rect.right - maxWidth
        : rect.left
      const left = Math.min(
        Math.max(preferredLeft, viewportPadding),
        Math.max(viewportPadding, window.innerWidth - maxWidth - viewportPadding),
      )
      setMenuStyle({
        position: 'fixed',
        left,
        top: dropUp ? undefined : rect.bottom + gap,
        bottom: dropUp ? window.innerHeight - rect.top + gap : undefined,
        width: maxWidth,
        minWidth: Math.min(rect.width, maxWidth),
        maxHeight: dropUp
          ? Math.max(120, rect.top - gap * 2)
          : Math.max(120, window.innerHeight - rect.bottom - gap * 2),
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [dropUp, open, portal, overlay])

  const h = size === 'sm' ? 'h-7' : 'h-9'
  const renderInPlace = !portal || insideDialog

  // An open menu takes the focus on its selected option (or the first
  // choosable one), so the keyboard works inside it wherever it is rendered.
  // A portaled menu is focused once it has its position (hidden before).
  useEffect(() => {
    if (!open) { focusPlaced.current = false; return }
    if (focusPlaced.current || (!overlay && !renderInPlace && !menuStyle)) return
    const items = enabledOptions()
    const target = items.find(item => item.getAttribute('aria-selected') === 'true') ?? items[0]
    if (target) { target.focus({ preventScroll: true }); focusPlaced.current = true }
  })

  function enabledOptions() {
    return Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? [])
  }
  function close(returnFocus: boolean) {
    setOpen(false)
    if (returnFocus) buttonRef.current?.focus()
  }
  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = enabledOptions()
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const move = (next: number) => { event.preventDefault(); items[Math.max(0, Math.min(items.length - 1, next))]?.focus() }
    if (event.key === 'ArrowDown') move(index + 1)
    else if (event.key === 'ArrowUp') move(index < 0 ? 0 : index - 1)
    else if (event.key === 'Home') move(0)
    else if (event.key === 'End') move(items.length - 1)
    else if (event.key === 'Tab') {
      // Tab leaves the control from the trigger's place in the page: the
      // browser's own next stop would be another option (in place) or the
      // end of the document (portaled), both gone once the menu closes.
      event.preventDefault()
      close(true)
      if (buttonRef.current) focusBeside(buttonRef.current, event.shiftKey ? -1 : 1, menuRef.current)
    }
  }
  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) }
  }

  // Escape closes the menu and nothing else, as in SearchableMultiSelect: a
  // Radix dialog dismisses from a capturing document listener, so the
  // window's capture phase is the one that runs first. Focus inside the menu
  // returns to the trigger.
  useEffect(() => {
    if (!open) return undefined
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      const within = menuRef.current?.contains(document.activeElement)
      setOpen(false)
      if (within) buttonRef.current?.focus()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [open])
  // Placeholder style used for the one frame (flushed before paint, so invisible to the user)
  // between mount and the first computed position: mounts the menu off-screen so its natural
  // content width can be measured via menuRef above.
  const measureStyle: CSSProperties = { position: 'fixed', top: -9999, left: -9999, visibility: 'hidden', width: 'max-content' }
  const menu = (
    <div
      ref={menuRef}
      id={listboxId}
      role="listbox"
      aria-label={ariaLabel}
      onKeyDown={onMenuKeyDown}
      style={overlay ? undefined : menuStyle ?? measureStyle}
      className={cn(
        'z-[1000] overflow-auto rounded-lg border border-border bg-popover shadow-md',
        !overlay && (renderInPlace ? 'absolute left-0 right-0' : 'fixed'),
      )}
    >
      {options.map((opt, index) => {
        const heading = opt.groupLabel && opt.groupLabel !== options[index - 1]?.groupLabel
          ? <div role="presentation" className="w-0 min-w-full break-words px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{opt.groupLabel}</div>
          : null
        return <Fragment key={opt.value}>
        {heading}
        <button
          type="button"
          role="option"
          aria-selected={opt.value === value}
          aria-disabled={opt.disabled}
          aria-label={opt.description ? opt.label : undefined}
          aria-description={opt.description}
          disabled={opt.disabled}
          onClick={event => {
            if (opt.disabled) return
            onChange(opt.value)
            // A keyboard choice (detail 0) returns to the trigger; a pointer choice leaves focus alone.
            close(event.detail === 0)
          }}
          className={cn(
            'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors outline-none focus-visible:bg-accent focus-visible:text-foreground',
            opt.disabled
              ? 'text-muted-foreground/50 cursor-not-allowed'
              : opt.value === value
                ? 'text-foreground bg-accent'
                : 'text-muted-foreground hover:text-foreground hover:bg-accent',
          )}
        >
          <span className={cn("min-w-0 flex-1", wrapLabels ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate")}>{opt.label}
            {opt.description && <span className={cn("block text-xs text-muted-foreground", !wrapLabels && "max-w-72 truncate")} title={opt.description}>{opt.description}</span>}</span>
          {opt.value === value && <Check size={12} className="shrink-0 text-accent-foreground" />}
          {!opt.busyLabel && opt.unreadLabel && <span role="status" aria-label={opt.unreadLabel} title={opt.unreadLabel} className="size-2 shrink-0 rounded-full bg-primary" />}
          {opt.busyLabel && <Loader2 role="status" aria-label={opt.busyLabel} size={12} className="shrink-0 animate-spin" />}
        </button>
        </Fragment>
      })}
    </div>
  )

  const trigger = (
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen(o => !o)}
        onKeyDown={onTriggerKeyDown}
        aria-label={ariaLabel}
        aria-description={ariaLabel ? selected?.label ?? (value || undefined) : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        className={cn(
          'flex w-full items-center justify-between gap-1.5 rounded-md text-sm text-foreground transition-colors',
          variant === 'ghost' ? 'border-0 bg-transparent px-2' : 'border border-border bg-input px-3',
          'hover:bg-accent focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
          wrapValue ? (size === 'sm' ? 'min-h-7 py-1' : 'min-h-9 py-1.5') : h,
        )}
      >
        <span className={wrapValue ? 'min-w-0 whitespace-normal text-left [overflow-wrap:anywhere]' : 'truncate'} title={selected?.label ?? value}>{triggerContent ?? selected?.label ?? value}</span>
        {showChevron && <ChevronDown size={13} className="shrink-0 text-muted-foreground" />}
      </button>
  )
  return overlay ? <Popover open={open && !disabled} onOpenChange={setOpen}>
    <PopoverAnchor asChild><div className={cn('relative', className)} ref={triggerRef}>{trigger}</div></PopoverAnchor>
    <PopoverContent asChild align="end" sideOffset={4} collisionPadding={8}
      container={triggerRef.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
      collisionBoundary={triggerRef.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
      onOpenAutoFocus={event => {
        event.preventDefault()
        const items = enabledOptions()
        const target = items.find(item => item.getAttribute('aria-selected') === 'true') ?? items[0]
        target?.focus()
      }} onCloseAutoFocus={event => event.preventDefault()}
      className={cn('z-[1000] w-max min-w-[var(--radix-popover-trigger-width)] p-0',
        // Wrapped labels need a bound, or max-content keeps them on one line past the dialog.
        wrapLabels && 'max-w-[min(20rem,var(--radix-popover-content-available-width))]')}>
      {menu}
    </PopoverContent>
  </Popover> : <div className={cn('relative', className)} ref={triggerRef}>
    {trigger}
    {open && !disabled && (renderInPlace ? menu : portal ? createPortal(menu, document.body) : null)}
  </div>
}
