import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { DatePicker } from './date-picker'
import { Dialog, DialogContent, DialogTitle } from './dialog'

it('moves date focus across months and restores trigger focus on Escape and selection', () => {
  const onChange = vi.fn()
  render(<DatePicker value="2026-11-30" ariaLabel="Start date" onChange={onChange} />)
  const trigger = screen.getByRole('button', { name: 'Start date' })
  fireEvent.click(trigger)
  const selected = screen.getByRole('button', { pressed: true })
  expect(selected).toHaveFocus()
  fireEvent.keyDown(selected, { key: 'ArrowRight' })
  const next = screen.getByRole('button', { name: /December 1, 2026/ })
  expect(next).toHaveFocus()
  fireEvent.keyDown(next, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
  expect(onChange).not.toHaveBeenCalled()

  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { pressed: true }))
  expect(onChange).toHaveBeenCalledWith('2026-11-30')
  expect(trigger).toHaveFocus()
})

// A body-level portal sits outside a modal Dialog's focus trap and pointer
// scope, so only callers outside modals (Agent Work) opt into it.
it('keeps the inline calendar inside a modal Dialog and its focus scope', () => {
  const onOpenChange = vi.fn()
  render(<Dialog open onOpenChange={onOpenChange}>
    <DialogContent><DialogTitle>Setup</DialogTitle><DatePicker value="2026-11-30" ariaLabel="History from" onChange={() => undefined} /></DialogContent>
  </Dialog>)
  const trigger = screen.getByRole('button', { name: 'History from' })
  fireEvent.click(trigger)
  const calendar = screen.getByRole('dialog', { name: 'History from' })
  expect(screen.getByRole('dialog', { name: 'Setup' })).toContainElement(calendar)
  expect(screen.getByRole('button', { pressed: true })).toHaveFocus()
  fireEvent.keyDown(screen.getByRole('button', { pressed: true }), { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'History from' })).not.toBeInTheDocument()
  // Escape closes only the calendar, not the surrounding Dialog.
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(trigger).toHaveFocus()
})

it('closes the inline calendar when focus leaves the control and keeps the new focus', () => {
  render(<><DatePicker value="2026-11-30" ariaLabel="History from" onChange={() => undefined} /><input aria-label="Next field" /></>)
  fireEvent.click(screen.getByRole('button', { name: 'History from' }))
  const selected = screen.getByRole('button', { pressed: true })
  // Moving within the calendar keeps it open.
  const next = screen.getByRole('button', { name: 'Next month' })
  fireEvent.blur(selected, { relatedTarget: next })
  expect(screen.getByRole('dialog', { name: 'History from' })).toBeInTheDocument()
  const field = screen.getByRole('textbox', { name: 'Next field' })
  field.focus()
  fireEvent.blur(selected, { relatedTarget: field })
  expect(screen.queryByRole('dialog', { name: 'History from' })).not.toBeInTheDocument()
  expect(field).toHaveFocus()
})
