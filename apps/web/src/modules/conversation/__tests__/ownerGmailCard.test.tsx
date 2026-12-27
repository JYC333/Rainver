import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
const api = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
vi.mock('../../../api/client', () => ({ proposalsApi: api }))
vi.mock('../../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))
import { ActionPreviewCards } from '../ActionPreviewCard'
import { ConversationScope } from '../ConversationScope'
import type { ChatActionPreview } from '../../../types/api'

// An owner-only Gmail card (here a monitor card) in a Room, the mainline or a chat.
const preview = (extra: Partial<ChatActionPreview> = {}): ChatActionPreview => ({
  action_id: 'source.gmail.monitor.propose', proposal_id: 'card-1', proposal_type: 'gmail_monitor_create', status: 'auto_applied',
  title: 'Gmail monitor', summary: 'Remind me about new mail from the builder.',
  decidable_by_user_id: 'owner', scope: { project_id: 'project-1' }, ...extra,
})
const show = (previews: ChatActionPreview[], viewer: string, onDecision = vi.fn(async () => {})) => {
  render(<MemoryRouter><ConversationScope spaceId="space-1"><ActionPreviewCards previews={previews} viewerUserId={viewer} onDecision={onDecision} /></ConversationScope></MemoryRouter>)
  return onDecision
}
beforeEach(() => { vi.resetAllMocks() })

it('is shown to its owner alone', () => {
  api.get.mockResolvedValue({ id: 'card-1', status: 'accepted', expired: false })
  show([preview()], 'member')
  expect(screen.queryByText('Gmail monitor')).toBeNull()
})

// The generic "continue to next step" starts an Agent follow-up; an owner-only Gmail card's decision is complete on its own.
it('never offers the generic continuation on an owner Gmail card once decided', async () => {
  api.get.mockResolvedValue({ id: 'card-3', status: 'accepted', expired: false })
  const next = show([preview({ proposal_id: 'card-3' })], 'owner')
  expect(await screen.findByText('Gmail monitor')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Continue/ })).toBeNull()
  expect(next).not.toHaveBeenCalled()
})
