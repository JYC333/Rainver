import { createContext, useContext, useState, type ReactNode } from 'react'
import { RUN_OUTPUT_LINK_PREFIX, type TurnOutputs } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'

/**
 * What a local link in a reply can do. `outputs` is what each launch of the
 * producing Run delivered that this reader can open; `outputRef` is the launch
 * that wrote the text around the link. Without `outputs` a link is resolved on
 * click, still naming `outputRef` when the text has one (a reply read back
 * from history), so only that launch's file is read. Without either, the
 * server reads it only when the Run is known to have had one launch.
 */
export interface MarkdownFileActions {
  open: (path: string, outputRef?: string) => void
  outputs?: TurnOutputs
  outputRef?: string
  allowLegacyOutputs?: boolean
}

export const MarkdownFileContext = createContext<MarkdownFileActions | null>(null)

/** The text of one launch: its Run output links name that launch's files. */
export function MarkdownOutputScope({ outputRef, children }: { outputRef?: string; children: ReactNode }) {
  const parent = useContext(MarkdownFileContext)
  if (!parent || !outputRef) return <>{children}</>
  return <MarkdownFileContext.Provider value={{ ...parent, outputRef }}>{children}</MarkdownFileContext.Provider>
}

type OutputLinkState = 'ready' | 'pending' | 'unavailable' | null

/** Decided before a click: only a file its own launch delivered and this reader may read is offered. */
export function outputLinkState(actions: MarkdownFileActions | null, href: string | undefined): OutputLinkState {
  if (!actions?.outputs || !href?.startsWith(RUN_OUTPUT_LINK_PREFIX)) return null
  if (!actions.outputRef && actions.allowLegacyOutputs) return null
  const launch = actions.outputs.find(entry => entry.ref === actions.outputRef)
  if (!launch) return 'unavailable'
  if (launch.state === 'pending') return 'pending'
  let name: string
  try { name = decodeURIComponent(href.slice(RUN_OUTPUT_LINK_PREFIX.length)).replace(/(?::\d+|#L\d+)$/, '') } catch { return 'unavailable' }
  return launch.state === 'delivered' && launch.files.includes(name) ? 'ready' : 'unavailable'
}

/** The link's own words stay in the reply; only the action is withheld, with the reason beside it. */
function OutputNotReady({ state, children }: { state: 'pending' | 'unavailable'; children?: ReactNode }) {
  const { t } = useAppTranslation()
  return <span className="wrap-anywhere" data-output-link={state}>
    <span className="font-medium text-muted-foreground">{children}</span>
    <span role="status" className="ml-1 text-xs text-muted-foreground" title={t(state === 'pending' ? 'file_preview.output_pending' : 'file_preview.output_not_delivered')}>
      {t(state === 'pending' ? 'file_preview.inline_pending' : 'file_preview.inline_unavailable')}
    </span>
  </span>
}

/** Produced only by the trusted post-sanitize local-link transform. */
export function LocalMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const actions = useContext(MarkdownFileContext)
  const [unavailable, setUnavailable] = useState(false)
  const { t } = useAppTranslation()
  const state = outputLinkState(actions, href)
  if (state === 'pending' || state === 'unavailable') return <OutputNotReady state={state}>{children}</OutputNotReady>
  return <>
    <button type="button" role="link" title={href} className="wrap-anywhere text-left font-medium text-primary underline" onClick={() => {
      if (actions && href) actions.open(href, actions.outputRef)
      else setUnavailable(true)
    }}>{children}</button>
    {unavailable && <span role="status" className="ml-2 text-sm text-muted-foreground">{t('file_preview.unavailable')}</span>}
  </>
}

export function LocalMarkdownImage({ src, alt }: { src: string; alt?: string }) {
  const actions = useContext(MarkdownFileContext)
  const { t } = useAppTranslation()
  const state = outputLinkState(actions, src)
  if (state === 'pending' || state === 'unavailable') return <span className="my-2 block"><OutputNotReady state={state}>{alt || t('file_preview.open_image')}</OutputNotReady></span>
  return <button type="button" className="my-2 block max-w-full break-all rounded-md border px-3 py-2 text-left text-sm text-primary" disabled={!actions} onClick={() => actions?.open(src, actions.outputRef)}>
    {alt || t('file_preview.open_image')}{!actions && ` · ${t('file_preview.unavailable')}`}
  </button>
}
