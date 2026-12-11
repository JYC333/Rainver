import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import { cn } from '../../lib/utils'
import { focusBeside, tabStops } from './focus-order'
import { Input } from './input'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from './popover'

export interface SearchableSelectOption {
  /** The exact value the caller receives; never shown. */
  value: string
  label: string
  /** A second line, for example where the item comes from and what the viewer may do there. */
  description?: string
  /** Extra text the search also matches, such as a pasted identifier. */
  keywords?: string
}

interface SearchableSelectProps {
  options: SearchableSelectOption[]
  /** The chosen value; '' is none. */
  value: string
  onChange: (value: string) => void
  /** Trigger text for `value`; defaults to its option's label (or the value while that option is not loaded). */
  selectedLabel?: string
  /** Trigger text when nothing is chosen. */
  placeholder: string
  searchPlaceholder: string
  emptyMessage: string
  ariaLabel: string
  /** Names the clear button shown beside the trigger while a value is chosen. */
  clearLabel?: string
  /** Loading, partial and failure notes (with their own Retry) shown above the options. */
  status?: ReactNode
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  className?: string
}

const normalize = (text: string) => text.toLocaleLowerCase().normalize('NFKC')
/**
 * A key that belongs to an input method's composition (confirming a candidate), not to the picker.
 * Some browsers mark such keys only with keyCode 229, so every handler checks both.
 */
const composing = (event: globalThis.KeyboardEvent) => event.isComposing || event.keyCode === 229

/**
 * Single choice from a list too long to scan: the menu opens with a search
 * field (a combobox over the listbox) that filters by label, description and
 * keywords. ArrowUp/Down/PageUp/PageDown move the active option, Enter
 * chooses it, Escape closes the menu and returns to the trigger, and Tab past
 * the menu's last control (or Shift+Tab before its first) leaves from the
 * trigger's place in the page. Keys that confirm an input method's
 * composition are left to it. Uses the shared Radix popover, so it is
 * collision-aware and is not clipped by scrolling columns.
 *
 * The active option is held by its value, not its position: options that
 * arrive late, reorder or disappear never move the highlight to another
 * option, so Enter chooses only what is highlighted. If the highlighted
 * option disappears, nothing is active until the person moves again, even
 * if that option comes back.
 */
export function SearchableSelect({
  options, value, onChange, selectedLabel, placeholder, searchPlaceholder, emptyMessage, ariaLabel, clearLabel, status, onOpenChange, disabled = false, className,
}: SearchableSelectProps) {
  const [open, setOpenState] = useState(false)
  const [query, setQuery] = useState('')
  /**
   * The highlighted option's value; undefined takes the first shown option once there is one,
   * and null (the highlighted option disappeared) keeps nothing active until the person moves.
   */
  const [activeValue, setActiveValue] = useState<string | null | undefined>(undefined)
  /** The highlighted value once it has been shown: its absence then means it disappeared, not that it has yet to load. */
  const shownValue = useRef<string | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  /** Focus is inside the menu; if its control is removed (a Retry that started), the search field takes focus back. */
  const focusInside = useRef(false)
  /** Leaving with Tab: the next control already has focus, so closing must not return it to the trigger. */
  const leaving = useRef(false)
  /** The opened menu still has to scroll its active option into view (once the list is bounded and that option is loaded). */
  const reveal = useRef(false)
  const id = useId()
  const selected = options.find(option => option.value === value)
  const triggerText = value ? selectedLabel ?? selected?.label ?? value : placeholder
  const visible = useMemo(() => {
    const needle = normalize(query.trim())
    if (!needle) return options
    return options.filter(option => normalize(`${option.label} ${option.description ?? ''} ${option.keywords ?? ''}`).includes(needle))
  }, [options, query])
  const active = activeValue == null ? -1 : visible.findIndex(option => option.value === activeValue)
  const firstShown = visible[0]?.value
  // Taken before paint, so the option shown highlighted is the one Enter chooses.
  useLayoutEffect(() => {
    if (open && activeValue === undefined && firstShown !== undefined) setActiveValue(firstShown)
  }, [open, activeValue, firstShown])
  // A highlighted option that disappears is let go, so it is not highlighted again if it returns.
  useLayoutEffect(() => {
    if (!open || activeValue == null) return
    if (active >= 0) shownValue.current = activeValue
    else if (shownValue.current === activeValue) setActiveValue(null)
  }, [open, active, activeValue])
  const setOpen = (next: boolean) => {
    setOpenState(next)
    focusInside.current = false
    shownValue.current = null
    if (next) {
      setQuery('')
      // The chosen option, even before it has loaded; with nothing chosen and no "none" option, the first one.
      setActiveValue(value === '' && !options.some(option => option.value === '') ? undefined : value)
      reveal.current = true
    }
    onOpenChange?.(next)
  }
  /** Scrolls the list, and never the page, so the option at `index` is in view. */
  const show = (index: number) => {
    const box = list.current
    const option = box?.querySelector<HTMLElement>(`[data-index="${index}"]`)
    if (!box || !option) return
    if (option.offsetTop < box.scrollTop) box.scrollTop = option.offsetTop
    else if (option.offsetTop + option.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = option.offsetTop + option.offsetHeight - box.clientHeight
  }
  const revealActive = () => {
    const box = list.current
    // Until the popover is placed the list is not yet bounded to the available height, so it cannot scroll.
    if (!reveal.current || active < 0 || !box || box.scrollHeight <= box.clientHeight) return
    reveal.current = false
    show(active)
  }
  const revealLatest = useRef(revealActive)
  useLayoutEffect(() => {
    revealLatest.current = revealActive
    revealActive()
  })
  useLayoutEffect(() => {
    const box = list.current
    if (!open || !box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => revealLatest.current())
    observer.observe(box)
    return () => observer.disconnect()
  }, [open])
  useLayoutEffect(() => {
    // The focused control inside the open menu was removed and focus fell to the page: continue in the search field.
    if (!open || !focusInside.current) return
    const current = document.activeElement
    if (!current || current === document.body) search.current?.focus()
  })
  // Closing returns focus to the trigger (Radix), except after a click elsewhere or leaving with Tab.
  const choose = (option: SearchableSelectOption) => {
    onChange(option.value)
    setOpen(false)
  }
  const move = (index: number) => {
    reveal.current = false
    if (!visible.length) return
    const next = Math.max(0, Math.min(visible.length - 1, index))
    setActiveValue(visible[next]!.value)
    show(next)
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing(event.nativeEvent)) {
      // Kept from the popover's focus scope, which would wrap Tab back to this field and select its text mid-composition.
      if (event.key === 'Tab') event.stopPropagation()
      return
    }
    if (event.key === 'ArrowDown') move(active + 1)
    else if (event.key === 'ArrowUp') move(active < 0 ? visible.length - 1 : active - 1)
    else if (event.key === 'PageDown') move(active + 8)
    else if (event.key === 'PageUp') move(active < 0 ? 0 : active - 8)
    else if (event.key === 'Enter') { if (active >= 0) choose(visible[active]!) }
    else return
    event.preventDefault()
  }
  /**
   * Tab past the menu's last control, or Shift+Tab before its first, leaves
   * from the trigger's place in the page; between them (the search field and
   * a Retry) Tab stays in the menu. The popover would otherwise wrap around.
   */
  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || composing(event.nativeEvent)) return
    if (!content.current || !trigger.current) return
    const stops = tabStops(content.current)
    const index = stops.indexOf(document.activeElement as HTMLElement)
    if (event.shiftKey ? index > 0 : index < 0 || index < stops.length - 1) return
    event.preventDefault()
    // With no control on that side of the trigger, closing returns focus to the trigger.
    leaving.current = focusBeside(trigger.current, event.shiftKey ? -1 : 1, content.current)
    setOpen(false)
  }
  const activeId = active >= 0 ? `${id}-option-${active}` : undefined
  return <Popover open={open && !disabled} onOpenChange={setOpen}>
    <PopoverAnchor asChild>
      <div className={cn('relative min-w-0', className)}>
        <PopoverTrigger asChild><button ref={trigger} type="button" disabled={disabled} aria-label={ariaLabel}
          onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) } }}
          className={cn('flex h-9 w-full items-center justify-between gap-1.5 rounded-md border border-border bg-input px-3 text-left text-sm transition-colors',
            'hover:bg-accent focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
            'text-foreground', value && clearLabel && 'pr-8')}>
          <span className="min-w-0 truncate" title={triggerText}>{triggerText}</span>
          {!(value && clearLabel) && <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
        </button></PopoverTrigger>
        {value && clearLabel && <button type="button" disabled={disabled} aria-label={clearLabel} title={clearLabel}
          onClick={() => { onChange(''); trigger.current?.focus() }}
          className="absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          <X className="size-3.5" aria-hidden="true" />
        </button>}
      </div>
    </PopoverAnchor>
    <PopoverContent ref={content} align="start" sideOffset={4} collisionPadding={8} aria-label={ariaLabel}
      onFocus={() => { focusInside.current = true }}
      onBlur={event => { if (event.relatedTarget && !content.current?.contains(event.relatedTarget as Node)) focusInside.current = false }}
      onKeyDown={menuKeyDown}
      // Escape that cancels a composition belongs to the input method; the menu stays open.
      onEscapeKeyDown={event => { if (composing(event)) event.preventDefault() }}
      onCloseAutoFocus={event => { if (leaving.current) { leaving.current = false; event.preventDefault() } }}
      className="flex max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] min-w-[min(18rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] flex-col gap-1 overflow-hidden p-2">
      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input ref={search} autoFocus role="combobox" aria-label={searchPlaceholder} aria-expanded aria-controls={`${id}-list`} aria-autocomplete="list"
          aria-activedescendant={activeId} placeholder={searchPlaceholder} value={query} className="h-8 pl-8"
          onChange={event => { setQuery(event.target.value); setActiveValue(undefined) }} onKeyDown={keyDown} />
      </div>
      {status && <div className="shrink-0 space-y-1 px-1 text-xs text-muted-foreground">{status}</div>}
      <div ref={list} id={`${id}-list`} role="listbox" aria-label={ariaLabel} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {visible.map((option, index) => <div key={option.value || '\u0000'} id={`${id}-option-${index}`} data-index={index} role="option" aria-selected={option.value === value}
          onPointerDown={event => event.preventDefault()} onPointerMove={event => { if (event.pointerType !== 'touch') setActiveValue(option.value) }} onClick={() => choose(option)}
          className={cn('flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm', index === active ? 'bg-accent text-foreground' : 'text-muted-foreground')}>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-foreground" title={option.label}>{option.label}</span>
            {option.description && <span className="block truncate text-xs text-muted-foreground" title={option.description}>{option.description}</span>}
          </span>
          {option.value === value && <Check size={12} className="mt-1 shrink-0 text-accent-foreground" aria-hidden="true" />}
        </div>)}
        {visible.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">{emptyMessage}</p>}
      </div>
    </PopoverContent>
  </Popover>
}
