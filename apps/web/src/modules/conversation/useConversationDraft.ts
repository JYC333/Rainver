import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ConversationInputPart } from '@rainver/protocol'
import { ApiRequestError, conversationInputApi } from '../../api/client'
import type { ConversationInputFileSource } from './ConversationInputComposer'
import { useConversationScope } from './ConversationScope'
import { sessionEpoch } from '../../lib/sessionResidue'
import {
  clearConversationDraft,
  draftFileSearchQuery,
  readConversationDraft,
  writeConversationDraft,
  type ConversationDraftRouteChoice,
} from './conversationDraft'

/**
 * The composer's current input, with a version per field. A version moves on
 * every edit, so a slow restore can tell an untouched field from one the
 * person changed meanwhile, even when the edit put back the same value.
 */
export interface VersionedConversationDraft<T> {
  value: T
  parts: ConversationInputPart[]
  textVersion: number
  pastedText: string
  pasteVersion: number
  partsVersion: number
}

interface ConversationDraftOptions<T> {
  /** Store key of the destination the draft belongs to (`conversationDraft.ts`). */
  destination: string
  /** Opt-in domain policy, checked before restore and every storage write. */
  isTextPersistable?: (text: string) => boolean
  /** Dialog composers can close before the ordinary debounce has elapsed. */
  flushOnUnmount?: boolean
  initialValue: () => T
  textOf: (value: T) => string
  withText: (value: T, text: string) => T
  /** The Session whose input-file search re-validates a restored file reference. */
  sessionId?: string | null
  /**
   * Before a Session exists, the Folder roots a restored file reference must
   * fall under; omitted keeps the reference for send-time validation.
   */
  fileSources?: readonly ConversationInputFileSource[]
  /** The route the person chose for this draft, kept with it (Room drafts only). */
  routeChoiceOf?: (value: T) => ConversationDraftRouteChoice | null
  /** Restored text was written into the value (the Room editor redraws from it, with the saved route choice). */
  onTextRestored?: (text: string, routeChoice: ConversationDraftRouteChoice | null) => void
}

/** A restore under way: the stored draft and the input it started from, read once per destination. */
interface PendingRestore {
  destination: string
  text: string
  parts: ConversationInputPart[]
  routeChoice: ConversationDraftRouteChoice | null
  textVersion: number
  pastedText: string
  pasteVersion: number
  partsVersion: number
}

// One tab can close and reopen a conversation while its command is settling.
const pendingSubmissions = new Map<string, { epoch: number; done: Promise<void> }>()

type DraftWrite = Parameters<typeof writeConversationDraft>[0]
function draftContents(draft: DraftWrite): string {
  return JSON.stringify([draft.destination, draft.text.trim(), draft.pasted_text ?? '', draft.input_parts, draft.route_choice ?? null])
}

/**
 * The composer draft both conversation surfaces share: versioned input state,
 * restoring a stored draft for the destination after its attachments are
 * re-validated, and persisting edits once that restore has settled.
 *
 * The stored draft and the input it is compared against are captured once
 * per destination. A re-run of the restore (a new request lifetime) only
 * re-validates; it never re-reads the store or re-snapshots the input, which
 * would count edits made while validation was pending as untouched and let
 * the old draft overwrite them. Parent renders do not restart it at all:
 * the options are read through a ref.
 */
export function useConversationDraft<T>(options: ConversationDraftOptions<T>) {
  const { destination } = options
  const epoch = sessionEpoch()
  const scope = useConversationScope()
  const optionsRef = useRef(options)
  optionsRef.current = options
  const [value, setValueState] = useState(options.initialValue)
  const [parts, setPartsState] = useState<ConversationInputPart[]>([])
  const [pastedText, setPastedTextState] = useState('')
  const draftRef = useRef<VersionedConversationDraft<T>>({ value, parts, pastedText, textVersion: 0, pasteVersion: 0, partsVersion: 0 })
  /** The destination whose stored draft has been restored; edits persist only once it matches. */
  const readyRef = useRef<string | null>(null)
  const pendingRef = useRef<PendingRestore | null>(null)
  const mounted = useRef(false)
  const lastSavedContents = useRef<string | null>(null)
  const waitingToRestore = useRef<{ destination: string; baseline: VersionedConversationDraft<T> } | null>(null)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [editorId] = useState(() => crypto.randomUUID())
  const editId = useCallback((draft: VersionedConversationDraft<T>) =>
    `${editorId}:${draft.textVersion}:${draft.partsVersion}:${draft.pasteVersion}`, [editorId])

  const saveDraft = useCallback((draft: DraftWrite, force = false) => {
    const contents = draftContents(draft)
    // Another mounted surface may have consumed this draft. Restoring it
    // here is not an edit and must not write it back on debounce or unmount.
    if (!force && contents === lastSavedContents.current) return
    writeConversationDraft(draft)
    lastSavedContents.current = contents
  }, [])

  const persist = useCallback((forSubmission = false) => {
    if (sessionEpoch() !== epoch) return
    const current = optionsRef.current
    const text = current.textOf(draftRef.current.value)
    if (current.isTextPersistable?.(text) === false) {
      clearConversationDraft(destination)
      return
    }
    const draft = draftRef.current
    const pending = pendingRef.current?.destination === destination ? pendingRef.current : null
    if (pending && draft.textVersion === pending.textVersion && draft.partsVersion === pending.partsVersion && draft.pasteVersion === pending.pasteVersion) return
    const inputParts = pending && draft.partsVersion === pending.partsVersion ? pending.parts : draft.parts
    const unchangedText = pending && draft.textVersion === pending.textVersion
    saveDraft({ destination, edit_id: editId(draft), text: unchangedText ? pending.text : text, input_parts: inputParts,
      pasted_text: pending && draft.pasteVersion === pending.pasteVersion ? pending.pastedText : draft.pastedText,
      route_choice: (unchangedText ? pending.routeChoice : current.routeChoiceOf?.(draft.value)) ?? undefined }, forSubmission)
  }, [destination, editId, epoch, saveDraft])

  const setValue = useCallback((next: T) => {
    if(optionsRef.current.isTextPersistable?.(optionsRef.current.textOf(next))===false)clearConversationDraft(optionsRef.current.destination)
    const current = draftRef.current
    draftRef.current = { ...current, value: next, textVersion: current.textVersion + 1 }
    setValueState(next)
  }, [])
  const setPastedText = useCallback((next: string) => {
    const current = draftRef.current
    draftRef.current = { ...current, pastedText: next, pasteVersion: current.pasteVersion + 1 }
    setPastedTextState(next)
  }, [])

  const setParts = useCallback((next: ConversationInputPart[]) => {
    const current = draftRef.current
    draftRef.current = { ...current, parts: next, partsVersion: current.partsVersion + 1 }
    setPartsState(next)
  }, [])

  useEffect(() => {
    if (readyRef.current === destination) {
      pendingRef.current = null
      return
    }
    let cancelled = false
    const restoreDraft = async () => {
      // A previous editor may still be receiving the write receipt for this draft.
      const baseline = draftRef.current
      const submission = pendingSubmissions.get(destination)
      if (submission?.epoch === sessionEpoch()) {
        waitingToRestore.current = { destination, baseline }
        await submission.done
      }
      if (cancelled || sessionEpoch() !== epoch) return
      waitingToRestore.current = null
      if (pendingRef.current?.destination !== destination) {
        readyRef.current = null
        const stored = readConversationDraft(destination)
        lastSavedContents.current = draftContents(stored ?? { destination, text: '', input_parts: [] })
        if (stored&&optionsRef.current.isTextPersistable?.(stored.text)===false)clearConversationDraft(destination)
        if (!stored||optionsRef.current.isTextPersistable?.(stored.text)===false) {
          pendingRef.current = null
          readyRef.current = destination
          if (draftRef.current !== baseline) persist()
          return
        }
        const current = baseline
        pendingRef.current = {
          destination,
          text: stored.text,
          pastedText: stored.pasted_text ?? '',
          pasteVersion: current.pasteVersion,
          parts: stored.input_parts,
          routeChoice: stored.route_choice ?? null,
          textVersion: current.textVersion,
          partsVersion: current.partsVersion,
        }
      }
      const restore = pendingRef.current!
      const validated = await Promise.all(restore.parts.map(part => validateDraftPart(part, optionsRef.current, scope)))
      if (cancelled || sessionEpoch() !== epoch || pendingRef.current !== restore) return
      // Attachment validation can finish after the person starts composing.
      // Restore each untouched field without replacing edits made meanwhile.
      // Put back into the editor, not reset: a reset is the after-send clear,
      // and it would empty the restored input, which the next write then
      // deletes from storage.
      if (draftRef.current.textVersion === restore.textVersion) {
        const { withText, onTextRestored } = optionsRef.current
        setValue(withText(draftRef.current.value, restore.text))
        onTextRestored?.(restore.text, restore.routeChoice)
      }
      if (draftRef.current.partsVersion === restore.partsVersion) {
        setParts(validated.filter((part): part is ConversationInputPart => part !== null))
      }
      if (draftRef.current.pasteVersion === restore.pasteVersion) setPastedText(restore.pastedText)
      pendingRef.current = null
      readyRef.current = destination
      persist()
    }
    void restoreDraft()
    return () => { cancelled = true }
  }, [destination, epoch, scope, setParts, setValue, setPastedText, persist])

  const text = options.textOf(value)
  const routeChoice = options.routeChoiceOf?.(value) ?? null
  useEffect(() => {
    if (readyRef.current !== destination && pendingRef.current?.destination !== destination) return
    const timer = window.setTimeout(persist, 250)
    return () => window.clearTimeout(timer)
  }, [destination, parts, pastedText, routeChoice, text, persist])

  useEffect(() => {
    const epoch = sessionEpoch()
    return () => {
      const waiting = waitingToRestore.current
      if (optionsRef.current.flushOnUnmount && optionsRef.current.destination === destination
        && (readyRef.current === destination || pendingRef.current?.destination === destination
          || (waiting?.destination === destination && draftRef.current !== waiting.baseline))
        && epoch === sessionEpoch()) persist()
    }
  }, [destination, persist])

  const beginSubmission = useCallback((submitted: VersionedConversationDraft<T>, sentParts = submitted.parts) => {
    const epoch = sessionEpoch()
    const submittedEditId = editId(submitted)
    // Give this attempt its own stored edit id, even when the submission
    // reused text that was restored without rewriting storage.
    if (readyRef.current === destination || pendingRef.current?.destination === destination) persist(true)
    let release!: () => void
    const pending = { epoch, done: new Promise<void>(resolve => { release = resolve }) }
    pendingSubmissions.set(destination, pending)
    const finish = () => {
      if (pendingSubmissions.get(destination) === pending) pendingSubmissions.delete(destination)
      release()
    }
    let accepted = false
    const accept = (acceptedDestination = destination) => {
      if (accepted || sessionEpoch() !== epoch) return false
      accepted = true
      const current = draftRef.current
      const active = mounted.current && !scope.signal?.aborted && optionsRef.current.destination === destination
      const consumeText = current.textVersion === submitted.textVersion
      const consumePaste = current.pasteVersion === submitted.pasteVersion
      const nextValue = consumeText ? optionsRef.current.initialValue() : current.value
      const nextParts = current.parts.filter(part => !sentParts.includes(part))
      const nextPaste = consumePaste ? '' : current.pastedText

      const sameDestination = optionsRef.current.destination === destination
      const stored = readConversationDraft(destination)
      const ownsStored = stored?.edit_id === submittedEditId || stored?.edit_id === editId(current)
      if (active) {
        if (consumeText) setValue(nextValue)
        if (consumePaste) setPastedText(nextPaste)
        setParts(nextParts)
        pendingRef.current = null
        readyRef.current = acceptedDestination
        if (acceptedDestination !== destination && ownsStored) clearConversationDraft(destination)
      } else if (sameDestination) {
        // A receipt can arrive between layout unmount and the passive draft flush.
        readyRef.current = null
        pendingRef.current = null
        waitingToRestore.current = null
      }

      if (active || (sameDestination && ownsStored)) {
        const nextDraft = {
          destination: active ? acceptedDestination : destination,
          edit_id: editId(draftRef.current),
          text: optionsRef.current.textOf(nextValue), input_parts: nextParts, pasted_text: nextPaste,
          route_choice: optionsRef.current.routeChoiceOf?.(nextValue) ?? undefined,
        }
        if (active && acceptedDestination === destination && stored && !ownsStored) {
          // A different editor saved newer input during this send. Clear the
          // submitted fields here without overwriting that persisted draft.
          lastSavedContents.current = draftContents(nextDraft)
        } else saveDraft(nextDraft, true)
      } else if (stored?.edit_id === submittedEditId) {
        clearConversationDraft(destination)
      }
      finish()
      return active && consumeText
    }
    return { accept, finish }
  }, [destination, editId, persist, saveDraft, scope.signal, setParts, setPastedText, setValue])

  return { value, parts, pastedText, setPastedText, setValue, setParts, draftRef, beginSubmission, persistDraft: persist }
}

async function validateDraftPart<T>(
  part: ConversationInputPart,
  { sessionId, fileSources }: ConversationDraftOptions<T>,
  scope: ReturnType<typeof useConversationScope>,
): Promise<ConversationInputPart | null> {
  try {
    if (part.kind === 'image') {
      await conversationInputApi.imageBlob(part.media_id, scope)
      return part
    }
    if (part.kind !== 'file_reference') {
      // Resource parts are frozen by the server when the message is sent; a
      // browser draft keeps the opaque request and lets the current-file
      // producer revalidate it at send time. Skills are revalidated by send.
      return part
    }
    if (sessionId) {
      // The search accepts at most 200 characters while a path may run to
      // 4096; the file name finds the candidates and the full path picks the
      // reference back out of them.
      const result = await conversationInputApi.searchFiles(sessionId, draftFileSearchQuery(part.relative_path), undefined, scope)
      return result.items.some(item => item.project_folder_id === part.project_folder_id
        && item.workspace_location_id === part.workspace_location_id
        && item.relative_path === part.relative_path) || result.truncated
        ? part
        : null
    }
    if (!fileSources) return part
    return fileSources.some(source => source.projectFolderId === part.project_folder_id
      && (!source.workspaceLocationId || source.workspaceLocationId === part.workspace_location_id))
      ? part
      : null
  } catch (error) {
    return error instanceof ApiRequestError && [403, 404, 410].includes(error.status) ? null : part
  }
}
