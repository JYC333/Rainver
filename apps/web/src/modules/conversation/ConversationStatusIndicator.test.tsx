import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ConversationRowStatus } from './ConversationRowStatus'
import { ConversationStatusIndicator } from './ConversationUnreadDot'

it('keeps an unread conversation spinning until all work ends, then clears once read', () => {
  const { rerender } = render(<ConversationStatusIndicator running unread />)
  expect(screen.getByRole('status', { name: 'Conversation running' })).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Unread conversation' })).not.toBeInTheDocument()
  rerender(<ConversationStatusIndicator running={false} unread />)
  expect(screen.getByRole('status', { name: 'Unread conversation' })).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Conversation running' })).not.toBeInTheDocument()
  rerender(<ConversationStatusIndicator running={false} unread={false} />)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('shows the next saved batch and paused merge review without a running indicator', () => {
  const { rerender } = render(<ConversationRowStatus />)
  expect(screen.queryByText('Merged')).not.toBeInTheDocument()

  rerender(<ConversationRowStatus running integration="unmerged" />)
  expect(screen.getByRole('status', { name: 'Conversation running' })).toBeInTheDocument()
  expect(screen.queryByText('Unmerged changes')).not.toBeInTheDocument()

  rerender(<ConversationRowStatus integration="unmerged" />)
  expect(screen.getByText('Unmerged changes')).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Conversation running' })).not.toBeInTheDocument()

  rerender(<ConversationRowStatus integration="review_required" />)
  expect(screen.getByText('Merge awaiting review')).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Conversation running' })).not.toBeInTheDocument()
})

it('shows one title-line indicator as work moves from running to merge verification to publication', () => {
  const { rerender } = render(<ConversationRowStatus running integration="merged" />)
  expect(screen.getByRole('status', { name: 'Conversation running' })).toBeInTheDocument()
  expect(screen.queryByText('Merged')).not.toBeInTheDocument()

  rerender(<ConversationRowStatus integration="verifying" />)
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(screen.getByText('Verifying')).toBeInTheDocument()

  rerender(<ConversationRowStatus integration="merged" />)
  expect(screen.getByText('Merged')).toBeInTheDocument()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})
