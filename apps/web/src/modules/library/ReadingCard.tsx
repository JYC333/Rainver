import {useState,type ReactNode} from 'react'
import {Card} from '../../components/ui/card'
import {useAppTranslation} from '../../i18n'

/** Reading and Following share one compact hierarchy; supporting evidence stays accessible.
 * `compact` keeps one line of title and the actions; the summary and details stay one step away. */
export function ReadingCard({title,summary,metadata,topics,details,actions,compact=false,progress,cover}:{
 title:ReactNode;summary:string|null;metadata:ReactNode;topics?:ReactNode;details?:ReactNode;actions:ReactNode
 compact?:boolean
 /** The first page of a PDF, beside its title. */
 cover?:ReactNode
 /** The viewer's own reading progress (private), shown as a thin bar and a label. */
 progress?:{current:number;furthest:number}|null
}){
 const {t}=useAppTranslation()
 const [expanded,setExpanded]=useState(false)
 const read=progress?Math.round(Math.min(1,Math.max(0,Number.isFinite(progress.current)?progress.current:0,Number.isFinite(progress.furthest)?progress.furthest:0))*100):0
 return <Card className={`@container/reading-card relative mb-0 min-w-0 overflow-hidden ${compact?'px-3 py-2':'p-4'}`}>
  <div className={`flex min-w-0 flex-col @md/reading-card:flex-row ${compact?'gap-2 @md/reading-card:items-center @md/reading-card:gap-4':'gap-3 @md/reading-card:gap-5'}`}>
   <div className="flex min-w-0 flex-1 items-start gap-3">{cover}<div className={`min-w-0 flex-1 ${compact?'space-y-1':'space-y-2'}`}>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">{metadata}</div>
    <h2 className={`${compact?'line-clamp-1 text-sm':'line-clamp-2 text-base'} break-words font-semibold leading-snug`}>{title}</h2>
    {!compact&&summary&&<p className={`${expanded?'':'line-clamp-2'} whitespace-pre-line break-words text-sm leading-relaxed text-muted-foreground`}>{summary}</p>}
    {!compact&&topics&&<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{topics}</div>}
    {(details||summary)&&<details className="text-xs text-muted-foreground" onToggle={event=>setExpanded(event.currentTarget.open)}>
     <summary className="w-fit cursor-pointer hover:text-foreground">{t('reading.details')}</summary>
     <div className="mt-3 space-y-3 border-l-2 border-border pl-3">
      {compact&&summary&&<p className="whitespace-pre-line break-words text-sm leading-relaxed">{summary}</p>}
      {compact&&topics&&<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{topics}</div>}
      {details}
     </div>
    </details>}
   </div></div>
   <div className={`reading-touch flex shrink-0 flex-wrap items-center justify-end gap-1 ${compact?'@md/reading-card:flex-row':'@md/reading-card:min-w-28 @md/reading-card:max-w-52 @md/reading-card:flex-col @md/reading-card:items-stretch @md/reading-card:justify-start'} [&_button]:h-auto [&_button]:min-h-7 [&_button]:whitespace-normal [&_a]:h-auto [&_a]:min-h-7 [&_a]:whitespace-normal`}>{actions}</div>
  </div>
  {progress&&read>0&&<div role="progressbar" aria-label={t('reading.readProgress',{percent:read})} title={t('reading.readProgress',{percent:read})} aria-valuemin={0} aria-valuemax={100} aria-valuenow={read} className="absolute inset-x-0 bottom-0 h-0.5 bg-muted"><div className="h-full bg-primary/60" style={{width:`${read}%`}}/></div>}
 </Card>
}
