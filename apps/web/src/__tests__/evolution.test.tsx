import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type {
  EvolutionExperience,
  EvolutionProposal,
  EvolutionRunListItem,
  EvolutionSelectorDecision,
  EvolutionSignal,
  EvolutionStrategy,
  EvolutionSummaryOut,
  EvolutionTarget,
  EvolutionValidationResult,
} from '../types/api'

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

const emptySummary: EvolutionSummaryOut = {
  active_targets: 0,
  signals_collected: 0,
  pending_proposals: 0,
  recent_runs: 0,
}

const { evolutionApiMock, providersApiMock, proposalsApiMock } = vi.hoisted(() => ({
  evolutionApiMock: {
    summary: vi.fn(),
    targets: vi.fn(),
    createTarget: vi.fn(),
    updateTarget: vi.fn(),
    signals: vi.fn(),
    targetSignals: vi.fn(),
    createSignal: vi.fn(),
    strategies: vi.fn(),
    selectorDecisions: vi.fn(),
    experiences: vi.fn(),
    runs: vi.fn(),
    proposals: vi.fn(),
    validation: vi.fn(),
    runTarget: vi.fn(),
    assets: vi.fn(),
    assetVersions: vi.fn(),
    assetPins: vi.fn(),
    assetEvaluationRuns: vi.fn(),
    resolveAsset: vi.fn(),
  },
  providersApiMock: {
    list: vi.fn(),
  },
  proposalsApiMock: {
    accept: vi.fn(),
    reject: vi.fn(),
  },
}))

vi.mock('../api/client', () => ({
  EvolutionRunNotSelected: class EvolutionRunNotSelected extends Error {
    constructor(message: string, readonly selectorDecisionId: string) { super(message) }
  },
  evolutionApi: evolutionApiMock,
  providersApi: providersApiMock,
  proposalsApi: proposalsApiMock,
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [{ id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner', created_at: '', updated_at: '' }],
    personalSpaceId: 'personal-1',
    activeSpaceId: null,
    activeSpaceName: null,
    preferredSpaceId: 'personal-1',
  }),
}))

import { EvolutionRunNotSelected, evolutionApi, proposalsApi } from '../api/client'
import { toast } from 'sonner'
import { moduleForPath } from '../modules/registry'
import EvolutionPage from '../modules/evolution/EvolutionPage'

interface MockEvolutionData {
  summary?: EvolutionSummaryOut
  targets?: EvolutionTarget[]
  signals?: EvolutionSignal[]
  strategies?: EvolutionStrategy[]
  selectorDecisions?: EvolutionSelectorDecision[]
  experiences?: EvolutionExperience[]
  runs?: EvolutionRunListItem[]
  proposals?: EvolutionProposal[]
  validationResults?: EvolutionValidationResult[]
  assets?: Array<{
    id: string
    space_id: string | null
    asset_type: string
    asset_key: string
    display_name: string
    description: string | null
    owner_scope_type: string
    owner_scope_id: string | null
    status: string
    current_system_version_id: string | null
    default_eval_suite_ref: Record<string, unknown> | null
    metadata_json: Record<string, unknown>
    created_at: string
    updated_at: string
  }>
  assetVersions?: unknown[]
  assetPins?: unknown[]
  assetEvaluationRuns?: unknown[]
  providers?: Array<{
    id: string
    space_id: string
    name: string
    provider_type: string
    base_url: string
    claude_compatible_base_url: string | null
    openai_compatible_base_url: string | null
    default_model: string | null
    available_models: string[]
    enabled: boolean
    is_default: boolean
    has_api_key: boolean
    created_at: string
    updated_at: string
  }>
}

function mockEvolutionData({
  summary = emptySummary,
  targets = [],
  signals = [],
  strategies = [],
  selectorDecisions = [],
  experiences = [],
  runs = [],
  proposals = [],
  validationResults = [],
  assets = [],
  assetVersions = [],
  assetPins = [],
  assetEvaluationRuns = [],
  providers = [{
    id: 'provider-1',
    space_id: 'personal-1',
    name: 'Test Provider',
    provider_type: 'openai',
    base_url: 'https://api.openai.com/v1',
    claude_compatible_base_url: null,
    openai_compatible_base_url: 'https://api.openai.com/v1',
    default_model: 'gpt-test',
    available_models: ['gpt-test'],
    enabled: true,
    is_default: true,
    has_api_key: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }],
}: MockEvolutionData = {}) {
  evolutionApiMock.summary.mockResolvedValue(summary)
  evolutionApiMock.targets.mockResolvedValue(targets)
  evolutionApiMock.createTarget.mockResolvedValue(targets[0] ?? {
    id: 'target-created',
    space_id: 'personal-1',
    target_name: 'Created Target',
    target_type: 'agent_version',
    target_ref_type: 'capability',
    target_ref_id: 'created-capability',
    capability_key: 'created-capability',
    current_version_id: null,
    current_version: null,
    scope: 'space',
    purpose: null,
    risk_level: 'medium',
    status: 'active',
    enabled: true,
    recent_signal_count: 0,
    last_run_at: null,
    engine_policy_json: {},
    metadata_json: { agent_id: 'agent-1' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  })
  evolutionApiMock.updateTarget.mockResolvedValue(targets[0] ?? null)
  evolutionApiMock.signals.mockResolvedValue(signals)
  evolutionApiMock.targetSignals.mockResolvedValue(signals)
  evolutionApiMock.createSignal.mockResolvedValue(signals[0] ?? {
    id: 'signal-1',
    space_id: 'personal-1',
    target_id: 'target-1',
    target_name: 'Capture Memory Extraction',
    target_type: 'agent_version',
    capability_key: 'capture-memory-extraction',
    signal_type: 'memory_candidate_rejected',
    source_type: 'manual',
    source_id: null,
    severity: 'medium',
    summary: null,
    payload_json: {},
    created_at: '2026-01-01T00:00:00Z',
  })
  evolutionApiMock.strategies.mockResolvedValue(strategies)
  evolutionApiMock.selectorDecisions.mockResolvedValue(selectorDecisions)
  evolutionApiMock.experiences.mockResolvedValue(experiences)
  evolutionApiMock.runs.mockResolvedValue(runs)
  evolutionApiMock.proposals.mockResolvedValue(proposals)
  evolutionApiMock.validation.mockResolvedValue(validationResults)
  evolutionApiMock.assets.mockResolvedValue(assets)
  evolutionApiMock.assetVersions.mockResolvedValue(assetVersions)
  evolutionApiMock.assetPins.mockResolvedValue(assetPins)
  evolutionApiMock.assetEvaluationRuns.mockResolvedValue(assetEvaluationRuns)
  evolutionApiMock.resolveAsset.mockResolvedValue({
    assetId: assets[0]?.id ?? 'asset-1',
    versionId: 'version-1',
    contentRef: null,
    contentHash: null,
    contentJson: null,
    resolutionTrace: ['system_baseline:version-1'],
    fallbackReason: null,
  })
  providersApiMock.list.mockResolvedValue(providers)
  evolutionApiMock.runTarget.mockResolvedValue({
    run_id: 'run-1',
    target_id: 'target-1',
    selector_decision_id: 'decision-1',
    selected_strategy_key: 'repair.runtime_failure',
    run_status: 'succeeded',
    proposal_ids: [],
  })
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/evolution']} future={routerFuture}>
      <EvolutionPage />
    </MemoryRouter>,
  )
}

describe('Evolution module', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEvolutionData()
  })

  it('retries a failed main Evolution read', async () => {
    evolutionApiMock.summary.mockRejectedValueOnce(new Error('Evolution unavailable'))
    render(<MemoryRouter future={routerFuture}><EvolutionPage /></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Evolution unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(evolutionApiMock.summary).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('registers the /evolution route module', () => {
    const module = moduleForPath('/evolution')
    expect(module?.id).toBe('evolution')
    expect(module?.perspectiveType).toBe('neutral')
  })

  it('renders the /evolution page and empty states from empty backend arrays', async () => {
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Self evolution' })).toBeInTheDocument()
    expect(screen.getByText('The audit trail for improvement targets, trigger signals, strategy selection, validated experience, and proposed changes.')).toBeInTheDocument()
    expect(await screen.findByText('No active targets.')).toBeInTheDocument()
    expect(screen.getByText('No improvement target selected.')).toBeInTheDocument()
  })

  it('renders overview counts from backend summary', async () => {
    mockEvolutionData({
      summary: {
        active_targets: 2,
        signals_collected: 7,
        pending_proposals: 1,
        recent_runs: 3,
      },
    })

    renderPage()

    expect(await screen.findAllByText('Improvement targets')).not.toHaveLength(0)
    expect(screen.getByText('2')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.getByText('1')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
  })

  it('renders evolvable prompt/template assets and their version read model', async () => {
    mockEvolutionData({
      assets: [{
        id: 'asset-1',
        space_id: 'personal-1',
        asset_type: 'prompt_template',
        asset_key: 'academic.paper_screening_assistant',
        display_name: 'Paper Screening Assistant',
        description: 'Screens candidate papers.',
        owner_scope_type: 'space',
        owner_scope_id: null,
        status: 'active',
        current_system_version_id: null,
        default_eval_suite_ref: null,
        metadata_json: {},
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }],
      assetVersions: [{
        id: 'version-1',
        asset_id: 'asset-1',
        scope_type: 'space',
        scope_id: null,
        parent_version_id: null,
        version: 1,
        status: 'approved',
        source: 'built_in',
        content_ref: null,
        content_hash: 'sha256:test',
        content_json: { template: 'screen' },
        eval_summary_json: null,
        promotion_proposal_id: null,
        created_by_user_id: null,
        approved_by_user_id: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        stale_parent: false,
      }],
    })

    renderPage()

    expect(await screen.findByText('Prompt / workflow assets')).toBeInTheDocument()
    expect(await screen.findAllByText('Paper Screening Assistant')).toHaveLength(2)
    expect(screen.getAllByText('academic.paper_screening_assistant')).toHaveLength(2)
    expect(screen.getByText('v1')).toBeInTheDocument()
  })

  it('opens the asset a link names, such as a workflow saved from a Run', async () => {
    const asset = (id: string, key: string, name: string) => ({
      id,
      space_id: 'personal-1',
      asset_type: 'workflow_template',
      asset_key: key,
      display_name: name,
      description: null,
      owner_scope_type: 'space',
      owner_scope_id: null,
      status: 'active',
      current_system_version_id: null,
      default_eval_suite_ref: null,
      metadata_json: {},
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    })
    mockEvolutionData({
      assets: [asset('asset-1', 'workflow.a', 'First workflow'), asset('asset-2', 'workflow.saved.b', 'Saved workflow')],
    })

    render(
      <MemoryRouter initialEntries={['/evolution?asset=asset-2']} future={routerFuture}>
        <EvolutionPage />
      </MemoryRouter>,
    )

    expect(await screen.findAllByText('Saved workflow')).toHaveLength(2)
    await waitFor(() => expect(evolutionApi.assetVersions).toHaveBeenCalledWith('asset-2'))
    expect(evolutionApi.assetVersions).not.toHaveBeenCalledWith('asset-1')
  })

  it('renders a selected target and target-scoped signals, runs, proposals, and validation results', async () => {
    mockEvolutionData({
      summary: {
        active_targets: 1,
        signals_collected: 1,
        pending_proposals: 1,
        recent_runs: 1,
      },
      targets: [{
        id: 'target-1',
        space_id: null,
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        target_ref_type: 'capability',
        target_ref_id: 'capture-memory-extraction',
        capability_key: 'capture-memory-extraction',
        current_version_id: null,
        current_version: null,
        scope: 'system',
        purpose: 'Improves capture classification.',
        risk_level: 'medium',
        status: 'active',
        enabled: true,
        recent_signal_count: 1,
        last_run_at: '2026-01-01T00:00:00Z',
        engine_policy_json: {},
        metadata_json: { agent_id: 'agent-1' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }],
      signals: [{
        id: 'signal-1',
        space_id: 'personal-1',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        capability_key: 'capture-memory-extraction',
        signal_type: 'exploration_misclassified_as_decision',
        source_type: 'proposal',
        source_id: 'proposal-old',
        severity: 'medium',
        summary: 'Exploration became a stable decision.',
        payload_json: {},
        created_at: '2026-01-02T00:00:00Z',
      }],
      runs: [{
        run_id: 'run-123456789',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        capability_key: 'capture-memory-extraction',
        strategy_key: 'repair.runtime_failure',
        engine: 'codex_cli',
        status: 'waiting_for_review',
        created_at: '2026-01-03T00:00:00Z',
        started_at: '2026-01-03T00:00:00Z',
        artifact_count: 1,
      }],
      proposals: [{
        id: 'proposal-123456789',
        proposal_type: 'capability_update',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        capability_key: 'capture-memory-extraction',
        status: 'pending',
        summary: 'Evolution strategy produced a review-gated capability update.',
        created_at: '2026-01-03T00:00:00Z',
        created_by_run_id: 'run-123456789',
      }],
      strategies: [{
        id: 'strategy-1',
        space_id: null,
        strategy_key: 'repair.runtime_failure',
        name: 'Repair runtime failure',
        description: 'Inspect failed runtime evidence and propose a correction path.',
        category: 'repair',
        target_type: 'system',
        status: 'active',
        risk_level: 'medium',
        signals_match: ['runtime_failure'],
        preconditions_json: {},
        strategy_steps: ['collect_run_trace'],
        constraints: ['do_not_mutate_target_directly'],
        validation_policy_json: {},
        tool_policy_json: {},
        routing_hint_json: {},
        provenance_type: 'built_in',
        source_ref_json: {},
        success_count: 2,
        failure_count: 0,
        confidence_score: 0.61,
        last_selected_at: '2026-01-03T00:00:00Z',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-03T00:00:00Z',
      }],
      selectorDecisions: [{
        id: 'decision-123456789',
        space_id: 'personal-1',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        run_id: 'run-123456789',
        selected_strategy_asset_id: 'strategy-1',
        selected_strategy_key: 'repair.runtime_failure',
        selected_strategy_name: 'Repair runtime failure',
        candidate_strategy_ids: ['strategy-1'],
        input_signal_ids: ['signal-1'],
        decision_reason: 'Selected repair.runtime_failure from 1 compatible active strategies.',
        score_trace_json: {},
        rejected_reasons_json: [],
        created_at: '2026-01-03T00:00:00Z',
      }],
      experiences: [{
        id: 'experience-123456789',
        space_id: 'personal-1',
        strategy_asset_id: 'strategy-1',
        strategy_key: 'repair.runtime_failure',
        strategy_name: 'Repair runtime failure',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        source_run_id: 'run-123456789',
        source_proposal_id: null,
        experience_key: 'repair.runtime_failure/run-123456789',
        summary: 'Runtime repair plan passed review.',
        trigger_signals: ['signal-1'],
        outcome_status: 'success',
        confidence_score: 0.7,
        blast_radius_json: {},
        validation_trace_json: {},
        execution_trace_json: {},
        lessons: ['Keep the change scoped.'],
        anti_patterns: [],
        environment_fingerprint_json: {},
        provenance_type: 'run_observed',
        created_at: '2026-01-04T00:00:00Z',
      }],
      validationResults: [{
        metric_id: 'memory_candidate_reject_rate',
        label: 'Memory candidate reject rate',
        evaluator: 'rate',
        target_id: 'target-1',
        target_name: 'Capture Memory Extraction',
        value: 0.25,
        status: 'fail',
        window: '14d',
        goal: { direction: 'decrease', threshold: 0.2 },
        sample_size: 4,
        numerator_count: 1,
        denominator_count: 4,
        updated_at: '2026-01-04T00:00:00Z',
        metadata_json: {},
      }],
    })

    renderPage()
    const user = userEvent.setup({ delay: null })

    expect(await screen.findAllByText('Capture Memory Extraction')).not.toHaveLength(0)
    expect(evolutionApi.targetSignals).toHaveBeenCalledWith('target-1', { limit: 50 })

    await user.click(screen.getByRole('tab', { name: 'Trigger signals' }))
    expect(await screen.findAllByText('exploration_misclassified_as_decision')).not.toHaveLength(0)

    await user.click(screen.getByRole('tab', { name: 'Selected strategies' }))
    expect(screen.getByText('repair.runtime_failure')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Selection records' }))
    expect(screen.getByText('Selected repair.runtime_failure from 1 compatible active strategies.')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Validated experience' }))
    expect(screen.getByText('Runtime repair plan passed review.')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Runs' }))
    expect(screen.getByText('codex_cli')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Pending proposals' }))
    expect(screen.getByText('capability_update')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Validation' }))
    expect(screen.getByText('Memory candidate reject rate')).toBeInTheDocument()
    expect(screen.getByText('memory_candidate_reject_rate')).toBeInTheDocument()
    expect(screen.getByText('0.25')).toBeInTheDocument()
  })

  it('copies a selected target as a clone instead of updating the source target', async () => {
    mockEvolutionData({
      targets: [{
        id: 'target-1',
        space_id: null,
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        target_ref_type: 'capability',
        target_ref_id: 'capture-memory-extraction',
        capability_key: 'capture-memory-extraction',
        current_version_id: null,
        current_version: null,
        scope: 'system',
        purpose: 'Improves capture classification.',
        risk_level: 'medium',
        status: 'active',
        enabled: true,
        recent_signal_count: 1,
        last_run_at: null,
        engine_policy_json: {},
        metadata_json: { agent_id: 'agent-1' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }],
    })
    renderPage()
    const user = userEvent.setup({ delay: null })

    expect(await screen.findAllByText('Capture Memory Extraction')).not.toHaveLength(0)
    await user.click(screen.getByRole('button', { name: /Copy target/i }))
    expect(screen.getByRole('heading', { name: 'Copy target' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Create target/i }))

    await waitFor(() => expect(evolutionApi.createTarget).toHaveBeenCalled())
    expect(evolutionApi.updateTarget).not.toHaveBeenCalled()
    const [body] = evolutionApiMock.createTarget.mock.calls[0]
    expect(body.target_name).toBe('Capture Memory Extraction copy')
    expect(body.metadata_json.origin).toEqual({
      type: 'clone',
      source_target_id: 'target-1',
    })
  })

  it('runs an evolution review through the backend endpoint and refreshes data', async () => {
    mockEvolutionData({
      targets: [{
        id: 'target-1',
        space_id: null,
        target_name: 'Capture Memory Extraction',
        target_type: 'agent_version',
        target_ref_type: 'capability',
        target_ref_id: 'capture-memory-extraction',
        capability_key: 'capture-memory-extraction',
        current_version_id: null,
        current_version: null,
        scope: 'system',
        purpose: 'Improves capture classification.',
        risk_level: 'medium',
        status: 'active',
        enabled: true,
        recent_signal_count: 1,
        last_run_at: null,
        engine_policy_json: {},
        metadata_json: { agent_id: 'agent-1' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }],
    })

    renderPage()
    expect(await screen.findAllByText('Capture Memory Extraction')).not.toHaveLength(0)
    const button = screen.getByRole('button', { name: /Create improvement plan/i })
    fireEvent.click(button)

    await waitFor(() => expect(evolutionApi.runTarget).toHaveBeenCalled())
    expect(evolutionApi.runTarget).toHaveBeenCalledWith('target-1', { agent_id: 'agent-1', mode: 'dry_run' })
    expect(evolutionApi.summary).toHaveBeenCalledTimes(2)
    expect(proposalsApi.accept).not.toHaveBeenCalled()
    expect(proposalsApi.reject).not.toHaveBeenCalled()
  })

  it('reports a not-selected start as a hint, not a failure, and reloads so the recorded decision shows', async () => {
    mockEvolutionData({ targets: [targetRow({ target_name: 'Capture Memory Extraction' })] })
    evolutionApiMock.runTarget.mockRejectedValueOnce(new EvolutionRunNotSelected('No compatible active strategy passed selector policy.', 'decision-2'))
    renderPage()
    expect(await screen.findAllByText('Capture Memory Extraction')).not.toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /Create improvement plan/i }))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('No active strategy fits this target, so no Run was queued. The decision is recorded under Selection records.'))
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(evolutionApi.selectorDecisions).toHaveBeenCalledTimes(2))
  })
})

function targetRow(over: Partial<EvolutionTarget>): EvolutionTarget {
  return {
    id: 'target-1', space_id: null, target_name: 'Target One', target_type: 'agent_version',
    target_ref_type: 'capability', target_ref_id: 'cap-1', capability_key: 'cap-1',
    current_version_id: null, current_version: null, scope: 'system', purpose: null,
    risk_level: 'medium', status: 'active', enabled: true, recent_signal_count: 1, last_run_at: null,
    engine_policy_json: {}, metadata_json: { agent_id: 'agent-1' },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    ...over,
  } as EvolutionTarget
}

function signalRow(targetId: string, summary: string): EvolutionSignal {
  return {
    id: `signal-${targetId}-${summary}`, space_id: 'personal-1', target_id: targetId, target_name: targetId,
    target_type: 'agent_version', capability_key: 'cap', signal_type: 'runtime_failure', source_type: 'manual',
    source_id: null, severity: 'medium', summary, payload_json: {}, created_at: '2026-01-01T00:00:00Z',
  } as EvolutionSignal
}

describe('Evolution page keeps the current selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the signals of the target selected last, not of a slower earlier request', async () => {
    const one = targetRow({ id: 'target-1', target_name: 'Target One' })
    const two = targetRow({ id: 'target-2', target_name: 'Target Two' })
    mockEvolutionData({ targets: [one, two] })
    let finishOne!: (signals: EvolutionSignal[]) => void
    evolutionApiMock.targetSignals.mockImplementation((targetId: string) => (targetId === 'target-1'
      ? new Promise<EvolutionSignal[]>(resolve => { finishOne = resolve })
      : Promise.resolve([signalRow('target-2', 'Signal for two')])))
    renderPage()
    const user = userEvent.setup({ delay: null })

    expect(await screen.findAllByText('Target One')).not.toHaveLength(0)
    await user.click(screen.getByRole('button', { name: /Target Two/ }))
    await user.click(screen.getByRole('tab', { name: 'Trigger signals' }))
    expect(await screen.findByText('Signal for two')).toBeInTheDocument()

    await act(async () => { finishOne([signalRow('target-1', 'Signal for one')]) })
    expect(screen.queryByText('Signal for one')).not.toBeInTheDocument()
    expect(screen.getByText('Signal for two')).toBeInTheDocument()
  })

  it('does not reload the run target\'s signals over the target selected meanwhile', async () => {
    const one = targetRow({ id: 'target-1', target_name: 'Target One' })
    const two = targetRow({ id: 'target-2', target_name: 'Target Two' })
    mockEvolutionData({ targets: [one, two] })
    evolutionApiMock.targetSignals.mockImplementation((targetId: string) => Promise.resolve([signalRow(targetId, `Signal for ${targetId}`)]))
    let finishRun!: () => void
    evolutionApiMock.runTarget.mockImplementation(() => new Promise(resolve => {
      finishRun = () => resolve({
        run_id: 'run-1', target_id: 'target-1', selector_decision_id: 'decision-1',
        selected_strategy_key: 'repair.runtime_failure', run_status: 'succeeded', proposal_ids: [],
      })
    }))
    renderPage()
    const user = userEvent.setup({ delay: null })

    expect(await screen.findAllByText('Target One')).not.toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /Create improvement plan/i }))
    await waitFor(() => expect(evolutionApi.runTarget).toHaveBeenCalledWith('target-1', expect.anything()))
    await user.click(screen.getByRole('button', { name: /Target Two/ }))
    await user.click(screen.getByRole('tab', { name: 'Trigger signals' }))
    expect(await screen.findByText('Signal for target-2')).toBeInTheDocument()

    await act(async () => { finishRun() })
    await waitFor(() => expect(evolutionApi.summary).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Create improvement plan/i })).toBeEnabled())
    expect(screen.queryByText('Signal for target-1')).not.toBeInTheDocument()
    expect(screen.getByText('Signal for target-2')).toBeInTheDocument()
  })

  it('selects a target copied from the Archived tab, on the Active tab where it lives', async () => {
    const active = targetRow({ id: 'target-1', target_name: 'Target One' })
    const archived = targetRow({ id: 'target-9', target_name: 'Old Target', status: 'archived' })
    const created = targetRow({ id: 'target-created', target_name: 'Old Target copy' })
    mockEvolutionData({ targets: [active, archived] })
    evolutionApiMock.targets.mockResolvedValueOnce([active, archived]).mockResolvedValue([active, archived, created])
    evolutionApiMock.createTarget.mockResolvedValue(created)
    renderPage()
    const user = userEvent.setup({ delay: null })

    expect(await screen.findAllByText('Target One')).not.toHaveLength(0)
    await user.click(screen.getByRole('tab', { name: /Archived/ }))
    expect(await screen.findAllByText('Old Target')).not.toHaveLength(0)
    await user.click(screen.getByRole('button', { name: /Copy target/i }))
    await user.click(screen.getByRole('button', { name: /Create target/i }))
    await waitFor(() => expect(evolutionApi.createTarget).toHaveBeenCalled())

    expect(await screen.findByRole('button', { name: /Old Target copy/ })).toHaveAttribute('aria-pressed', 'true')
  })
})
