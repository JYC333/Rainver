import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NotesTreePane } from '../NotesTreePane'

let frameWidth = 1400
beforeEach(() => {
  frameWidth = 1400
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => frameWidth)
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const show = () => {
  const view = render(<div><NotesTreePane hidden={false}>tree</NotesTreePane></div>)
  return { ...view, handle: screen.getByRole('separator', { name: 'Resize the notes tree' }) }
}
const width = () => screen.getByLabelText('Notes organization').style.width

it('starts at 280px, stays within 200–480px and restores the default by double-click or Enter', () => {
  const { handle } = show()
  expect(width()).toBe('280px')
  fireEvent.keyDown(handle, { key: 'ArrowRight' })
  expect(width()).toBe('296px')
  fireEvent.keyDown(handle, { key: 'End' })
  expect(width()).toBe('480px')
  fireEvent.keyDown(handle, { key: 'Home' })
  expect(width()).toBe('200px')
  fireEvent.doubleClick(handle)
  expect(width()).toBe('280px')
  fireEvent.keyDown(handle, { key: 'End' })
  fireEvent.keyDown(handle, { key: 'Enter' })
  expect(width()).toBe('280px')
  expect(localStorage.getItem('rainver:notes-tree-width')).toBeNull()
})

it('remembers the width, shrinks it for the open note and gives it back when there is room', () => {
  const first = show()
  fireEvent.keyDown(first.handle, { key: 'End' })
  first.unmount()
  frameWidth = 820
  const narrow = show()
  expect(width()).toBe('340px')
  expect(narrow.handle).toHaveAttribute('aria-valuemax', '340')
  narrow.unmount()
  frameWidth = 1400
  show()
  expect(width()).toBe('480px')
})

it('ignores a stored value that is not a width', () => {
  localStorage.setItem('rainver:notes-tree-width', '{"broken"')
  show()
  expect(width()).toBe('280px')
})
