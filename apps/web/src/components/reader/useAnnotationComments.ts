import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { readerApi } from '../../api/client'
import { errMsg } from '../../lib/utils'
import { beginCommentSend, clearCommentDraft, commentDraftsVersion, commentSending, finishCommentSend, isCommentSendCurrent, readCommentDrafts, subscribeCommentDrafts, writeCommentDraft, type ReaderDraftScope } from './commentDrafts'
import { useCommentThreads } from './useCommentThreads'

/**
 * The comments of the annotation a reader shows, and what the person has typed for any of the document's. Drafts belong
 * to their annotation and outlive the reader (commentDrafts.ts): switching annotations, closing the panel, leaving by any
 * route or a late reply never moves or clears what was typed elsewhere. `scope` is stable while the document is.
 */
export function useAnnotationComments({ scope, documentKey, selectedId, onAccessLost, onCommented }: {
  scope: ReaderDraftScope
  documentKey: string
  selectedId: string | null
  /** The comments of this annotation were refused: nothing of it may stay on screen. Its draft is gone already. */
  onAccessLost: (annotationId: string, error: unknown) => void
  onCommented?: (annotationId: string) => void
}) {
  useSyncExternalStore(subscribeCommentDrafts, commentDraftsVersion)
  // Pure reads on every render, so an expired draft is gone from view as soon as anything re-renders.
  const drafts = readCommentDrafts(scope)
  const thread = useCommentThreads({
    documentKey,
    onAccessLost: (annotationId, error) => { clearCommentDraft(scope, annotationId); onAccessLost(annotationId, error) },
  })
  const documentRef = useRef(documentKey)
  documentRef.current = documentKey
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // Sends this instance started; a send that an earlier reader of the document
  // started and that finishes while this one shows the annotation triggers a reread.
  const ownSends = useRef(new Map<string, number>())
  useEffect(() => { ownSends.current.clear() }, [documentKey])

  // A send started by an earlier instance (before the person left and came back) finishing now: reread so its comment appears.
  const foreignSendShown = selectedId !== null && commentSending(scope, selectedId) && !ownSends.current.has(selectedId)
  const foreignSendWas = useRef(false)
  useEffect(() => {
    if (foreignSendWas.current && !foreignSendShown && selectedId) thread.reload(selectedId)
    foreignSendWas.current = foreignSendShown
  }, [foreignSendShown, selectedId]) // eslint-disable-line react-hooks/exhaustive-deps

  const commented = useRef(onCommented)
  commented.current = onCommented
  const submit = useCallback(async (annotationId: string) => {
    const body = (readCommentDrafts(scope)[annotationId] ?? '').trim()
    if (!body) return
    // The claim lives with the draft: leaving and returning shows it pending and cannot post it twice.
    const claim = beginCommentSend(scope, annotationId, body)
    if (!claim) return
    ownSends.current.set(annotationId, claim.token)
    const key = documentRef.current
    try {
      // Adds the posted comments only; the thread's status is left to status writes.
      await thread.write(annotationId, () => readerApi.createComment(annotationId, { body }), result => current => {
        const existing = current.find(item => item.id === result.thread.id)
        if (!existing) return [...current, result.thread]
        const known = new Set(existing.comments.map(comment => comment.id))
        const added = result.thread.comments.filter(comment => !known.has(comment.id))
        return current.map(item => item === existing ? { ...item, comments: [...item.comments, ...added] } : item)
      }, () => isCommentSendCurrent(claim))
      // Clears only the text that was sent, and only within the same session.
      if (finishCommentSend(claim, true) && mounted.current && documentRef.current === key) commented.current?.(annotationId)
    } catch (error) {
      if (finishCommentSend(claim, false) && mounted.current && documentRef.current === key) toast.error(errMsg(error))
    } finally {
      if (ownSends.current.get(annotationId) === claim.token) ownSends.current.delete(annotationId)
    }
  }, [scope, thread])

  const setStatus = useCallback(async (annotationId: string, threadId: string, status: 'open' | 'resolved') => {
    // Sets the status only; comments are left to comment writes.
    await thread.write(annotationId, () => readerApi.updateThread(threadId, { status }),
      updated => current => current.map(item => item.id === threadId ? { ...item, status: updated.status, updated_at: updated.updated_at } : item))
  }, [thread])

  return {
    threads: thread.threads, status: thread.status, show: thread.show, submit, setStatus,
    drafts: new Set(Object.keys(drafts)),
    draft: selectedId ? drafts[selectedId] ?? '' : '',
    setDraft: (value: string) => { if (selectedId) writeCommentDraft(scope, selectedId, value) },
    pending: selectedId ? commentSending(scope, selectedId) : false,
  }
}
