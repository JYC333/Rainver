import {useEffect,useState} from 'react'
import {ConversationMergeConfigSchema,type ConversationMergeConfig,type ConversationMergeMode} from '@rainver/protocol'
import {toast} from 'sonner'
import {projectFoldersApi} from '../../api/client'
import {Button} from '../../components/ui/button'
import {Card,CardTitle} from '../../components/ui/card'
import {Input} from '../../components/ui/input'
import {Select} from '../../components/ui/select'
import {Textarea} from '../../components/ui/textarea'
import {useAppTranslation} from '../../i18n'
import {errMsg} from '../../lib/utils'
import type {WorkspaceLocation} from '../../types/api'

const prefix='workspace_ui.execution.merge_policy'
const lines=(text:string)=>text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
type Props={project:string;folder:string;locations:WorkspaceLocation[]}

export function ConversationMergeSettings({project,folder,locations}:Props){
 const {t}=useAppTranslation()
 const [stored,setStored]=useState<{conversation_merge_json:ConversationMergeConfig|null}|null>()
 const [error,setError]=useState('')
 useEffect(()=>{
  let active=true
  projectFoldersApi.mergeConfig(project,folder).then(value=>{if(active)setStored(value)},reason=>{if(active)setError(errMsg(reason))})
  return()=>{active=false}
 },[project,folder])
 return <Card>
  <CardTitle>{t(`${prefix}.title`)}</CardTitle>
  {error?<p role="alert" className="text-sm text-destructive">{error}</p>:stored===undefined?
   <p className="text-sm text-muted-foreground">{t(`${prefix}.loading`)}</p>:
   <MergeEditor project={project} folder={folder} locations={locations} exists={Boolean(stored)} initial={stored?.conversation_merge_json}/>}
 </Card>
}

function MergeEditor({project,folder,locations,exists,initial}:Props&{exists:boolean;initial?:ConversationMergeConfig|null}){
 const {t}=useAppTranslation()
 const active=locations.filter(l=>l.status==='active')
 const [created,setCreated]=useState(exists)
 const [location,setLocation]=useState(initial?.location_id??active[0]?.id??'')
 const [branch,setBranch]=useState(initial?.target_branch??active[0]?.branch?.replace(/^refs\/heads\//,'')??'dev')
 const [mode,setMode]=useState<ConversationMergeMode|'inherit'>(initial?.default_mode??'inherit')
 const [affected,setAffected]=useState(initial?.affected_commands.join('\n')??'')
 const [full,setFull]=useState(initial?.full_commands.join('\n')??'')
 const [after,setAfter]=useState(initial?.after_merge??false)
 const [saving,setSaving]=useState(false)
 const [error,setError]=useState('')
 async function save(){
  const parsed=ConversationMergeConfigSchema.safeParse({location_id:location,target_branch:branch.trim(),default_mode:mode,
   affected_commands:lines(affected),full_commands:lines(full),after_merge:after})
  if(mode!=='inherit'&&(!parsed.success||!active.some(l=>l.id===location))){setError(t(`${prefix}.invalid`));return}
  setSaving(true);setError('')
  try{
   await projectFoldersApi.saveMergeConfig(project,folder,parsed.success?parsed.data:null,created,crypto.randomUUID())
   setCreated(true);toast.success(t(`${prefix}.saved`))
  }catch(e){setError(errMsg(e))}
  finally{setSaving(false)}
 }
 return <div className="space-y-3 text-sm">
  <p className="text-muted-foreground">{t(`${prefix}.intro`)}</p>
  <div className="space-y-1">
   <span>{t(`${prefix}.mode`)}</span>
   <Select ariaLabel={t(`${prefix}.mode`)} value={mode} disabled={saving} onChange={v=>setMode(v as typeof mode)}
    options={(['inherit','quick','affected','full'] as const).map(value=>({value,label:t(`${prefix}.${value}`)}))}/>
  </div>
  {mode!=='inherit'&&<>
   <div className="space-y-1">
    <span>{t(`${prefix}.location`)}</span>
    <Select ariaLabel={t(`${prefix}.location`)} value={location} disabled={saving} onChange={setLocation}
     options={active.map(l=>({value:l.id,label:l.display_path||l.host_name||l.id}))}/>
   </div>
   <label className="block space-y-1">{t(`${prefix}.branch`)}<Input value={branch} disabled={saving} onChange={e=>setBranch(e.target.value)}/></label>
   <p className="text-xs text-muted-foreground">{t(`${prefix}.hint`)}</p>
   <label className="block space-y-1">{t(`${prefix}.affected_label`)}<Textarea rows={2} value={affected} disabled={saving} onChange={e=>setAffected(e.target.value)}/></label>
   <label className="block space-y-1">{t(`${prefix}.full_label`)}<Textarea rows={3} value={full} disabled={saving} onChange={e=>setFull(e.target.value)}/></label>
   <Select ariaLabel={t(`${prefix}.after`)} value={after?'after':'before'} disabled={saving} onChange={v=>setAfter(v==='after')} wrapValue
    options={(['before','after'] as const).map(value=>({value,label:t(`${prefix}.${value}`)}))}/>
  </>}
  {error&&<p role="alert" className="text-destructive">{error}</p>}
  <Button size="sm" variant="outline" disabled={saving||(!created&&mode==='inherit')} onClick={()=>void save()}>{t(`${prefix}.save`)}</Button>
 </div>
}
