import { describe, expect, it } from 'vitest'
import { acceptRefusalKey } from '../acceptOutcome'
import type { ProposalAcceptOut } from '../../../types/api'

const failure = (error: Record<string, unknown>) =>
  ({ proposal: { id: 'p', status: 'superseded' }, result_type: 'operation_failure', result: { error } }) as unknown as ProposalAcceptOut

describe('acceptRefusalKey', () => {
  it('names a stale or expired approval and answers anything else generically, so no stored text is ever selected', () => {
    expect(acceptRefusalKey(failure({ code: 'operation_approval_superseded' }))).toBe('mixed_surfaces.proposal_accept_superseded')
    expect(acceptRefusalKey(failure({ code: 'operation_approval_expired' }))).toBe('mixed_surfaces.proposal_accept_expired')
    expect(acceptRefusalKey(failure({ code: 'operation_conflict', message: 'Stored refusal text' }))).toBe('mixed_surfaces.proposal_accept_failed')
    expect(acceptRefusalKey({ proposal: { id: 'p', status: 'accepted' }, result_type: 'plugin_proposal', result: {} } as unknown as ProposalAcceptOut)).toBeNull()
    const share = (status: string) => ({ proposal: { id: 'p', status }, result_type: 'file_share', result: {} }) as unknown as ProposalAcceptOut
    expect(acceptRefusalKey(share('superseded'))).toBe('mixed_surfaces.file_share.newer_version')
    expect(acceptRefusalKey(share('accepted'))).toBeNull()
  })
})
