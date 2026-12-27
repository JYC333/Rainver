import { useEffect, useRef, useState, useSyncExternalStore, type SyntheticEvent } from 'react'
import { useAppTranslation } from '../../i18n'
import type { FileSource } from '../../api/fileContent'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { Button } from '../ui/button'
import { Skeleton } from '../ui/skeleton'
import { failureOf, type PdfFailure } from '../pdf/pdfFeed'
import type { FileKind } from './fileKind'

/** How much of a text is shown. */
export const SHOWN_TEXT_BYTES = 2 * 1024 * 1024

export interface InlineFileProps {
  /** Identifies the open file; it is not opened again while this stays. */
  documentKey: string
  kind: Exclude<FileKind, 'pdf'>
  label: string
  /** The bytes, for a text. */
  source: FileSource
  /** An address of the bytes, for a picture, sound or video. */
  address: string
  /** Asks whether the file can still be read, and returns the address it has now. Rejects with the refusal. */
  check: () => Promise<string>
}

type State = 'loading' | 'ready' | 'unplayable' | PdfFailure

/** A stored file that is no PDF, shown in the page. Text is always shown as text, so a page or a drawing with a script in it never runs. */
export function InlineFile(props: InlineFileProps) {
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <OpenFile key={`${epoch}:${props.documentKey}`} {...props} />
}

function OpenFile({ kind, label, source, address, check }: InlineFileProps) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<State>('loading')
  const [attempt, setAttempt] = useState(0)
  const [text, setText] = useState({ shown: '', cut: false })
  // The address it was opened at stays while it works: another one would start it again.
  const [opened, setOpened] = useState(address)
  /** Where a sound or a video was when its address stopped working, and whether it played. */
  const resume = useRef<{ at: number; playing: boolean } | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  useEffect(() => {
    if (kind !== 'text') return
    const controller = new AbortController(), { signal } = controller
    setState('loading')
    void (async () => {
      const size = await source.byteLength(signal), end = Math.min(size, SHOWN_TEXT_BYTES)
      const bytes = end ? await source.readRange(0, end, signal) : new Uint8Array()
      if (signal.aborted) return
      // `stream` leaves out a character that the cut went through.
      setText({ shown: new TextDecoder().decode(bytes, { stream: end < size }), cut: end < size }); setState('ready')
    })().catch((error: unknown) => { if (!signal.aborted) setState(failureOf(error)) })
    return () => controller.abort()
  }, [kind, attempt]) // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * An element says only that it stopped. Why is asked once. A file that has moved, as an upload does when it is saved, goes on
   * at its new address where it was; nothing else is tried again by itself.
   */
  const stopped = ({ currentTarget: element }: SyntheticEvent<HTMLImageElement | HTMLMediaElement>) => {
    if (element instanceof HTMLMediaElement) resume.current = { at: element.currentTime, playing: !element.paused }
    setState('loading')
    void check().then(now => { if (alive.current) { if (now === opened) setState('unplayable'); else setOpened(now) } },
      (error: unknown) => { if (alive.current) setState(failureOf(error)) })
  }
  const ready = ({ currentTarget: element }: SyntheticEvent<HTMLImageElement | HTMLMediaElement>) => {
    const before = resume.current
    resume.current = null
    if (before && element instanceof HTMLMediaElement) {
      element.currentTime = before.at
      if (before.playing) void element.play().catch(() => {})
    }
    setState('ready')
  }
  const element = { src: opened, onError: stopped }
  const open = state === 'loading' || state === 'ready'

  return <section aria-label={label} className="flex h-full min-h-0 min-w-0 flex-col overflow-auto bg-muted">
    {state === 'loading' && <div role="status" className="mx-auto w-full max-w-2xl space-y-3 p-6"><span className="text-sm text-muted-foreground">{t('file_viewer.loading')}</span><Skeleton className="h-40 w-full" /></div>}
    {open && kind === 'image' && <img key={attempt} {...element} alt={label} onLoad={ready} className={state === 'ready' ? 'm-auto max-h-full max-w-full object-contain p-3' : 'sr-only'} />}
    {open && kind === 'audio' && <audio key={attempt} {...element} controls preload="metadata" aria-label={label} onLoadedMetadata={ready} className={state === 'ready' ? 'm-auto w-full max-w-xl p-3' : 'sr-only'} />}
    {open && kind === 'video' && <video key={attempt} {...element} controls playsInline preload="metadata" aria-label={label} onLoadedMetadata={ready} className={state === 'ready' ? 'm-auto max-h-full max-w-full p-3' : 'sr-only'} />}
    {state === 'ready' && kind === 'text' && <>
      {text.cut && <p role="status" className="shrink-0 border-b border-border bg-background px-4 py-2 text-sm text-muted-foreground">{t('file_viewer.text_cut')}</p>}
      <pre tabIndex={0} className="min-h-full whitespace-pre-wrap break-words bg-background p-4 font-mono text-sm">{text.shown || t('file_viewer.empty')}</pre>
    </>}
    {!open && <div role="alert" className="mx-auto max-w-lg space-y-2 p-6 text-sm">
      <p className="font-medium">{t(`file_viewer.${state}`)}</p>
      <p className="text-muted-foreground">{t(`file_viewer.${state}_hint`)}</p>
      {(state === 'failed' || state === 'changed') && <Button variant="outline" size="sm" className="max-md:min-h-[44px]"
        onClick={() => { setState('loading'); setAttempt(value => value + 1) }}>{t('file_viewer.retry')}</Button>}
    </div>}
  </section>
}
