import { ComposerSuggestions } from './ComposerSuggestions'
import { hasSkillReference, skillReferenceRanges, skillReferenceText, SkillMenuEmptyHint, useAvailableSkills, type SkillReferenceRange } from './conversationSkills'
import { useAppTranslation } from '../../i18n'
import { Textarea } from '../../components/ui/textarea'
import { forwardRef, useEffect, useLayoutEffect, useState, useRef, type ChangeEvent, type ReactNode } from 'react'
import type { ConversationInputPart, ConversationInputSkillPart } from '@rainver/protocol'
import { useConversationInputSendGuard } from './ConversationInputComposer'

export function ConversationTextEditor({ input, onInputChange, onSend, placeholder, disabled, inputParts, onInputPartsChange, sessionId, projectId, agentId, maxLength, ariaLabel }: {
  input: string; onInputChange: (value: string, caret: number, event?: ChangeEvent<HTMLTextAreaElement>) => void; onSend: () => void; placeholder: string; disabled: boolean
  inputParts: ConversationInputPart[]; onInputPartsChange?: (parts: ConversationInputPart[]) => void
  sessionId?: string | null; projectId?: string | null; agentId?: string | null; maxLength?: number; ariaLabel?: string
}) {
  const { t } = useAppTranslation()
  const canSend = useConversationInputSendGuard()
  const textarea = useRef<HTMLTextAreaElement>(null)
  const suggestionAnchor = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState<{ from: number; to: number; query: string } | null>(null)
  const [index, setIndex] = useState(0)
  const { skills, loading, loaded, error } = useAvailableSkills({ sessionId, projectId, agentId, enabled: !!range && !!onInputPartsChange })
  const suggestions = skills.filter(skill => skill.display_name.toLowerCase().includes(range?.query.toLowerCase() ?? '')
    && !inputParts.some(part => part.kind === 'skill' && part.skill_package_id === skill.skill_package_id)).slice(0, 12)
  // Older drafts stored selections separately from their text. Keep them visible
  // when restored, while newly selected references are inserted at the caret.
  useEffect(() => {
    const missing = inputParts.filter((part): part is ConversationInputSkillPart => part.kind === 'skill' && !hasSkillReference(input, part))
    if (missing.length) {
      const restored = [input, ...missing.map(skillReferenceText)].filter(Boolean).join(' ')
      onInputChange(restored, restored.length)
    }
  }, [input, inputParts, onInputChange])
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return
    textarea.current?.focus()
    textarea.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  }, [input])
  // A restored draft and a width change can reflow text without an input event.
  useLayoutEffect(() => {
    const field = textarea.current
    if (!field || getComputedStyle(field).getPropertyValue('field-sizing') === 'content') return
    const fit = () => {
      const scrollTop = field.scrollTop
      field.style.height = 'auto'
      field.style.height = `${field.scrollHeight}px`
      field.scrollTop = scrollTop
    }
    fit()
    let width = field.clientWidth
    const observer = typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => {
      if (field.clientWidth === width) return
      width = field.clientWidth
      fit()
    })
    if (observer) observer.observe(field)
    return () => {
      if (observer) observer.disconnect()
      field.style.removeProperty('height')
    }
  }, [input])
  function updateRange(value: string, caret: number) {
    const match = /(?:^|\s)[/@]([^\s/@]*)$/.exec(value.slice(0, caret))
    setRange(match && onInputPartsChange ? { from: caret - match[1]!.length - 1, to: caret, query: match[1]! } : null)
    setIndex(0)
  }
  const selectedSkills = inputParts.filter((part): part is ConversationInputSkillPart => part.kind === 'skill')
  const references = skillReferenceRanges(input, selectedSkills)
  function changeText(text: string, caret: number, event?: ChangeEvent<HTMLTextAreaElement>) {
    const nextParts = inputParts.filter(part => part.kind !== 'skill' || hasSkillReference(text, part))
    if (nextParts.length !== inputParts.length) onInputPartsChange?.(nextParts)
    onInputChange(text, caret, event)
    updateRange(text, caret)
  }
  // A reference is one token, like an @mention: Backspace or Delete next to it
  // removes the whole reference and its selection instead of breaking it.
  function deleteReference(key: string, target: HTMLTextAreaElement): boolean {
    if (target.selectionStart !== target.selectionEnd) return false
    const caret = target.selectionStart
    const hit = references.find(reference => key === 'Backspace' ? caret > reference.from && caret <= reference.to : caret >= reference.from && caret < reference.to)
    if (!hit) return false
    pendingCaret.current = hit.from
    changeText(input.slice(0, hit.from) + input.slice(hit.to), hit.from)
    return true
  }
  function choose(selected: number) {
    const skill = suggestions[selected]
    if (!skill || !range || disabled || !onInputPartsChange || inputParts.filter(part => part.kind === 'skill').length >= 4) return
    onInputPartsChange([...inputParts, skill])
    const reference = skillReferenceText(skill) + (/^\s/u.test(input.slice(range.to)) ? '' : ' ')
    pendingCaret.current = range.from + reference.length
    onInputChange(input.slice(0, range.from) + reference + input.slice(range.to), pendingCaret.current)
    setRange(null)
    textarea.current?.focus()
  }
  return <div ref={suggestionAnchor} className="relative">
    {range && onInputPartsChange && <ComposerSuggestions anchorRef={suggestionAnchor} onDismiss={() => setRange(null)}>
      <div className="min-h-0 max-h-64 overflow-auto p-1" role="listbox" aria-label={t('skill_packages.invoke')}>
      {suggestions.map((skill, itemIndex) => <button key={skill.skill_package_id} type="button" role="option" aria-selected={itemIndex === index}
        onMouseDown={event => event.preventDefault()} onClick={() => choose(itemIndex)} className={`block w-full rounded p-2 text-left text-sm ${itemIndex === index ? 'bg-accent' : ''}`}>
        /{skill.display_name} <span className="text-xs text-muted-foreground">{skill.package_hash.slice(0, 8)}</span>
      </button>)}
      {(!suggestions.length || error || inputParts.filter(part => part.kind === 'skill').length >= 4) && <p className="p-2 text-xs">{error || (loading ? t('management_ui.skills.loading_detail') : inputParts.filter(part => part.kind === 'skill').length >= 4 ? t('skill_packages.limit') : loaded && !skills.length ? <SkillMenuEmptyHint /> : t('skill_packages.no_matches'))}</p>}
    </div></ComposerSuggestions>}
    {references.length > 0 && <SkillReferenceBackdrop ref={backdrop} text={input} references={references} />}
    <Textarea ref={textarea} value={input} maxLength={maxLength} aria-label={ariaLabel}
      onChange={event => changeText(event.target.value, event.target.selectionStart, event)}
      onScroll={event => { if (backdrop.current) backdrop.current.scrollTop = event.currentTarget.scrollTop }}
      onClick={event => updateRange(event.currentTarget.value, event.currentTarget.selectionStart)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if ((event.key === 'Backspace' || event.key === 'Delete') && !disabled && deleteReference(event.key, event.currentTarget)) { event.preventDefault(); return }
        if (range) {
          if (event.key === 'Escape') { event.preventDefault(); setRange(null); return }
          if (suggestions.length && !event.shiftKey && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) {
            event.preventDefault()
            if (event.key === 'Enter' || event.key === 'Tab') choose(Math.min(index, suggestions.length - 1))
            else setIndex(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length)
            return
          }
        }
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (canSend()) onSend() }
      }} placeholder={placeholder} disabled={disabled} rows={1}
      className="relative min-h-0 py-4 max-h-[min(30dvh,10rem,var(--direct-draft-max-height,100dvh))] [field-sizing:content] resize-none overflow-y-auto placeholder-shown:truncate border-0 bg-transparent shadow-none [scrollbar-gutter:stable] focus-visible:ring-0" />
  </div>
}

/**
 * Highlights Skill references behind a plain textarea. It repeats the
 * textarea's text box (padding, font, wrapping, scrollbar gutter) with
 * transparent text, so each mark sits exactly under its reference.
 */
const SkillReferenceBackdrop = forwardRef<HTMLDivElement, { text: string; references: SkillReferenceRange[] }>(function SkillReferenceBackdrop({ text, references }, ref) {
  const pieces: ReactNode[] = []
  let at = 0
  for (const reference of references) {
    if (reference.from < at) continue
    pieces.push(text.slice(at, reference.from))
    pieces.push(<mark key={reference.from} data-skill-reference="true" className="rounded bg-primary/15 text-transparent">{text.slice(reference.from, reference.to)}</mark>)
    at = reference.to
  }
  pieces.push(text.slice(at))
  return <div ref={ref} aria-hidden="true" data-conversation-draft-backdrop
    className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-4 text-sm text-transparent [scrollbar-gutter:stable]">
    {pieces}
  </div>
})
