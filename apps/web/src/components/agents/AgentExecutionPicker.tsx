import {cn} from '../../lib/utils'
import type {ConversationBackendCatalog,RuntimeSessionConfigSelection} from '@rainver/protocol'
import {ConversationSessionConfig,SavedConversationSessionConfig,mergeSessionConfig} from '../../modules/conversation/ConversationSessionConfig'
import {Settings2} from 'lucide-react'
import {Button} from '../ui/button'
import {useEffect,useLayoutEffect,useState,useRef} from 'react'
import type {AgentOut,AgentRuntimeProfileOut} from '../../types/api'
import {agentsApi} from '../../api/client'
import {Select} from '../ui/select'
import {SpaceLink} from '../../core/spaceNav'
import {useAppTranslation} from '../../i18n'

export type AgentExecutionSelection={agent_id:string;runtime_profile_id:string;session_config?:RuntimeSessionConfigSelection[]}
/** Select existing authority; never configure credentials or invent a fallback here. */
export function AgentExecutionPicker({spaceId,userId,value,onChange,disabled=false,profileLocked=false,sessionId,className,title,onSelectionValidity}:{onSelectionValidity?:(valid:boolean)=>void;title?:string;spaceId:string;userId:string;value:AgentExecutionSelection;onChange:(v:AgentExecutionSelection)=>void;disabled?:boolean;profileLocked?:boolean;sessionId?:string|null;className?:string}){
 const selection=useRef(value);selection.current=value;
 const {t}=useAppTranslation();const text=(k:string)=>t(`sourceGoals.${k}`)
 const [agents,setAgents]=useState<AgentOut[]>([]);const [profiles,setProfiles]=useState<AgentRuntimeProfileOut[]>([]);const [agentsLoading,setAgentsLoading]=useState(true);const [agentsFailed,setAgentsFailed]=useState(false);const [profilesLoading,setProfilesLoading]=useState(false);const [profilesFailed,setProfilesFailed]=useState(false);const [attempt,setAttempt]=useState(0)
 const lockedAgentId = profileLocked ? value.agent_id : ''
 useEffect(() => {
  let live = true
  setAgents([])
  setAgentsLoading(true)
  setAgentsFailed(false)
  const request = lockedAgentId
   ? agentsApi.get(lockedAgentId, { spaceId }).then(agent => [agent])
   : agentsApi.list({ status: 'active', limit: '100', created_by_user_id: userId }, { spaceId })
     .then(rows => rows.filter(agent => agent.created_by_user_id === userId && agent.agent_kind !== 'system_assistant'))
  void request.then(rows => { if (live) setAgents(rows) })
   .catch(() => { if (live) setAgentsFailed(true) })
   .finally(() => { if (live) setAgentsLoading(false) })
  return () => { live = false }
 }, [spaceId, userId, attempt, lockedAgentId])

 useEffect(()=>{let live=true;setProfiles([]);setProfilesFailed(false);setProfilesLoading(Boolean(value.agent_id));if(!value.agent_id)return;void agentsApi.listRuntimeProfiles(value.agent_id,{spaceId}).then(rows=>{if(live&&selection.current.agent_id===value.agent_id){const enabled=rows.filter(p=>p.enabled);setProfiles(profileLocked ? rows : enabled);const preferred=enabled.find(p=>p.is_default);if(preferred&&!selection.current.runtime_profile_id&&!profileLocked)onChange({...selection.current,runtime_profile_id:preferred.id})}}).catch(()=>{if(live)setProfilesFailed(true)}).finally(()=>{if(live)setProfilesLoading(false)});return()=>{live=false}},[value.agent_id,spaceId,attempt,profileLocked])
 const loading=agentsLoading||profilesLoading;const failed=agentsFailed||profilesFailed;
 const [catalogResult,setCatalog]=useState<{key:string;data:ConversationBackendCatalog}|null>(null);
 const catalogKey=JSON.stringify([spaceId,value.agent_id,value.runtime_profile_id,sessionId,attempt])
 const catalog=catalogResult?.key===catalogKey ? catalogResult.data : null;const [configError,setConfigError]=useState(false);
 useLayoutEffect(()=>{let live=true;setCatalog(null);setConfigError(false);if(!value.agent_id||!value.runtime_profile_id)return;void agentsApi.conversationBackends(value.agent_id,{spaceId,...(sessionId?{sessionId}:{})}).then(data=>{if(live)setCatalog({key:catalogKey,data})}).catch(()=>{if(live)setConfigError(true)});return()=>{live=false}},[spaceId,value.agent_id,value.runtime_profile_id,sessionId,attempt,catalogKey]);
 const saveScope=JSON.stringify([spaceId,userId,sessionId,value.agent_id,value.runtime_profile_id])
 const saveGeneration=useRef(0)
 useLayoutEffect(()=>()=>{saveGeneration.current+=1},[saveScope])
 const offered=catalog?.options.find(o=>o.runtime_profile_id===value.runtime_profile_id);const options=offered?.session_config_options??[];
 const selected=profiles.find(p=>p.id===value.runtime_profile_id)
 const savedOptions=value.session_config
 const validatedOptions=catalog && savedOptions
  ? mergeSessionConfig(options,savedOptions).filter(option=>savedOptions.includes(option)
    && (sessionId || option.category!=='model' || options.some(offeredOption=>
      offeredOption.id===option.id && offeredOption.category==='model' && offeredOption.type==='select'
      && offeredOption.options.some(choice=>choice.value===option.value))))
  : null
 const optionsNeedRepair=Boolean(validatedOptions && validatedOptions.length!==savedOptions?.length)
 const selectionValid=!value.agent_id && !value.runtime_profile_id ||
  (!loading && !failed && agents.some(agent=>agent.id===value.agent_id) && Boolean(selected?.enabled) &&
   (!savedOptions?.length || Boolean(catalog && !optionsNeedRepair)))
 useLayoutEffect(()=>{
  onSelectionValidity?.(selectionValid)
  if(onSelectionValidity && optionsNeedRepair && validatedOptions){
   onChange({...selection.current,session_config:validatedOptions.length ? validatedOptions : undefined})
  }
 },[onSelectionValidity,selectionValid,onChange,optionsNeedRepair,validatedOptions])
 const shownAgentId=value.agent_id
 const shownProfileId=value.runtime_profile_id && (!onSelectionValidity || selected) ? value.runtime_profile_id : ''
 const lockedAgent=agents.find(agent=>agent.id===lockedAgentId)
 const boundAgentInactive=Boolean(lockedAgent && lockedAgent.status !== 'active')
 const boundExecutionUnavailable=Boolean(lockedAgentId) &&
  (boundAgentInactive || (!loading && !failed && !selected?.enabled))
 const showRuntimeOptions=!lockedAgentId || (!loading && !failed && !boundExecutionUnavailable)
 return <div className={cn("space-y-3 rounded-lg border border-border p-4",className)}>
  <p className="font-medium">{title??text('execution')}</p>
  {profileLocked && value.agent_id ? (
   <p className="text-sm">{text('agent')} · {agents.find(agent => agent.id === value.agent_id)?.name ?? text(agentsLoading ? 'loadingExecution' : 'boundAgentUnavailable')}</p>
  ) : <Select ariaLabel={text('agent')} disabled={disabled||profileLocked||loading} value={shownAgentId} onChange={agent_id=>onChange({agent_id,runtime_profile_id:''})} options={[{value:'',label:text('chooseAgent')},...agents.map(a=>({value:a.id,label:a.name})),...(onSelectionValidity && value.agent_id && !agents.some(a=>a.id===value.agent_id) ? [{value:value.agent_id,label:text(agentsLoading?'loadingExecution':'boundAgentUnavailable')}] : [])]}/>}
  {profileLocked && value.runtime_profile_id ? (
   <p className="text-sm">{text('profile')} · {selected?.name ?? text(profilesLoading ? 'loadingExecution' : 'boundProfileUnavailable')}</p>
  ) : <Select ariaLabel={text('profile')} disabled={disabled||profileLocked||loading||!value.agent_id} value={shownProfileId} onChange={runtime_profile_id=>onChange({agent_id:value.agent_id,runtime_profile_id})} options={[{value:'',label:text('chooseProfile')},...profiles.map(p=>({value:p.id,label:`${p.name} · ${p.runtime_key}${p.provider_binding.model?` · ${p.provider_binding.model}`:''}`}))]}/>}
  {showRuntimeOptions&&options.length>0&&<div className="flex flex-wrap gap-2" aria-label={text('modelAndMode')}>{sessionId?<SavedConversationSessionConfig key={saveScope} options={options} value={mergeSessionConfig(options,value.session_config??catalog?.session_config??[])} persistedValue={catalog?.session_config??[]} allowQuotaModelSwitch={catalog?.allow_quota_model_switch??false} quotaModelSwitchAvailable={catalog?.allow_quota_model_switch===true||options.some(o=>o.category==='model'&&o.type==='select'&&o.options.length>1)} onChange={session_config=>onChange({...value,session_config})} onSave={async (session_config,allowSwitch?:boolean)=>{const generation=saveGeneration.current;const saved=await agentsApi.saveConversationSessionConfig(value.agent_id,{session_id:sessionId,runtime_profile_id:value.runtime_profile_id,session_config,...(allowSwitch!==undefined?{allow_quota_model_switch:allowSwitch}:{})},{spaceId});if(generation!==saveGeneration.current)return;setCatalog(c=>c?{...c,data:{...c.data,session_config:saved.session_config,...(allowSwitch!==undefined?{allow_quota_model_switch:allowSwitch}:{})}}:c);onChange({...selection.current,session_config:saved.session_config})}} disabled={disabled}/>:<><ConversationSessionConfig options={options} value={mergeSessionConfig(options,value.session_config??[])} onChange={session_config=>onChange({...value,session_config})} disabled={disabled}/><p className="text-xs text-muted-foreground">{t('conversation_ui.session_config.first_send')}</p></>}</div>}
  {showRuntimeOptions&&selected&&!options.length&&!configError&&<p className="text-sm text-muted-foreground">{text('runtimeOptionsUnavailable')}</p>}
  {showRuntimeOptions&&configError&&<p role="alert">{text('executionLoadError')} <Button size="sm" variant="outline" onClick={()=>setAttempt(n=>n+1)}>{text('retry')}</Button></p>}
  {showRuntimeOptions&&selected&&<p className="text-sm text-muted-foreground">{text(selected.backend_mode==='model_provider'?'apiUsage':'nativeUsage')}</p>}
  {boundExecutionUnavailable&&<p role="alert">{text('boundExecutionUnavailable')}</p>}
  {loading&&<p role="status">{text('loadingExecution')}</p>}
  {failed&&!boundAgentInactive&&<p role="alert">{text('executionLoadError')} <Button variant="outline" size="sm" onClick={()=>setAttempt(n=>n+1)}>{text('retry')}</Button></p>}
  {!loading&&!failed&&(!profileLocked||!value.agent_id)&&(!agents.length||value.agent_id&&!profiles.length)&&<p>{text('noExecution')}</p>}
  <Button variant="outline" size="sm" asChild><SpaceLink to={value.agent_id?`/agents/${value.agent_id}`:'/agents'}><Settings2 className="size-4"/>{text('configureExecution')}</SpaceLink></Button>
 </div>
}
