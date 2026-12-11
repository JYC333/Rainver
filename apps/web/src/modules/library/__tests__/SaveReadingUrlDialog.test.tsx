import {act, fireEvent, render, screen} from '@testing-library/react'
import {deferred} from '../../projects/__tests__/deferred.test-support'
import {MemoryRouter} from 'react-router-dom'
import {beforeEach, expect, it, vi} from 'vitest'
import {sourcesApi} from '../../../api/client'
import {clearSessionResidue} from '../../../lib/sessionResidue'
import type {SourceItem} from '../../../types/api'
import {SaveReadingUrlDialog} from '../SaveReadingUrlDialog'

const scope = vi.hoisted(() => ({userId:'reader',activeSpaceId:'s'}))
vi.mock('../../../api/client', () => ({
  sourcesApi:{createManualUrl:vi.fn(),prepareMaterial:vi.fn(),materialProcessing:vi.fn(),cancelMaterialProcessing:vi.fn(),requestMaterialStorage:vi.fn(),getItem:vi.fn()},
  proposalsApi:{accept:vi.fn()},
}))
vi.mock('../../../contexts/SpaceContext', () => ({useSpace:() => scope}))

const api = vi.mocked(sourcesApi)
const row = {id:'item',space_id:'personal',title:'Saved title',content_state:'reference_only'} as SourceItem
const onClose = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  scope.userId = 'reader'
  scope.activeSpaceId = 's'
  api.createManualUrl.mockResolvedValue(row)
  api.prepareMaterial.mockResolvedValue({status:'queued'})
  api.materialProcessing.mockResolvedValue({status:'idle'})
})

function dialog(spaceId = 's', projectId?: string) {
  return <MemoryRouter><SaveReadingUrlDialog spaceId={spaceId} projectId={projectId} onClose={onClose}/></MemoryRouter>
}

function submit() {
  fireEvent.change(screen.getByRole('textbox',{name:'Article URL'}), {target:{value:'https://example.test/article'}})
  fireEvent.click(screen.getByRole('button',{name:'Save and prepare'}))
}

it.each(['unmount', 'space', 'project', 'user', 'session'] as const)('does not start preparation after a %s change while saving', async change => {
  const created = deferred<SourceItem>()
  api.createManualUrl.mockReturnValueOnce(created.promise)
  const view = render(dialog('s','project-a'))
  submit()
  expect(api.createManualUrl).toHaveBeenCalledOnce()
  if (change === 'unmount') view.unmount()
  else if (change === 'space') {
    scope.activeSpaceId = 'other'
    view.rerender(dialog('other','project-a'))
  } else if (change === 'project') view.rerender(dialog('s','project-b'))
  else if (change === 'user') {
    scope.userId = 'other'
    view.rerender(dialog('s','project-a'))
  } else await act(async () => clearSessionResidue())
  await act(async () => created.resolve(row))
  expect(api.prepareMaterial).not.toHaveBeenCalled()
  expect(screen.queryByText(row.title)).not.toBeInTheDocument()
})

it.each([false, true])('retains a saved personal link after preparation settles (failure %s)', async fail => {
  const order: string[] = []
  api.prepareMaterial.mockImplementationOnce(async () => {
    order.push('prepare')
    if (fail) throw new Error('Cannot prepare this article')
    return {status:'queued',run_id:'r'}
  })
  api.materialProcessing.mockImplementation(async () => {
    order.push('read')
    return fail ? {status:'idle'} : {status:'queued',run_id:'r'}
  })
  render(dialog())
  submit()
  expect(await screen.findByText(row.title)).toBeInTheDocument()
  expect(api.createManualUrl).toHaveBeenCalledWith({url:'https://example.test/article',title:undefined,queue_content:false},{spaceId:'s'})
  expect(api.prepareMaterial).toHaveBeenCalledWith(row.id, {}, {spaceId:row.space_id})
  if (fail) expect(screen.getByRole('alert')).toHaveTextContent('Cannot prepare this article')
  else {
    expect(await screen.findByText('Queued')).toBeInTheDocument()
    expect(screen.getByRole('link',{name:'View execution'})).toHaveAttribute('href','/spaces/personal/runs/r')
  }
  expect(order.slice(0,2)).toEqual(['prepare','read'])
  expect(screen.getByRole('link',{name:'Open Reader'})).toBeInTheDocument()
  expect(screen.getByRole('link',{name:'View all material'})).toBeInTheDocument()
  fireEvent.click(screen.getByText('Close',{selector:'button'}))
  expect(onClose).toHaveBeenCalledWith(true)
})

it('clears the initial preparation error after an explicit retry is admitted', async () => {
  api.prepareMaterial.mockRejectedValueOnce(new Error('Initial preparation failed'))
    .mockResolvedValue({status:'needs_consent',source_id:'source',source_name:'Saved source',can_request_consent:true})
  render(dialog())
  submit()
  expect(await screen.findByRole('alert')).toHaveTextContent('Initial preparation failed')
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  expect(await screen.findByRole('button',{name:'Allow this Source and prepare'})).toBeEnabled()
  expect(screen.getByText(/Saved source/)).toBeInTheDocument()
  expect(screen.queryByText('Initial preparation failed')).not.toBeInTheDocument()
})

it('shows only the latest error when a preparation retry also fails', async () => {
  api.prepareMaterial.mockRejectedValueOnce(new Error('Initial preparation failed'))
    .mockRejectedValueOnce(new Error('Retry was refused'))
  render(dialog())
  submit()
  expect(await screen.findByRole('alert')).toHaveTextContent('Initial preparation failed')
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('Retry was refused')
  expect(screen.queryByText('Initial preparation failed')).not.toBeInTheDocument()
})
