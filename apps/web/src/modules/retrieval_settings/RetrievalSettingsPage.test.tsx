import type { ReactNode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RetrievalSettingsPage from './RetrievalSettingsPage'
import { artifactsApi, providersApi, spacesApi } from '../../api/client'

const { providerSelectorValues, spaceState } = vi.hoisted(() => ({
  providerSelectorValues: [] as unknown[],
  spaceState: { activeSpaceId: 'space-1' },
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: spaceState.activeSpaceId,
    activeSpaceName: 'Space One',
    spaces: [{ id: spaceState.activeSpaceId, name: 'Space One', role: 'owner' }],
  }),
}))

vi.mock('../../core/spaceNav', () => ({
  SpaceLink: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))

vi.mock('../providers/ProviderSelector', () => ({
  default: ({ value }: { value: unknown }) => {
    providerSelectorValues.push(value)
    return <div data-testid="provider-selection">{JSON.stringify(value)}</div>
  },
}))

vi.mock('../../api/client', () => ({
  spacesApi: {
    getRetrievalSettings: vi.fn(),
    updateRetrievalSettings: vi.fn(),
  },
  providersApi: {
    vendors: vi.fn(),
    taskPolicies: vi.fn(),
    putTaskPolicy: vi.fn(),
    deleteTaskPolicy: vi.fn(),
  },
  artifactsApi: { list: vi.fn() },
}))

const disabledMechanic = {
  state: 'disabled',
  calibration_artifact_id: null,
  shipped_at: null,
  eval_gate: { status: 'not_run', metric: null, value: null, threshold: 0, checked_at: null },
} as const

const settings = {
  space_id: 'space-1',
  default_search_mode: 'hybrid',
  rerank_enabled: false,
  query_rewrite_enabled: false,
  query_rewrite_default: false,
  use_query_cache: true,
  include_trace: false,
  external_egress_enabled: true,
  retrieval_tool_mode: 'off',
  context_ops_review_mode: 'admins',
  context_ops_scan_mode: 'admins',
  embedding_dimensions: 2560,
  max_results_default: 50,
  ranking_config: {
    version: 1,
    eval_gate: { min_primary_metric_delta: 0, required_evidence_artifacts: 1 },
    mechanics: {
      visible_edge_backlink: disabledMechanic,
      candidate_owned_salience: disabledMechanic,
      richer_dedup: disabledMechanic,
      autocut: disabledMechanic,
      semantic_results_cache: disabledMechanic,
    },
  },
  created_at: '2026-08-14T00:00:00.000Z',
  updated_at: '2026-08-14T00:00:00.000Z',
} as const

describe('RetrievalSettingsPage vendor registry failure', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spaceState.activeSpaceId = 'space-1'
    providerSelectorValues.length = 0
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue(settings)
    vi.mocked(providersApi.vendors).mockRejectedValue(new Error('registry unavailable'))
    vi.mocked(providersApi.taskPolicies).mockResolvedValue([{
      task: 'retrieval_query_rewrite',
      chain: [{ provider_id: 'provider-1', model: 'model-1' }],
      enabled: true,
      updated_at: '2026-08-14T00:00:00.000Z',
    }])
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [] } as never)
  })

  it('keeps settings and saved task selections when only vendor metadata fails', async () => {
    render(<RetrievalSettingsPage />)

    expect(await screen.findByText('Search defaults')).toBeInTheDocument()
    expect(screen.queryByText('Retrieval settings unavailable')).not.toBeInTheDocument()
    expect(await screen.findByText('{"provider_id":"provider-1","model":"model-1"}')).toBeInTheDocument()
    expect(providersApi.deleteTaskPolicy).not.toHaveBeenCalled()
  })
})

describe('RetrievalSettingsPage Space switch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spaceState.activeSpaceId = 'space-1'
    providerSelectorValues.length = 0
    vi.mocked(providersApi.vendors).mockResolvedValue([])
    vi.mocked(providersApi.taskPolicies).mockResolvedValue([])
    vi.mocked(artifactsApi.list).mockResolvedValue({ items: [] } as never)
  })

  it('requires an explicit eval delta before saving', async () => {
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue(settings)
    render(<RetrievalSettingsPage />)
    fireEvent.change(await screen.findByLabelText('Minimum eval delta'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save retrieval settings' }))
    expect(spacesApi.updateRetrievalSettings).not.toHaveBeenCalled()
  })

  it('preserves intermediate decimal input and saves the final eval delta', async () => {
    vi.mocked(spacesApi.getRetrievalSettings).mockResolvedValue(settings)
    vi.mocked(spacesApi.updateRetrievalSettings).mockResolvedValue(settings)
    render(<RetrievalSettingsPage />)
    const delta = await screen.findByLabelText('Minimum eval delta')
    fireEvent.change(delta, { target: { value: '0.0' } })
    expect(delta).toHaveDisplayValue('0.0')
    fireEvent.change(delta, { target: { value: '0.02' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save retrieval settings' })))

    expect(spacesApi.updateRetrievalSettings).toHaveBeenCalledWith('space-1', expect.objectContaining({
      ranking_config: expect.objectContaining({
        eval_gate: expect.objectContaining({ min_primary_metric_delta: 0.02 }),
      }),
    }))
  })

  it.each(['switch space', 'leave page'])('waits for a pending save on return after %s', async navigation => {
    let finishSave!: () => void
    let saved: Awaited<ReturnType<typeof spacesApi.getRetrievalSettings>> = settings
    vi.mocked(spacesApi.getRetrievalSettings).mockImplementation(async spaceId => ({
      ...saved, space_id: spaceId, embedding_dimensions: spaceId === 'space-1' ? saved.embedding_dimensions : 1024,
    }))
    vi.mocked(spacesApi.updateRetrievalSettings).mockImplementationOnce(() => new Promise(resolve => {
      finishSave = () => {
        saved = { ...settings, embedding_dimensions: 1536 }
        resolve(saved)
      }
    }))
    const view = render(<RetrievalSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Save retrieval settings' }))
    if (navigation === 'switch space') {
      spaceState.activeSpaceId = 'space-2'
      view.rerender(<RetrievalSettingsPage />)
      await screen.findByDisplayValue('1024')
      spaceState.activeSpaceId = 'space-1'
      view.rerender(<RetrievalSettingsPage />)
      expect(spacesApi.getRetrievalSettings).toHaveBeenCalledTimes(2)
    } else {
      view.unmount()
      render(<RetrievalSettingsPage />)
      expect(spacesApi.getRetrievalSettings).toHaveBeenCalledTimes(1)
    }

    await act(async () => finishSave())
    expect(await screen.findByDisplayValue('1536')).toBeInTheDocument()
  })

  it('keeps the current Space settings when the previous Space save finishes late', async () => {
    let finishSave!: (value: typeof settings) => void
    vi.mocked(spacesApi.getRetrievalSettings).mockImplementation(async spaceId => ({
      ...settings, space_id: spaceId, embedding_dimensions: spaceId === 'space-1' ? 2560 : 1024,
    }))
    vi.mocked(spacesApi.updateRetrievalSettings).mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve }))
    const view = render(<RetrievalSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Save retrieval settings' }))

    spaceState.activeSpaceId = 'space-2'
    view.rerender(<RetrievalSettingsPage />)
    expect(await screen.findByDisplayValue('1024')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save retrieval settings' })).toBeEnabled()

    await act(async () => finishSave(settings))
    expect(screen.getByDisplayValue('1024')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('2560')).not.toBeInTheDocument()
  })

  it('keeps the current Space\'s settings when the previous Space answers later', async () => {
    let answerFirstSpace: (value: typeof settings) => void = () => {}
    vi.mocked(spacesApi.getRetrievalSettings).mockImplementation(spaceId => spaceId === 'space-1'
      ? new Promise(resolve => { answerFirstSpace = resolve })
      : Promise.resolve({ ...settings, space_id: 'space-2', embedding_dimensions: 1024 }))
    const view = render(<RetrievalSettingsPage />)
    expect(spacesApi.getRetrievalSettings).toHaveBeenCalledWith('space-1')

    spaceState.activeSpaceId = 'space-2'
    view.rerender(<RetrievalSettingsPage />)
    expect(await screen.findByDisplayValue('1024')).toBeInTheDocument()

    await act(async () => { answerFirstSpace({ ...settings, embedding_dimensions: 2560 }) })
    expect(screen.getByDisplayValue('1024')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('2560')).not.toBeInTheDocument()
  })
})
