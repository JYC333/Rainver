import {render,screen,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {beforeEach,expect,it,vi} from 'vitest'
import {ApiRequestError} from '../../api/transport'

// Only HTTP is replaced: the real providersApi, join and recovery path, tab cache and component run against a
// fake server whose plan command scope is busy while the old command is active (the server's real 409 shape).
const request=vi.hoisted(()=>vi.fn())
vi.mock('../../api/transport',async original=>({...(await original<typeof import('../../api/transport')>()),request,get:(path:string,options:unknown)=>request('GET',path,undefined,options)}))
vi.mock('../../contexts/SpaceContext',()=>({useSpace:()=>({spaceId:'space-1',activeSpaceId:'space-1'})}))
const {ConversationUsage}=await import('./ConversationUsage')
const {__clearPlanUsageForTests}=await import('./conversationPlanUsage')

const reading=(used:number,revision:string)=>({provider_id:'p1',checked_at:new Date().toISOString(),source_revision:revision,
  windows:[{id:'session-0',label:'5h',used_pct:used,resets_at:new Date(Date.now()+3600_000).toISOString()}]})
type Ending={status:'succeeded';result:unknown}|{status:'failed';error:{code:string;detail:string}}
/** One command per accepted POST; a POST while one is active is refused busy with that command's id. */
function fakeServer(endings:Ending[]){
  const commands:Array<{id:string;done:boolean;ending:Ending}>=[]
  let busyRefusals=0
  request.mockImplementation(async(method:string,path:string)=>{
    if(method==='POST'){
      const active=commands.find(command=>!command.done)
      if(active){busyRefusals++;throw new ApiRequestError('Another request for this is already in progress.',409,'operation_conflict',
        {error:{code:'operation_conflict',metadata:{code:'system_command_busy',command_id:active.id}}})}
      const ending=endings[commands.length]
      if(!ending)throw new Error('unexpected submission')
      const id=`cmd-${commands.length+1}`
      // A follow-up after the old command is quick; the first stays active until the test ends it.
      commands.push({id,done:commands.length>0,ending})
      return {status:'succeeded',data:{id,job_id:null,space_id:'space-1'}}
    }
    const command=commands.find(c=>path===`/system/commands/${c.id}`)
    if(!command)throw new Error(`unexpected read ${path}`)
    const base={id:command.id,space_id:'space-1',kind:'provider_plan_usage_refresh',job_id:null,result:null,error:null,created_at:'',updated_at:''}
    return command.done?{...base,...command.ending}:{...base,status:'dispatched'}
  })
  return {commands,busy:()=>busyRefusals,finishFirst:()=>{commands[0]!.done=true},submissions:()=>commands.length}
}
const view=(revision:string)=><MemoryRouter><ConversationUsage quota={{warn_pct:70,reserve_pct:90,holds:[],logins:[],
  plan_sources:[{key:'provider:p1',state:'available',provider_id:'p1',label:'Plan p1',agent_ids:['a'],via:['model_provider'],revision}]} as never}
  selectedAgents={['a']} agents={[{id:'a',name:'Writer'}]} scope={{spaceId:'space-1'}} userId="u" onRefresh={()=>{}}/></MemoryRouter>
async function changeWhileOldReadRuns(server:ReturnType<typeof fakeServer>){
  const shown=render(view('rev:1'))
  await waitFor(()=>expect(server.submissions()).toBe(1))
  // The key changes (or the grant is revoked and restored) while the old command is still active.
  shown.rerender(view('rev:2'))
  await waitFor(()=>expect(server.busy()).toBe(1))
  expect(screen.getByRole('button',{name:'Usage: No current reading'})).toBeInTheDocument()
  server.finishFirst()
  return shown
}
beforeEach(()=>{sessionStorage.clear();request.mockReset();__clearPlanUsageForTests();vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}))})

it('joins the busy old command, and after it is refused for the moved connection reads the new revision once',async()=>{
  const server=fakeServer([{status:'failed',error:{code:'plan_source_changed',detail:'Provider changed during the query. Refresh again.'}},{status:'succeeded',result:reading(20,'rev:2')}])
  await changeWhileOldReadRuns(server)
  expect(await screen.findByRole('button',{name:'Usage: 20% used'},{timeout:5000})).toBeInTheDocument()
  expect(server.submissions()).toBe(2);expect(server.busy()).toBe(1)
  // The follow-up was submitted only after the joined command was terminal.
  const posts=request.mock.calls.map(call=>call[0]==='POST'?'POST':call[1])
  expect(posts.lastIndexOf('/system/commands/cmd-1')).toBeLessThan(posts.lastIndexOf('POST'))
})

it('joins the busy old command, and when it answers for the old key never shows that answer for the new one',async()=>{
  const server=fakeServer([{status:'succeeded',result:reading(90,'rev:1')},{status:'succeeded',result:reading(20,'rev:2')}])
  await changeWhileOldReadRuns(server)
  expect(await screen.findByRole('button',{name:'Usage: 20% used'},{timeout:5000})).toBeInTheDocument()
  expect(screen.queryByText('90%')).toBeNull()
  expect(server.submissions()).toBe(2);expect(server.busy()).toBe(1)
})

it('keeps an ordinary failure of the joined command as a failure, without asking again',async()=>{
  const server=fakeServer([{status:'failed',error:{code:'provider_unavailable',detail:'Plan usage query failed.'}}])
  await changeWhileOldReadRuns(server)
  await waitFor(()=>expect(request.mock.calls.filter(call=>call[1]==='/system/commands/cmd-1').length).toBeGreaterThan(1),{timeout:5000})
  await new Promise(resolve=>setTimeout(resolve,50))
  expect(server.submissions()).toBe(1)
  expect(screen.getByRole('button',{name:'Usage: No current reading'})).toBeInTheDocument()
})
