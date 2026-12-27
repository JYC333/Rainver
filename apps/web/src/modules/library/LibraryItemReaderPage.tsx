import { ObjectNoteReferences } from '../knowledge/ObjectNoteReferences'
import {ProjectReaderTools} from '../projects/reading/ProjectReaderTools'
import {ReadingMethodEntry} from '../prompts/ReadingMethodEntry'
import {MaterialProcessingPanel} from './MaterialProcessingPanel'
import {AgentSearchProvenance} from './AgentSearchProvenance'
import { readingReturnTo } from './readingLinks'
import { ReadingSequenceNav } from './ReadingSequenceNav'
import { AgentMarkdownChoice } from './AgentMarkdownChoice'
import { useAppTranslation } from '../../i18n'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Link as RouterLink, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink } from 'lucide-react'
import { readerApi, notesApi, sourcesApi, informationDigestsApi, projectReadingApi } from '../../api/client'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { spacePath } from '../../core/navigation'
import { ALL_SPACES, isAllSpacesPath, withQuery } from '../../core/spacePath'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg, isNotFoundError } from '../../lib/utils'
import type { ReaderDocumentPayload, SourcePostProcessingBriefingDetail, SourcePostProcessingItemRelevance } from '../../types/api'
import { ReaderWorkspace } from '../../components/reader/ReaderWorkspace'
import { ReaderDocumentLead } from '../../components/reader/ReaderDocumentLead'
import { ReaderPanelToggle } from '../../components/reader/ReaderPanelToggle'
import { isReaderAccessError, useReaderAnnotations } from '../../components/reader/useReaderAnnotations'
import { clearDocumentCommentDrafts } from '../../components/reader/commentDrafts'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { Button } from '../../components/ui/button'
import { SafeExternalLink } from '../../components/SafeExternalLink'
import { safeHttpUrl } from '../../lib/safeHttpUrl'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { ReaderVersionHistory } from './ReaderVersionHistory'
import { formatDateTime } from '../../i18n/format'
import { PdfReader } from '../../components/pdf/PdfReader'
import { PdfViewer } from '../../components/pdf/PdfViewer'
import { contentSource } from '../../api/fileContent'
import { namesPdf, useSourceOriginal } from './useSourceOriginal'

const RELEVANCE_ORDER: SourcePostProcessingItemRelevance[] = ['relevant', 'maybe', 'not_relevant']
function orderedItemIds(briefing: SourcePostProcessingBriefingDetail): string[] {
  const seen = new Set<string>(); const ids: string[] = []
  for (const relevance of RELEVANCE_ORDER) for (const item of briefing.item_decisions) {
    if (item.relevance === relevance && !seen.has(item.source_item_id)) { seen.add(item.source_item_id); ids.push(item.source_item_id) }
  }
  return ids
}

function readingProjectContext(params:URLSearchParams){
  const back=readingReturnTo(params.get('returnTo'),params.get('projectId'))
  const legacy=back&&/[?]tab=(?:settings|candidates|digest)(?:&|$)/.test(back)
  if(legacy)return null
  return params.get('projectId')??(!legacy?/^\/projects\/([\w-]+)\/sources(?:[/?]|$)/.exec(back??'')?.[1]??null:null)
}
export default function LibraryItemReaderPage() {
  const { activeSpaceId, userId } = useSpace()
  const [params] = useSearchParams()
  const project = readingProjectContext(params)
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  // Drop the old body and mounted tools as soon as their authority changes.
  return <LibraryItemReader key={JSON.stringify([epoch, userId, activeSpaceId, project])} />
}
function LibraryItemReader() {
  const { t } = useAppTranslation()
  const { itemId = '', connectionId, date } = useParams<{ itemId: string; connectionId?: string; date?: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const versionId = searchParams.get('version')
  const projectContext=readingProjectContext(searchParams)
  const navigate=useSpaceNavigate()
  const pendingExcerpt = useRef<{ payload: string; key: string } | null>(null)
  const chooseVersion = (id: string | null) => {
    const next = new URLSearchParams(searchParams);for(const key of ['original','pdf','page','view','annotation'])next.delete(key)
    if (id) next.set('version', id); else next.delete('version')
    setSearchParams(next)
  }
  // The PDF original opens by default. `pdf` names one saved version (a page link), `view=text` or a text `version` asks
  // for text. Reading it needs no extracted text.
  const pdfVersion = searchParams.get('pdf')
  const showPdf = (snapshotId: string | null) => {
    const next = new URLSearchParams(searchParams);for(const key of ['original','version','page','view','pdf','annotation'])next.delete(key)
    if (snapshotId) next.set('pdf', snapshotId)
    setSearchParams(next)
  }
  const showText = () => {
    const next = new URLSearchParams(searchParams);for(const key of ['original','version','page','pdf','annotation'])next.delete(key)
    next.set('view', 'text'); setSearchParams(next)
  }
  const changeId=searchParams.get('change');const [changeAcknowledged,setChangeAcknowledged]=useState(false);const [changeBusy,setChangeBusy]=useState(false);
  // Reached from the digest's serendipity section: the open is reading, not interest evidence.
  const readOrigin = searchParams.get('from') === 'project' ? 'project' as const : searchParams.get('from') === 'serendipity' ? 'serendipity' as const : undefined
  const { activeSpaceId, userId = null, spaces, spacesLoading, spacesError } = useSpace()
  const original = useSourceOriginal(activeSpaceId, itemId, pdfVersion ?? versionId)
  const pdf = original.data?.original ?? null
  // A Project's lists ask for the original itself (`original=1`). One answer, `original`, decides both what opens and
  // what is shown: until it is there, or when it failed, no text stands in for a PDF that may be the current one.
  const resolvesOriginal = searchParams.get('original') === '1' && Boolean(projectContext) && !versionId && !pdfVersion && searchParams.get('view') !== 'text'
  const awaitsOriginal = resolvesOriginal && original.loading, originalError = resolvesOriginal ? original.error : null
  const currentPdf = useRef(pdf); currentPdf.current = pdf
  const readsPdf = Boolean(pdfVersion) || (!versionId && searchParams.get('view') !== 'text' && Boolean(pdf))
  const pdfPath = pdf ? readerApi.originalContentPath(itemId, pdf.snapshot_id) : null
  const pdfSource = useMemo(() => pdfPath ? contentSource(pdfPath, { spaceId: activeSpaceId ?? undefined }) : null, [pdfPath, activeSpaceId])
  const [requesting, setRequesting] = useState(false)
  const requestOriginal = async (action: 'extract_text' | 'queue_content') => {
    if (requesting) return
    const scope = currentScope.current, epoch = sessionEpoch()
    setRequesting(true)
    try { await sourcesApi.itemAction(itemId, action, { spaceId: activeSpaceId ?? undefined }); if (scope === currentScope.current) original.reload() }
    catch (error) { if (epoch === sessionEpoch() && scope === currentScope.current) toast.error(errMsg(error)) }
    finally { setRequesting(false) }
  }
  const changeScope=`${activeSpaceId}:${itemId}:${changeId}`;const currentChange=useRef(changeScope);currentChange.current=changeScope;
  useEffect(()=>{setChangeAcknowledged(false);setChangeBusy(false)},[changeScope]);
  const briefingScope = useMemo(() => ({ spaceId: activeSpaceId, connectionId, date }), [activeSpaceId, connectionId, date])
  const [loadedBriefing, setLoadedBriefing] = useState<{ scope: typeof briefingScope; value: SourcePostProcessingBriefingDetail } | null>(null)
  const briefing = loadedBriefing?.scope === briefingScope ? loadedBriefing.value : null
  const [document, setDocument] = useState<ReaderDocumentPayload | null>(null)
  const [verifiedProjectRecord, setVerifiedProjectRecord] = useState<Awaited<ReturnType<typeof projectReadingApi.record>>['items'][number] | null>(null)
  const [documentError, setDocumentError] = useState<unknown>(null)
  // The document and its annotations load and fail independently: an
  // annotation outage must not hide text the reader is allowed to read.
  const draftScope = useMemo(() => !versionId && activeSpaceId && itemId ? { userId, spaceId: activeSpaceId, documentType: 'source_item', documentId: itemId } : null, [userId, activeSpaceId, itemId, versionId])
  const { annotations, onAnnotationsChange, status: annotationsStatus, reload: reloadAnnotations, authority: annotationAuthority } = useReaderAnnotations(draftScope)
  const [historyOffset, setHistoryOffset] = useState(0)
  useEffect(() => setHistoryOffset(0), [itemId])
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  const currentScope=useRef('');currentScope.current=activeSpaceId+':'+itemId+':'+(versionId??'');
  // Every document request takes a number; only the latest one, for this item and session, may show its reply.
  const documentRequest=useRef(0)
  // The page that asked: one token per mounted page and item, dropped on cleanup, so a reload
  // answering after the page left (or after A→B→A) changes nothing.
  const pageOwner=useRef<object|null>(null)
  useEffect(()=>{const token={};pageOwner.current=token;return()=>{if(pageOwner.current===token)pageOwner.current=null}},[activeSpaceId,itemId])
  /**
   * Reloads the document after a change made here (prepared, shown as Markdown).
   * `shown`: the reply is on screen. `superseded`: the page, item, session or a newer
   * load moved on; nothing changed. `denied`: reading it was refused (401/403/404):
   * the text, its drafts and its annotations are gone, as on first load. An ordinary
   * failure is thrown and the text shown stays.
   */
  const reloadDocument=useCallback(async():Promise<'shown'|'superseded'|'denied'>=>{
    const request=++documentRequest.current,scope=activeSpaceId+':'+itemId+':'+(versionId??''),epoch=sessionEpoch(),owner=pageOwner.current
    const current=()=>owner!==null&&pageOwner.current===owner&&documentRequest.current===request&&currentScope.current===scope&&sessionEpoch()===epoch
    let doc:ReaderDocumentPayload
    try{doc=await (versionId ? readerApi.sourceVersion(itemId,versionId) : readerApi.getDocument('source_item',itemId,{origin:readOrigin}))}
    catch(error){
      if(!current())return 'superseded'
      if(isReaderAccessError(error)||isNotFoundError(error)){
        setDocument(null);setDocumentError(error)
        if(activeSpaceId && !versionId)clearDocumentCommentDrafts({userId,spaceId:activeSpaceId,documentType:'source_item',documentId:itemId})
        // The annotation list is read again under the same refusal, which clears it.
        reloadAnnotations()
        return 'denied'
      }
      throw error
    }
    if(!current())return 'superseded'
    setDocument(doc);reloadAnnotations();return 'shown'
  },[userId,activeSpaceId,itemId,readOrigin,reloadAnnotations,versionId])
  useEffect(() => {
    const { spaceId, connectionId, date } = briefingScope
    setLoadedBriefing(null)
    if (!spaceId || !connectionId || !date) return
    const controller = new AbortController()
    const epoch = sessionEpoch()
    void sourcesApi.briefing(connectionId, date, { spaceId, signal: controller.signal }).then(value => {
      if (!controller.signal.aborted && sessionEpoch() === epoch) setLoadedBriefing({ scope: briefingScope, value })
    }, () => {
      // Navigation falls back to the day link when no briefing is available.
    })
    return () => controller.abort()
  }, [briefingScope])

  useEffect(() => {
    if (!itemId || !activeSpaceId) { setDocument(null); setLoading(false); return }
    let cancelled = false; setLoading(true); setDocument(null); setDocumentError(null); setVerifiedProjectRecord(null)
    // A newer load supersedes any reload still in flight.
    const request = ++documentRequest.current, epoch = sessionEpoch()
    const current = () => !cancelled && documentRequest.current === request && sessionEpoch() === epoch
    if (awaitsOriginal) return () => { cancelled = true }
    ;(async()=>{
      if(originalError)throw originalError
      if(projectContext&&versionId){
        const record=await projectReadingApi.record(activeSpaceId,projectContext,itemId,versionId)
        if(!current())return null
        const selected = record.items.find(r=>r.snapshot_id===versionId)
        if(!selected)throw Object.assign(new Error(t('reading.documentMissing')),{status:404})
        setVerifiedProjectRecord(selected)
      }
      // The PDF the item is now opens by itself, with or without text: an earlier version's text never stands for it.
      if(resolvesOriginal&&projectContext&&!currentPdf.current){
        const records=await projectReadingApi.records(activeSpaceId,projectContext,itemId)
        if(!current())return null
        const latest=await readerApi.getDocument('source_item',itemId,{origin:readOrigin})
        if(!current())return null
        if(!records.original||latest.artifact_id===records.original.artifact_id||currentPdf.current)return latest
        const named=(await readerApi.original(itemId,records.original.snapshot_id,{spaceId:activeSpaceId}).catch(error=>{if(isNotFoundError(error)||isReaderAccessError(error))return null;throw error}))?.original
        if(!current())return null
        if(currentPdf.current)return latest
        const next=new URLSearchParams(searchParams);next.delete('original');if(named)next.set('pdf',named.snapshot_id);else next.set('version',records.original.snapshot_id)
        setSearchParams(next,{replace:true});return null
      }
      return versionId?readerApi.sourceVersion(itemId,versionId):readerApi.getDocument('source_item',itemId,{origin:readOrigin})
    })()
      .then(doc => { if (current()) setDocument(doc) })
      .catch(error => {
        if (!current()) return
        setDocument(null); setDocumentError(error)
        // No longer readable: unsent comments on it must not linger in memory.
        if (!versionId && (isReaderAccessError(error) || isNotFoundError(error))) clearDocumentCommentDrafts({ userId, spaceId: activeSpaceId, documentType: 'source_item', documentId: itemId })
      })
      .finally(() => { if (current()) setLoading(false) })
    return () => { cancelled = true }
  }, [userId, activeSpaceId, itemId, readOrigin, reloadKey, versionId, resolvesOriginal, awaitsOriginal, originalError, projectContext])

  // Text that arrives while its request is watched is read once, so the text version is there when it is opened.
  const textState = original.data?.text ?? null, lastText = useRef<{ scope: string; state: string | null }>({ scope: '', state: null })
  useEffect(() => {
    const scope = `${itemId}:${pdfVersion ?? versionId ?? ''}`, before = lastText.current
    lastText.current = { scope, state: textState }
    if (before.scope !== scope || before.state !== 'pending' || !textState || textState === 'pending') return
    if (textState === 'failed') toast.error(t('pdf_viewer.text_failed'))
    else void reloadDocument().then(result => { if (result === 'shown') toast.success(t('pdf_viewer.text_ready')) }, error => toast.error(errMsg(error)))
  }, [textState, itemId, pdfVersion, versionId]) // eslint-disable-line react-hooks/exhaustive-deps

  const ids = useMemo(() => briefing ? orderedItemIds(briefing) : [], [briefing]); const index = ids.indexOf(itemId)
  const previous = index > 0 ? ids[index - 1] : null; const next = index >= 0 && index < ids.length - 1 ? ids[index + 1] : null
  const dayScoped = Boolean(connectionId && date)
  // The Reading list this was opened from, if any (validated like the back link).
  const listReturn = readingReturnTo(searchParams.get('returnTo'), searchParams.get('projectId'))
  // Opened from the list over all Spaces: back leads there, not to the list of this document's Space.
  const fromAllSpaces = searchParams.get('all') === '1' && listReturn !== null && isAllSpacesPath(listReturn)
  const BackLink = fromAllSpaces && !dayScoped ? RouterLink : Link
  const backTo = dayScoped ? `/library/digests/${connectionId}/${date}` : (listReturn ?? '/library/items')
  const backLabel = dayScoped ? (briefing?.connection_name ?? t('reading.day')) : t(/\/goals\/[\w-]+(?:\?|$)/.test(backTo) ? 'topics.backToTopic' : backTo.startsWith('/library/digests') || /[?]tab=digest(?:&date=\d{4}-\d{2}-\d{2})?$/.test(backTo) ? 'reading.editions' : (backTo.includes('/research?')||backTo.includes('/inquiry/records?')) ? 'reading.researchReturn' : /[?]tab=(candidates|settings)$/.test(backTo) ? 'reading.sources' : backTo.startsWith('/projects/') ? 'reading.project' : 'nav.library'); const itemPath = (id: string) => `/library/digests/${connectionId}/${date}/items/${id}`
  const backLink = <Button variant="ghost" size="sm" className="max-w-full" asChild>
    <BackLink to={backTo} title={backLabel}>
      <ArrowLeft className="size-[1em] shrink-0"/>
      <span className="max-w-56 truncate py-1 [text-box:trim-both_cap_alphabetic]">{backLabel}</span>
    </BackLink>
  </Button>

  if (loading || (original.loading && !versionId && document) || (document && (versionId ? document.document_id !== versionId : document.document_type !== 'source_item'))) return <div className="max-w-3xl space-y-4 p-6"><Skeleton className="h-6 w-32"/><Skeleton className="h-8 w-64"/><Skeleton className="h-96 w-full"/></div>
  if (!document) {
    const status = documentError && typeof documentError === 'object' && 'status' in documentError ? documentError.status : null
    // Missing, not permitted and failed are different answers; only a failure invites a retry.
    const missing = !documentError || status === 404 || isNotFoundError(documentError)
    return <div className="p-6">{backLink}
      {versionId && <Button size="sm" variant="outline" onClick={() => chooseVersion(null)}>{t('reading.latestVersion')}</Button>}
      {missing ? <EmptyState title={t('reading.documentMissing')} description={t('reading.documentMissingHint')}/>
        : status === 403 ? <EmptyState title={t('reading.noAccess')} description={t('reading.documentForbiddenHint')}/>
        : <div role="alert" className="reading-touch mt-4 space-y-3 rounded-lg border border-border p-4"><p className="text-sm font-medium">{t('reading.documentLoadFailed')}</p><p className="break-words text-sm text-muted-foreground">{errMsg(documentError)}</p><Button size="sm" variant="outline" onClick={() => originalError ? original.restart() : setReloadKey(key => key + 1)}>{t('reading.retry')}</Button></div>}
    </div>
  }
  const sourceHost = safeHttpUrl(document.source_uri) ? new URL(document.source_uri as string).hostname : null

  const header = (panel: { panelOpen: boolean; togglePanel: () => void; unsentComments: number } | null) => <header data-reader-frame className="@container min-w-0 shrink-0 border-b border-border px-4 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex max-w-full flex-none flex-wrap items-center gap-2">
          {backLink}
          {dayScoped && <div className="flex shrink-0 items-center gap-0.5">
            <Button variant="ghost" size="icon-sm" disabled={!previous} asChild={Boolean(previous)}>{previous ? <Link to={itemPath(previous)} aria-label={t('reading.previousItem')}><ChevronLeft className="size-4"/></Link> : <ChevronLeft className="size-4"/>}</Button>
            <Button variant="ghost" size="icon-sm" disabled={!next} asChild={Boolean(next)}>{next ? <Link to={itemPath(next)} aria-label={t('reading.nextItem')}><ChevronRight className="size-4"/></Link> : <ChevronRight className="size-4"/>}</Button>
          </div>}
          {!dayScoped && userId && activeSpaceId && listReturn && <ReadingSequenceNav userId={userId} spaceId={activeSpaceId} listScope={fromAllSpaces ? ALL_SPACES : undefined} spaceIds={spacesLoading || spacesError === 'failed' ? undefined : spaces?.map(space => space.id)} itemId={itemId} changeId={changeId} returnTo={listReturn} />}
        </div>
        {/* Narrow Reader containers keep the full title in the document lead. */}
        <p className="hidden min-w-40 flex-1 truncate text-sm font-medium @4xl:block" title={document.title}>{document.title}</p>
        <div className="ml-auto flex max-w-full flex-none flex-wrap items-center gap-1">
          {readsPdf ? !pdf ? null : <>
            {/* This version's own text, and whatever other text the item shows: neither waits on the other's request or failure. */}
            {textState === 'current' && <Button variant="outline" size="sm" onClick={() => pdf.is_current && !original.data?.other_text ? showText() : chooseVersion(original.data?.text_snapshot_id ?? null)}>{t('pdf_viewer.view_text')}</Button>}
            {pdf.is_current && original.data?.other_text && <Button variant="outline" size="sm" onClick={showText}>{t('pdf_viewer.older_text')}</Button>}
            {pdf.is_current && textState === 'failed' && <span role="status" className="px-2 text-xs text-muted-foreground">{t('pdf_viewer.text_failed')}</span>}
            {!pdf.is_current ? null : textState === 'pending' ? <span role="status" className="px-2 text-xs text-muted-foreground">{t('pdf_viewer.extracting')}</span>
              : textState !== 'current' && <Button variant="ghost" size="sm" disabled={requesting} onClick={() => void requestOriginal('extract_text')}>{t('pdf_viewer.extract_text')}</Button>}
          </> : pdf && <Button variant="outline" size="sm" onClick={() => showPdf(pdf.is_current ? null : pdf.snapshot_id)}>{t('pdf_viewer.view_pdf')}</Button>}
          {safeHttpUrl(document.source_uri) && <Button variant="ghost" size="icon-sm" asChild><SafeExternalLink href={document.source_uri} aria-label={t('reading.openSource')}><ExternalLink className="size-4"/></SafeExternalLink></Button>}
          {!versionId && <ReadingMethodEntry itemId={itemId} projectId={searchParams.get('projectId')} artifactId={document.artifact_id} readerHref={`${dayScoped?itemPath(itemId):`/library/items/${itemId}`}?${searchParams.toString()}`}/>}
          <ReaderVersionHistory key={activeSpaceId+':'+itemId+':'+(versionId??'current')} itemId={itemId} onChoose={chooseVersion} onDenied={error => {
            ++documentRequest.current; setDocument(null); setDocumentError(error)
            if (activeSpaceId) clearDocumentCommentDrafts({ userId, spaceId: activeSpaceId, documentType: 'source_item', documentId: itemId })
            reloadAnnotations()
          }}/>
          {!versionId && panel && <ReaderPanelToggle {...panel}/>}
        </div>
      </div>
    </header>
  // An original of a Project record opens as its PDF when it has one, else as that text version.
  const openOriginal = async (snapshotId: string | null) => {
    if (!snapshotId) { chooseVersion(null); return }
    const scope = currentScope.current, epoch = sessionEpoch()
    const named = (await readerApi.original(itemId, snapshotId, { spaceId: activeSpaceId ?? undefined }).catch(() => null))?.original
    if (scope !== currentScope.current || epoch !== sessionEpoch()) return
    if (named) showPdf(named.snapshot_id); else chooseVersion(snapshotId)
  }
  // The latest original is the PDF the item is now, if it is one; only else the newest original text of the record.
  const openLatestOriginal = () => {
    const next = new URLSearchParams(searchParams);for(const key of ['version','page','view','pdf','annotation'])next.delete(key)
    next.set('original', '1'); original.restart(); setSearchParams(next)
  }
  const materialTools = <><div className="mx-4 mt-3"><ObjectNoteReferences kind="source-item" id={itemId} path={`/library/items/${encodeURIComponent(itemId)}`} /></div>{projectContext&&activeSpaceId&&userId&&<ProjectReaderTools key={`${activeSpaceId}:${userId}:${projectContext}:${itemId}`} space={activeSpaceId} user={userId} project={projectContext} item={itemId} version={versionId} currentArtifact={document.artifact_id} historyPage={{offset:historyOffset,onChange:setHistoryOffset}} verifiedRecord={verifiedProjectRecord} onChoose={chooseVersion} onOpenOriginal={openOriginal} onOpenLatest={openLatestOriginal} pdf={pdf && { current: pdf.is_current, shown: readsPdf }} onDenied={error=>{++documentRequest.current;setDocument(null);setVerifiedProjectRecord(null);setDocumentError(error);if(activeSpaceId)clearDocumentCommentDrafts({userId,spaceId:activeSpaceId,documentType:'source_item',documentId:itemId});reloadAnnotations()}}/>}{!versionId && !projectContext && <MaterialProcessingPanel className="mx-4 mt-3" key={activeSpaceId+':'+itemId} itemId={itemId} spaceId={activeSpaceId??undefined} hasContent={!!document.plain_text.trim()} onReady={async()=>{await reloadDocument()}}/>}</>
  const changeNotice = <>{!versionId && changeId&&<div className="mx-4 mt-3 rounded-lg border p-3"><Button disabled={changeBusy||changeAcknowledged} onClick={async()=>{if(!activeSpaceId)return;const scope=currentChange.current;setChangeBusy(true);try{await informationDigestsApi.readingState(activeSpaceId,itemId,{topic_change_id:changeId,read_status:'read'},searchParams.get('projectId')??undefined);if(currentChange.current===scope)setChangeAcknowledged(true)}catch(e){if(currentChange.current===scope)toast.error(errMsg(e))}finally{if(currentChange.current===scope)setChangeBusy(false)}}}>{t(changeAcknowledged?'reading.changeRead':'reading.markChangeRead')}</Button></div>}</>
  const fetching = original.data?.fetch
  const saveOriginal = !versionId && !pdf && namesPdf(document.source_uri) && fetching && <div role="status" className="reading-touch mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-sm">
    <p>{t(fetching === 'pending' ? 'pdf_viewer.saving_original' : fetching === 'failed' ? 'pdf_viewer.save_failed' : 'pdf_viewer.not_saved')}</p>
    {fetching !== 'pending' && <Button size="sm" disabled={requesting} onClick={() => void requestOriginal('queue_content')}>{t('pdf_viewer.save_original')}</Button>}
  </div>
  if (readsPdf) {
    const refusal = original.error && !isReaderAccessError(original.error) && !isNotFoundError(original.error) ? 'failed' : 'no_access'
    const link = (to: Record<string, string>) => {
      const query = new URLSearchParams({ ...(projectContext ? { from: 'project', projectId: projectContext } : {}), pdf: pdf!.snapshot_id, ...to })
      return spacePath(activeSpaceId, `/library/items/${encodeURIComponent(itemId)}?${query}`)
    }
    const shown = pdf && pdfSource && { documentKey: `${activeSpaceId}:${itemId}:${pdf.snapshot_id}`, label: document.title, source: pdfSource,
      page: Number(searchParams.get('page')) || undefined, find: searchParams.get('find')?.slice(0, 200) || undefined, pageLink: (page: number) => link({ page: String(page) }) }
    return <div className="reader-workspace flex h-full min-h-0 flex-col">
      {header(null)}
      {pdf && !pdf.is_current && <div role="status" data-reader-frame className="reading-touch flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-1.5 text-sm"><p>{t('pdf_viewer.older_version')} {formatDateTime(pdf.captured_at)}</p><Button variant="outline" size="sm" onClick={() => showPdf(null)}>{t('pdf_viewer.current_version')}</Button></div>}
      <div data-reader-frame className="contents">{changeNotice}</div>
      <details data-reader-frame className="reading-touch shrink-0 border-b border-border">
        <summary className="cursor-pointer px-4 py-1.5 text-xs text-muted-foreground max-md:min-h-[44px] max-md:content-center">{t('pdf_viewer.about')}</summary>
        <div className="max-h-[40dvh] overflow-y-auto pb-3">{materialTools}</div>
      </details>
      <div className="min-h-0 flex-1">
        {!shown ? <EmptyState title={t(`pdf_viewer.${refusal}`)} description={t(`pdf_viewer.${refusal}_hint`)} action={<span className="reading-touch"><Button variant="outline" size="sm" onClick={refusal === 'failed' ? original.reload : () => showPdf(null)}>{t(refusal === 'failed' ? 'pdf_viewer.retry' : 'pdf_viewer.current_version')}</Button></span>}/>
          : !pdf?.file_version_id ? <PdfViewer {...shown}/>
          : <PdfReader {...shown} versionId={pdf.file_version_id} annotationId={searchParams.get('annotation') || undefined} annotationLink={annotation => link({ annotation })}
              versionPath={path => projectContext ? withQuery(path, { from: 'project', projectId: projectContext }) : path}
              confirmAccess={() => readerApi.original(itemId, pdf.snapshot_id, { spaceId: activeSpaceId ?? undefined }).then(found => Boolean(found.original), error => !isReaderAccessError(error))}/>}
      </div>
    </div>
  }

  // `remoteImages`: a captured article's images are part of the article the
  // person chose to read (`image_policy: "remote_reference"`). The other caller
  // of `ReaderWorkspace` renders a synthesis Run's output — model-authored over
  // ingested third-party items — and deliberately does not pass it.
  // A document whose stored policy is `none` (Agent-authored reading) never
  // loads remote images inline; older documents without a policy keep the
  // captured-page behaviour.
  return <ReaderWorkspace userId={userId} annotationId={versionId ? undefined : searchParams.get('annotation') ?? undefined} spaceId={activeSpaceId} key={activeSpaceId+':'+itemId+':'+(versionId??'current')} remoteImages={document.image_policy !== 'none'} document={document} annotations={versionId ? [] : annotations} onAnnotationsChange={onAnnotationsChange} annotationsStatus={annotationsStatus} annotationAuthority={annotationAuthority}
    onSaveExcerpt={activeSpaceId && projectContext && !versionId && document.can_capture_excerpt && document.artifact_id
      ? async text => {
        const epoch = sessionEpoch()
        const scope = currentScope.current
        const body = { project_id: projectContext, text,
          reader_excerpt: { item_id: itemId, artifact_id: document.artifact_id! } }
        const payload = JSON.stringify([activeSpaceId, body])
        const attempt = pendingExcerpt.current?.payload === payload
          ? pendingExcerpt.current : { payload, key: crypto.randomUUID() }
        pendingExcerpt.current = attempt
        try {
          const note = await notesApi.jot(body, attempt.key, { spaceId: activeSpaceId })
          if (pendingExcerpt.current === attempt) pendingExcerpt.current = null
          if (epoch !== sessionEpoch() || scope !== currentScope.current) return
          toast.success(t('knowledge_ui.inline_link.reader_excerpt_saved'), { action: {
            label: t('knowledge_ui.inline_link.open_reader_excerpt'),
            onClick: () => navigate(spacePath(activeSpaceId, `/projects/${encodeURIComponent(projectContext)}/notes/${encodeURIComponent(note.id)}`)),
          } })
        } catch (error) { if (epoch === sessionEpoch() && scope === currentScope.current) toast.error(errMsg(error)) }
      } : undefined}
    lead={<ReaderDocumentLead title={document.title} contentJson={document.content_json} meta={<>
      <AgentSearchProvenance value={document.result_provenance}/>
      {document.content_state && <span>{t(`reading.document_${document.document_type}`)} · {t(`reading.content_${document.content_state}`, { defaultValue: document.content_state })}</span>}
      {sourceHost && <span>{sourceHost}</span>}
    </>}/>}
    header={header}
    banner={<>{materialTools}{versionId && <div role="status" className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-sm"><p>{t('reading.historicalVersion', { date: formatDateTime(document.version_captured_at) })}</p><Button variant="outline" size="sm" onClick={() => chooseVersion(null)}>{t('reading.latestVersion')}</Button></div>}{changeNotice}{saveOriginal}{(document.reading_info||document.result_provenance==='agent_provided_unverified'||!document.plain_text.trim()) && <div role="status" className="mx-4 mt-3 space-y-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
      <p>{document.plain_text.trim()?t(document.reading_info?.format==='agent_summary'?'reading.agentSummaryContent':document.reading_info?.method==='extractor'?'reading.sourceTextContent':'reading.agentRetrievedContent'):t('reading.agentNoContent')}</p>
      {!document.plain_text.trim() && document.content_unavailable_reason && <p>{t(`reading.agentContentReason_${document.content_unavailable_reason}`)}</p>}
      {document.reading_info?.kind==='repository' && <p className="text-muted-foreground">{t('reading.agentRepositoryContent')}</p>}
      {!versionId && (document.agent_text_syntax==='undeclared'||document.agent_text_syntax==='plain') && activeSpaceId && document.artifact_id && <AgentMarkdownChoice itemId={itemId} spaceId={activeSpaceId} syntax={document.agent_text_syntax} shown={{artifact_id:document.artifact_id,source_snapshot_id:document.source_snapshot_id??null}} reload={reloadDocument}/>}
      {(document.reading_info?.sources?.length??0)>0&&<details className="text-muted-foreground"><summary className="w-fit cursor-pointer hover:text-foreground">{t('reading.agentSources',{count:document.reading_info!.sources.length})}</summary>{document.reading_info!.sources.map(source=><p key={source} className="break-all"><SafeExternalLink href={source}>{source}</SafeExternalLink></p>)}</details>}
      {!document.plain_text.trim() && safeHttpUrl(document.source_uri) && <SafeExternalLink href={document.source_uri}>{t('reading.openSource')}</SafeExternalLink>}
    </div>}</>}
  />
}
