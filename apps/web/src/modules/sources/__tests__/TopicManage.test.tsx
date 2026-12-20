import {render,screen} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {expect,it,vi} from 'vitest'
import type {SourceGoalDetail} from '@rainver/protocol'
import {TopicManage} from '../topics/TopicManage'
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
vi.mock('../../../api/client',()=>({sourceGoalsApi:{action:vi.fn(),feedback:vi.fn()}}))
vi.mock('../SourceGoalDeleteButton',()=>({SourceGoalDeleteButton:({disabled}:{disabled:boolean})=><button disabled={disabled}>Delete topic</button>}))

const goal={id:'g',status:'running',project_id:'p',active_version_id:'v',budget_json:{interval_seconds:3600},follow_json:{interval_seconds:3600},
  compatibility_json:{},follow_state:{intent:'following',sources:[]}} as unknown as SourceGoalDetail['goal']

it('lets a Project writer manage a Project topic\'s timing while its content and deletion stay the owner\'s', () => {
  render(<MemoryRouter><TopicManage goal={goal} spaceId="s" canManage={false} canManageTiming busy={false} act={async()=>{}} onDeleted={()=>{}}/></MemoryRouter>)
  expect(screen.getByRole('button',{name:'Pause'})).toBeEnabled()
  expect(screen.getByRole('button',{name:'Apply'})).toBeEnabled()
  expect(screen.getByRole('button',{name:'Delete topic'})).toBeDisabled()
  expect(screen.getByLabelText('Exclude a word')).toBeDisabled()
})
