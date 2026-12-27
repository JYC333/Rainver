import {fireEvent,render,screen,waitFor} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {it,expect,vi,afterEach,beforeEach} from 'vitest'
import {ReadingStart} from '../ReadingStart'
import i18n from '../../../i18n'
import {informationDigestsApi} from '../../../api/client'
vi.mock('../../../api/client',()=>({informationDigestsApi:{reading:vi.fn()}}))
beforeEach(()=>{vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[],total:0,next_cursor:null})})
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
afterEach(()=>{void i18n.changeLanguage('en')})
it.each(['en','zh-CN'])('offers a generic goal and direct save without a technical form (%s)',async locale=>{await i18n.changeLanguage(locale);render(<MemoryRouter><ReadingStart spaceId="s" view="pending" added={0} onAdd={()=>{}}/></MemoryRouter>);expect(await screen.findByRole('heading',{name:locale==='en'?'What would you like to keep following?':'你想持续关注什么？'})).toBeInTheDocument();expect(screen.getByRole('link',{name:locale==='en'?'Follow a topic':'关注一个主题'})).toHaveAttribute('href','/library/reading/goals/new');expect(screen.queryByRole('textbox')).not.toBeInTheDocument()})
it('carries Project context, opens the link form of the page and counts again when something was added',async()=>{
 const add=vi.fn(),ui=(added:number)=><MemoryRouter><ReadingStart spaceId="s" projectId="p" view="all" added={added} onAdd={add}/></MemoryRouter>,view=render(ui(0))
 expect(await screen.findByRole('link',{name:'Follow a topic'})).toHaveAttribute('href','/projects/p/sources/goals/new')
 fireEvent.click(screen.getByRole('button',{name:'Save an article'}));expect(add).toHaveBeenCalledWith('link')
 const asked=vi.mocked(informationDigestsApi.reading).mock.calls.length
 view.rerender(ui(1));await waitFor(()=>expect(vi.mocked(informationDigestsApi.reading).mock.calls.length).toBeGreaterThan(asked))
})

it('preserves completed-reading guidance from server counts instead of treating it as a first visit',async()=>{vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[],total:2,next_cursor:null});render(<MemoryRouter><ReadingStart spaceId="s" view="pending" added={0} onAdd={()=>{}}/></MemoryRouter>);expect(await screen.findByRole('heading',{name:'You’re caught up'})).toBeInTheDocument();expect(screen.getByRole('link',{name:'Follow a topic'})).toBeInTheDocument()})
