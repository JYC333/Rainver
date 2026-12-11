import {useRef,useState,useSyncExternalStore} from 'react'
import {sourcesApi} from '../../api/client'
import {useSpace} from '../../contexts/SpaceContext'
import {useMountedSession} from '../../hooks/useMountedSession'
import {registerInMemoryResidue,sessionEpoch} from '../../lib/sessionResidue'
import type {SourceItem} from '../../types/api'
import {useAppTranslation} from '../../i18n'
import {SpaceLink} from '../../core/spaceNav'
import {spacePath} from '../../core/navigation'
import {safeHttpUrl} from '../../lib/safeHttpUrl'
import {errMsg} from '../../lib/utils'
import {Button} from '../../components/ui/button'
import {Input} from '../../components/ui/input'
import {Dialog,DialogContent,DialogDescription,DialogFooter,DialogHeader,DialogTitle} from '../../components/ui/dialog'
import {readingHref} from './readingLinks'
import {MaterialProcessingPanel} from './MaterialProcessingPanel'

/** Save one canonical link, then use the same preparation operation as an old
 * item. The dialog never runs a browser-side extraction job. */
type SaveReadingUrlProps = {spaceId:string;projectId?:string;onClose:(changed:boolean)=>void}

export function SaveReadingUrlDialog(props: SaveReadingUrlProps) {
 const {userId, activeSpaceId} = useSpace()
 const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
 return <ScopedSaveReadingUrlDialog key={JSON.stringify([epoch,userId,activeSpaceId,props.spaceId,props.projectId])} {...props}/>
}

function ScopedSaveReadingUrlDialog({spaceId,projectId,onClose}:SaveReadingUrlProps){
 const {t}=useAppTranslation();const [url,setUrl]=useState('');const [title,setTitle]=useState('');const [saved,setSaved]=useState<SourceItem|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState<unknown>(null);const locked=useRef(false);
 const inSession = useMountedSession()
 const materials=projectId?`/projects/${projectId}/sources?view=all`:'/library/reading?view=all';
 async function save() {
  if (!inSession() || locked.current || !safeHttpUrl(url)) return
  locked.current = true
  setBusy(true)
  setError(null)
  try {
   const row = await sourcesApi.createManualUrl({url:url.trim(),title:title.trim()||undefined,...(projectId?{project_id:projectId}:{}),queue_content:false},{spaceId})
   if (!inSession()) return
   // Start preparation before the panel first reads the operation. Personal
   // saves can land in a different Space, so use the returned destination.
   try {
    await sourcesApi.prepareMaterial(row.id, {}, {spaceId:row.space_id})
   } catch (error) {
    if (inSession()) setError(error)
   }
   if (inSession()) setSaved(row)
  } catch (error) {
   if (inSession()) setError(error)
  } finally {
   locked.current = false
   if (inSession()) setBusy(false)
  }
 }

 async function refreshSaved(item: SourceItem) {
  const row = await sourcesApi.getItem(item.id, {spaceId:item.space_id})
  if (inSession()) setSaved(row)
 }
 return <Dialog open onOpenChange={open=>{if(!open&&!busy)onClose(!!saved)}}><DialogContent className="max-h-[90dvh] overflow-y-auto" showClose={!busy}>
  <DialogHeader><DialogTitle>{t(saved?'reading.startArticleSaved':'reading.startSaveArticle')}</DialogTitle><DialogDescription>{t(projectId?'reading.startProjectSaveHint':'reading.startPersonalSaveHint')}</DialogDescription></DialogHeader>
  {!saved?<form className="space-y-4" onSubmit={e=>{e.preventDefault();void save()}}><label className="block space-y-1 text-sm"><span>{t('reading.startArticleUrl')}</span><Input aria-label={t('reading.startArticleUrl')} type="url" required value={url} onChange={e=>setUrl(e.target.value)} disabled={busy}/></label><label className="block space-y-1 text-sm"><span>{t('reading.startArticleTitle')}</span><Input aria-label={t('reading.startArticleTitle')} value={title} onChange={e=>setTitle(e.target.value)} disabled={busy}/></label>{error!=null&&<p role="alert" className="text-destructive">{errMsg(error)}</p>}<DialogFooter><Button type="submit" disabled={busy||!safeHttpUrl(url)}>{t('reading.saveAndPrepare')}</Button></DialogFooter></form>:<div className="space-y-3">
   <p className="break-words text-sm font-medium">{saved.title}</p>{error!=null&&<p role="alert" className="text-destructive">{errMsg(error)}</p>}<MaterialProcessingPanel itemId={saved.id} spaceId={saved.space_id} hasContent={saved.content_state==='content_saved'} onReady={()=>refreshSaved(saved)} onPrepareStart={()=>setError(null)}/>
   <DialogFooter><Button variant="ghost" onClick={()=>onClose(true)}>{t('reading.startClose')}</Button><Button asChild><SpaceLink to={spacePath(saved.space_id,readingHref({source_item_id:saved.id,reader_origin:projectId?'project':'library'},projectId))}>{t('reading.startOpenReader')}</SpaceLink></Button><Button variant="outline" asChild><SpaceLink to={spacePath(saved.space_id,materials)}>{t('reading.startViewAllMaterial')}</SpaceLink></Button></DialogFooter>
  </div>}
 </DialogContent></Dialog>
}
