import { render, screen } from '@testing-library/react'
import { CONVERSATION_ACTIVITY_VALUES } from '@rainver/protocol'
import { expect, it } from 'vitest'
import { NeedsActionBadge, presentStatus, StatusIndicator } from './ConversationStatus'
import type { StatusFacts } from '../agent_work/conversationFacts'

const idle: StatusFacts = { activity: null, needsYou: false, unread: false }
function Row({ facts }: { facts: StatusFacts }) { return <><NeedsActionBadge facts={facts} /><StatusIndicator facts={facts} /></> }
const running = () => screen.queryByRole('status', { name: 'Conversation running' })

it.each(CONVERSATION_ACTIVITY_VALUES)('shows one activity mark and no unread while an Agent is %s', activity => {
  render(<Row facts={{ ...idle, activity, unread: true }} />)
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(screen.getByRole('status')).toHaveAttribute('data-activity', activity)
  expect(screen.queryByRole('status', { name: 'Unread conversation' })).not.toBeInTheDocument()
})

it('shows unread once all work has ended, and nothing once read', () => {
  const { rerender } = render(<Row facts={{ ...idle, unread: true }} />)
  expect(screen.getByRole('status', { name: 'Unread conversation' })).toBeInTheDocument()
  rerender(<Row facts={idle} />)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('keeps what the person owes beside activity or unread', () => {
  const { rerender } = render(<Row facts={{ activity: 'executing', needsYou: true, unread: true }} />)
  expect(screen.getByText('Needs action')).toBeInTheDocument()
  expect(running()).toBeInTheDocument()
  rerender(<Row facts={{ activity: null, needsYou: true, unread: true }} />)
  expect(screen.getByText('Needs action')).toBeInTheDocument()
  expect(screen.getByRole('status', { name: 'Unread conversation' })).toBeInTheDocument()
})

it('hides a settled merge result while something is going on, and never the merge in progress', () => {
  const { rerender } = render(<Row facts={{ ...idle, activity: 'executing', integration: 'merged' }} />)
  expect(running()).toBeInTheDocument()
  expect(screen.queryByText('Merged')).not.toBeInTheDocument()
  rerender(<Row facts={{ ...idle, activity: 'merging', unread: true, integration: 'verifying' }} />)
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(screen.getByText('Verifying')).toBeInTheDocument()
  rerender(<Row facts={{ ...idle, integration: 'merged' }} />)
  expect(screen.getByText('Merged')).toBeInTheDocument()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  // Unread is real, so a settled result does not hide it.
  expect(presentStatus({ ...idle, unread: true, integration: 'merged' })).toMatchObject({ unread: true, integration: 'merged' })
})
