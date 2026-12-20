import {render,screen,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {beforeEach,expect,it,vi} from 'vitest'
import type {RoomMessage} from '../../types/api'
import {WorkspaceIntegrationNotice} from './WorkspaceIntegrationNotice'
import {ConversationScope} from './ConversationScope'
import {runsApi} from '../../api/client'
import i18n from '../../i18n'

vi.mock('../../api/client',()=>({runsApi:{get:vi.fn(),status:vi.fn()}}))
vi.mock('../../contexts/SpaceContext',()=>({useSpace:()=>({activeSpaceId:'active',preferredSpaceId:'active'})}))
const facts={schema_version:'workspace_integration_notice.v1',run_id:'origin',integration_id:'integration',attempt_id:'attempt',change_set_id:'change',target_ref:'refs/heads/dev',outcome:'verification_failed',reason:'verification_unconfigured',repair_status:'succeeded',verification_status:'unconfigured',checks_passed:0,checks_failed:0,candidate_ready:true,preserved:true}
function message(details:Record<string,unknown>=facts):RoomMessage{return{id:'notice',space_id:'source',session_id:'session',user_id:null,sender_agent_id:null,role:'system',content:'The isolated change is preserved.',created_at:'2026-11-07T16:28:51Z',metadata_json:{room_display:'system_notice',execution_event:'workspace_integration',execution_event_key:'integration:attempt:verification_failed',execution_details:details}} as RoomMessage}
beforeEach(async()=>{vi.clearAllMocks();await i18n.changeLanguage('en')})
it('explains repair, verification, publication and the concrete next step without fetching or nesting another card',()=>{
 render(<MemoryRouter><ConversationScope spaceId="source"><WorkspaceIntegrationNotice message={message()}/></ConversationScope></MemoryRouter>)
 expect(screen.getByText('Verification incomplete · not integrated into dev')).toBeVisible()
 expect(screen.getByText('The Agent finished preparing the integration.')).toBeVisible()
 expect(screen.getByText(/No verification checks ran/)).toBeVisible()
 expect(screen.getByText(/Use Let Agent verify and integrate/)).toBeVisible()
 expect(screen.queryByRole('link')).not.toBeInTheDocument()
 expect(document.body.textContent).not.toMatch(/\bRuns?\b|verification_unconfigured|origin/)
 expect(runsApi.get).not.toHaveBeenCalled()
})
it('shows an unavailable result for invalid details without querying a Run or showing recovery actions',()=>{
 render(<MemoryRouter><WorkspaceIntegrationNotice message={message({run_id:'origin',integration_id:'integration'})}/></MemoryRouter>)
 expect(screen.getByText('The recorded integration result is unavailable.')).toBeVisible()
 expect(screen.queryByRole('link')).not.toBeInTheDocument()
 expect(screen.queryByRole('button')).not.toBeInTheDocument()
 expect(runsApi.get).not.toHaveBeenCalled()
})
it('localizes an actual integration success and keeps its recorded verification count',async()=>{
 await i18n.changeLanguage('zh-CN')
 render(<MemoryRouter><WorkspaceIntegrationNotice message={message({...facts,outcome:'integrated',reason:null,verification_status:'passed',checks_passed:3,preserved:false})}/></MemoryRouter>)
 expect(screen.getByText('修改已合入 dev')).toBeVisible()
 expect(screen.getByText('候选版本验证通过（3 项通过）。')).toBeVisible()
 expect(screen.queryByText(/未合入/)).not.toBeInTheDocument()
 await waitFor(()=>expect(runsApi.get).not.toHaveBeenCalled())
})
