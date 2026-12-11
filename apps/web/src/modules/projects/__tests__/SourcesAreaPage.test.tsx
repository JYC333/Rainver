import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import SourcesAreaPage from '../SourcesAreaPage'
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
vi.mock('../reading/ProjectReadingPage',()=>({default:()=> <div>Project Reading views</div>}))
vi.mock('../sourcesArea/MonitoringPanel',()=>({default:()=> <div>All candidates</div>}))
vi.mock('../ProjectSourcesPage',()=>({default:({view}:{view:string})=><div>{view==='materials'?'Project material':'Linked source manager'}</div>}))
vi.mock('../sourcesArea/gmail/ProjectGmailThreads',()=>({ProjectGmailThreads:({projectId}:{projectId:string})=><div>Private Gmail threads for {projectId}</div>}))
vi.mock('../ProjectRawMaterialPage',()=>({default:()=> <div>Approval queue</div>}))
function Back() { const navigate = useNavigate(); return <button onClick={() => navigate(-1)}>Browser back</button> }
function Location(){const l=useLocation();return <output>{l.pathname+l.search}</output>}
function page(search='') {render(<MemoryRouter initialEntries={['/projects/project-1/sources'+search]}><Routes><Route path="/projects/:projectId/sources" element={<><SourcesAreaPage/><Location/><Back/></>}/><Route path="/projects/:projectId" element={<Location/>}/></Routes></MemoryRouter>)}
describe('Project reading entry',()=>{
  it('lands on the unified reading API consumer instead of monitoring candidates',()=>{
    page()
    expect(screen.getByText('Project Reading views')).toBeInTheDocument()
    expect(screen.queryByText('All candidates')).not.toBeInTheDocument()
    expect(screen.queryByText('Configure collection')).not.toBeInTheDocument()
  })
  it('keeps old materials links on the complete unified material consumer',()=>{
    page('?tab=materials&keep=choice')
    expect(screen.getByText('Project Reading views')).toBeInTheDocument()
    expect(screen.queryByText('Project material')).not.toBeInTheDocument()
  })
  it('places the private Gmail threads beside the linked source manager, not in the reading feed',()=>{
    page('?tab=settings')
    expect(screen.getByText('Linked source manager')).toBeInTheDocument()
    expect(screen.getByText('Private Gmail threads for project-1')).toBeInTheDocument()
    cleanup();page()
    expect(screen.queryByText(/Private Gmail threads/)).not.toBeInTheDocument()
  })
  it.each([['sources','Linked source manager'],['raw','Approval queue'],['candidates','All candidates'],['digest','Project Reading views']])('preserves the existing %s destination', (tab,text)=>{
    page('?tab='+tab)
    expect(screen.getByText(text)).toBeInTheDocument()
  })
})

it('returns directly to project reading from a directly opened source manager',()=>{
  page('?tab=settings')
  fireEvent.click(screen.getByRole('link',{name:'Back to project reading'}))
  expect(screen.getByText('Project Reading views')).toBeInTheDocument()
  expect(screen.getByRole('status').textContent).toBe('/projects/project-1/sources')
})
it('preserves the settings return while switching source-management tabs',()=>{
  page('?tab=settings&from=settings')
  fireEvent.click(screen.getByRole('button',{name:'All monitoring candidates'}))
  expect(screen.getByText('All candidates')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('link',{name:'Back to project settings'}))
  expect(screen.getByRole('status').textContent).toBe('/projects/project-1?settings=project')
})

it('keeps the linked source manager mounted while viewing candidates', () => {
  page('?tab=settings')
  const manager = screen.getByText('Linked source manager')
  const details = manager.closest('details')!
  details.open = true

  fireEvent.click(screen.getByRole('button', { name: 'All monitoring candidates' }))
  expect(manager).not.toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Following settings' }))

  expect(screen.getByText('Linked source manager')).toBe(manager)
  expect(manager).toBeVisible()
})

it('keeps the linked source manager mounted through Following and back', () => {
  page('?tab=settings')
  const manager = screen.getByText('Linked source manager')
  manager.closest('details')!.open = true

  fireEvent.click(screen.getByRole('link', { name: 'Following' }))
  expect(screen.getByText('Project Reading views')).toBeVisible()
  expect(manager).not.toBeVisible()
  expect(screen.queryByText(/Private Gmail threads/)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Browser back' }))

  expect(screen.getByText('Linked source manager')).toBe(manager)
  expect(manager).toBeVisible()
})

it('old dated daily links open the unified overview at the same archived day',()=>{
 page('?tab=digest&date=2026-01-01');expect(screen.getByRole('status').textContent).toBe('/projects/project-1/sources?tab=overview&date=2026-01-01');expect(screen.getByText('Project Reading views')).toBeVisible();
});
