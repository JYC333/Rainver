import { useState } from 'react'
import { AmbientImageSchema, AMBIENT_RECORD_MAX_IMAGES, splitAmbientImageText, type AmbientImage } from '@rainver/protocol'
import { ChevronDown, Terminal, Wrench } from 'lucide-react'
import type { ImportedSessionRecord } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { Tool, ToolContent, ToolHeader } from '../../components/ai-elements/tool'

type TranscriptEntry = { kind: 'message'; record: ImportedSessionRecord }
  | { kind: 'activity'; records: ImportedSessionRecord[] }

/** Keep source order and record identities; only consecutive activity is folded. */
function transcriptEntries(records: ImportedSessionRecord[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  for (const record of records) {
    if (record.kind === 'user_message' || record.kind === 'agent_message') {
      entries.push({ kind: 'message', record })
    } else {
      const previous = entries[entries.length - 1]
      if (previous?.kind === 'activity') previous.records.push(record)
      else entries.push({ kind: 'activity', records: [record] })
    }
  }
  return entries
}

export function ImportedSessionTranscript({ records, pickable, picked, onPickedChange }: {
  records: ImportedSessionRecord[]
  pickable: boolean
  picked: string[]
  onPickedChange: (recordId: string, next: boolean) => void
}) {
  const { t } = useAppTranslation()
  const pickedIds = new Set(picked)
  const row = (record: ImportedSessionRecord) => <RecordRow
    key={record.id}
    record={record}
    pickable={pickable}
    picked={pickedIds.has(record.id)}
    onPickedChange={next => onPickedChange(record.id, next)}
  />
  return <div className="mx-auto max-w-3xl space-y-3">
    {transcriptEntries(records).map(entry => {
      if (entry.kind === 'message') return row(entry.record)
      const selected = entry.records.filter(record => pickedIds.has(record.id)).length
      return <Collapsible key={entry.records[0]!.id} className="min-w-0" data-testid="imported-activity">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group h-auto max-w-full justify-start whitespace-normal py-2 text-left">
            <Wrench className="size-3.5 shrink-0" />
            {t('conversation_ui.imported.activity', { count: entry.records.length })}
            {selected > 0 && <span>{t('conversation_ui.imported.picked', { count: selected })}</span>}
            <ChevronDown className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-1 border-l border-border pl-2">
          {entry.records.map(row)}
        </CollapsibleContent>
      </Collapsible>
    })}
  </div>
}

function RecordRow({ record, pickable, picked, onPickedChange }: {
  record: ImportedSessionRecord
  pickable: boolean
  picked: boolean
  onPickedChange: (picked: boolean) => void
}) {
  const { t } = useAppTranslation()
  const user = record.kind === 'user_message'
  const message = user || record.kind === 'agent_message'
  return <div
    className={`group flex items-start gap-2 rounded ${user ? 'justify-end pl-6' : message ? 'pr-6' : ''} ${picked ? 'bg-accent/40' : ''}`}
    data-role={user ? 'user' : message ? 'agent' : undefined}
  >
    {pickable && <label className={`flex shrink-0 items-start pt-2 ${user ? 'order-last' : ''} ${picked ? '' : 'opacity-60 focus-within:opacity-100 group-hover:opacity-100'}`}>
      <input type="checkbox" checked={picked} aria-label={t('conversation_ui.imported.pick_record')}
        onChange={event => onPickedChange(event.target.checked)} />
    </label>}
    <div className={`min-w-0 ${message ? 'max-w-full sm:max-w-[82%]' : 'flex-1'}`}><RecordBody record={record} /></div>
  </div>
}

function RecordBody({ record }: { record: ImportedSessionRecord }) {
  const { t } = useAppTranslation()
  if (record.kind === 'tool_call') {
    return <Tool>
      <ToolHeader type="dynamic-tool" title={record.tool_name ?? t('conversation_ui.imported.tool_call')}
        state="output-available" statusIndicator={<span className="text-[11px] text-muted-foreground">{record.tool_status}</span>} />
      <ToolContent>
        <TranscriptContent text={record.tool_input ?? ''} technical />
        {record.tool_output && <TranscriptContent text={record.tool_output} truncated={record.truncated} technical />}
      </ToolContent>
    </Tool>
  }
  if (record.kind === 'user_message' || record.kind === 'agent_message') {
    const user = record.kind === 'user_message'
    return <div className={user
      ? 'rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-primary-foreground'
      : 'rounded-2xl rounded-bl-sm border border-border bg-muted/60 px-3 py-2'}>
      <div className={`mb-1 text-[11px] font-medium ${user ? 'text-primary-foreground/75' : 'text-muted-foreground'}`}>
        {t(user ? 'conversation_ui.imported.you' : 'conversation_ui.imported.agent')}
      </div>
      <TranscriptContent text={record.text ?? ''} truncated={record.truncated} raw={record.raw_json} />
    </div>
  }
  return <Collapsible>
    <CollapsibleTrigger asChild>
      <Button variant="ghost" size="sm" className="group max-w-full justify-start">
        <Terminal className="size-3.5 shrink-0" />
        {t(record.kind === 'plan' ? 'conversation_ui.imported.plan' : 'conversation_ui.imported.other_activity')}
        <ChevronDown className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <TranscriptContent text={record.text ?? (typeof record.raw_json === 'string' ? record.raw_json : JSON.stringify(record.raw_json ?? null, null, 2))} truncated={record.truncated} technical />
    </CollapsibleContent>
  </Collapsible>
}

function TranscriptContent({ text, truncated = false, raw, technical = false }: { text: string; truncated?: boolean; raw?: unknown; technical?: boolean }) {
  const { t } = useAppTranslation()
  const inline = splitAmbientImageText(text)
  const payload = raw && typeof raw === 'object' ? raw as { images?: unknown; images_omitted?: boolean } : null
  const images = [...inline.images]
  let omitted = inline.omitted || payload?.images_omitted === true
  if (Array.isArray(payload?.images)) {
    for (const candidate of payload.images.slice(0, AMBIENT_RECORD_MAX_IMAGES)) {
      const parsed = AmbientImageSchema.safeParse(candidate)
      if (parsed.success && images.length < AMBIENT_RECORD_MAX_IMAGES) images.push(parsed.data)
      else omitted = true
    }
  }

  return <div className={`space-y-2 ${technical ? 'font-mono text-xs text-muted-foreground' : 'text-sm'}`}>
    {(inline.text.trim() || (truncated && !omitted)) && (
      <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{inline.text}{truncated && !omitted && ' …'}</p>
    )}
    {images.map((image, index) => <TranscriptImage key={index} image={image} />)}
    {omitted && <p className="text-xs opacity-75">{t('conversation_ui.imported.image_unavailable')}</p>}
  </div>
}

function TranscriptImage({ image }: { image: AmbientImage }) {
  const { t } = useAppTranslation()
  const [failed, setFailed] = useState(false)
  if (failed) return <p className="text-xs opacity-75">{t('conversation_ui.imported.image_unavailable')}</p>
  return <img className="max-h-[24rem] max-w-full rounded-lg object-contain" loading="lazy" decoding="async"
    src={`data:${image.mime_type};base64,${image.data}`} alt={t('conversation_ui.imported.image_alt')}
    onError={() => setFailed(true)} />
}
