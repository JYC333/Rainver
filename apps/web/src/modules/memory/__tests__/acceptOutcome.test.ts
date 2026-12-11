import { describe, expect, it } from 'vitest'
import { acceptRefusalKey } from '../acceptOutcome'
import { mixedSurfacesEn } from '../../../i18n/mixedSurfaces.en'
import { mixedSurfacesZhCN } from '../../../i18n/mixedSurfaces.zh-CN'
import type { ProposalAcceptOut } from '../../../types/api'

const failure = (error: Record<string, unknown>) =>
  ({ proposal: { id: 'p', status: 'superseded' }, result_type: 'operation_failure', result: { error } }) as unknown as ProposalAcceptOut
const REASONS = ['gmail_share_required', 'gmail_other_project', 'restricted_source', 'conversation_not_eligible', 'linked_write'] as const
const copy = (locale: typeof mixedSurfacesEn | typeof mixedSurfacesZhCN, key: string) =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale)

describe('acceptRefusalKey for a Gmail-derived write refused at approval', () => {
  it.each(REASONS.flatMap(reason => [['task_restricted_context', 'task', reason], ['phd_application_restricted_context', 'application', reason]] as const))(
    '%s / %s / %s selects fixed copy in every locale', (code, kind, reason) => {
      const key = acceptRefusalKey(failure({ code: 'operation_conflict', message: 'stored text', metadata: { code, reason } }))
      expect(key).toBe(`mixed_surfaces.proposal_accept_restricted.${kind}.${reason}`)
      for (const locale of [mixedSurfacesEn, mixedSurfacesZhCN]) expect(typeof copy(locale, key!)).toBe('string')
    })

  it('falls back to the generic failure for any other code, reason or error, so no stored text is ever selected', () => {
    const generic = 'mixed_surfaces.proposal_accept_failed'
    // An unknown reason, a reason outside the fixed codes, or a fixed reason on another error stays generic.
    expect(acceptRefusalKey(failure({ code: 'operation_conflict', metadata: { code: 'task_restricted_context', reason: 'owner@gmail.example' } }))).toBe(generic)
    expect(acceptRefusalKey(failure({ code: 'operation_conflict', metadata: { code: 'other_context', reason: 'restricted_source' } }))).toBe(generic)
    expect(acceptRefusalKey(failure({ code: 'operation_conflict', metadata: { code: 'toString', reason: 'restricted_source' } }))).toBe(generic)
    expect(acceptRefusalKey(failure({ code: 'operation_invalid_input', metadata: { code: 'task_restricted_context', reason: 'restricted_source' } }))).toBe(generic)
    expect(acceptRefusalKey(failure({ code: 'operation_conflict', message: 'Stored refusal text' }))).toBe(generic)
    expect(acceptRefusalKey(failure({ code: 'operation_approval_superseded', metadata: { code: 'task_restricted_context', reason: 'restricted_source' } })))
      .toBe('mixed_surfaces.proposal_accept_superseded')
    expect(acceptRefusalKey({ proposal: { id: 'p', status: 'accepted' }, result_type: 'plugin_proposal', result: {} } as unknown as ProposalAcceptOut)).toBeNull()
  })
})
