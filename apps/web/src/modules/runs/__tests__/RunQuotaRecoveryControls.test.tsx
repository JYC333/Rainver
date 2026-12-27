import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { formatDateTime } from '../../../i18n/format'
import { run } from '../../agent_work/fixtures.test-support'
import { RunQuotaRecoveryControls } from '../RunQuotaRecoveryControls'

vi.mock('../../../api/client', () => ({
  runsApi: { quotaRecovery: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), abandon: vi.fn(), get: vi.fn() },
  authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
}))

const inHours = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString()
const REFUSED = inHours(-1), CHECK = inHours(1), RESET = inHours(2)

const recovery = (overrides: Record<string, unknown> = {}) => ({
  auto_continue: true,
  refused_at: REFUSED,
  intent_at: REFUSED,
  next_check_at: CHECK,
  expires_at: inHours(167),
  pause_reason: null,
  ...overrides,
})

function show(recoveryOverrides: Record<string, unknown> = {}, resetsAt: string | null = RESET) {
  const value = run({
    id: 'run-quota',
    status: 'queued',
    output_json: { waiting_for_quota: { window: 'session', resets_at: resetsAt, utilization: 100, recovery: recovery(recoveryOverrides) } },
  })
  return render(<RunQuotaRecoveryControls run={value} scope={{ spaceId: 'space-b' }} canControl={false} />)
}

describe('an interrupted run waiting for quota', () => {
  it('tells an automatic wait from a paused one, and names when it looks again', () => {
    show()
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('Waiting for quota · automatic continuation enabled')
    // The next look is the marker's own check time, not a promised reset.
    expect(line).toHaveTextContent('next check')
    expect(line).toHaveTextContent(formatDateTime(CHECK, { fallback: '' }))
    expect(line).toHaveTextContent('expected reset')
    expect(line).toHaveTextContent(formatDateTime(RESET, { fallback: '' }))
  })

  it('says a paused wait needs a person, and promises no recheck of its own', () => {
    show({ auto_continue: false, pause_reason: 'user' })
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('Paused · manual continuation required')
    expect(line).not.toHaveTextContent('next check')
  })

  it('tells a queue behind the current turn from a quota wait', () => {
    show({ turn_busy: true })
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('Quota recovered · continues after the current reply in this conversation')
    expect(line).not.toHaveTextContent('Waiting for quota')
  })

  it('says the reset is unknown rather than naming one', () => {
    show({}, null)
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('reset time unknown; waiting for fresh quota information')
    expect(line).not.toHaveTextContent('expected reset')
  })

  it('does not present an estimated reset as a known one', () => {
    show({ resets_estimated: true })
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('reset time unknown; waiting for fresh quota information')
    expect(line).not.toHaveTextContent('expected reset')
  })

  it.each([['behind', -1], ['ahead', 1]])('names no time while queued behind the current turn (times %s)', (_, hours) => {
    show({ turn_busy: true, next_check_at: inHours(hours) }, inHours(hours))
    const line = screen.getByTestId('quota-recovery-run-quota')
    expect(line).toHaveTextContent('Quota recovered · continues after the current reply in this conversation')
    expect(line).not.toHaveTextContent(/next check|expected reset|reset time unknown/)
  })
})
