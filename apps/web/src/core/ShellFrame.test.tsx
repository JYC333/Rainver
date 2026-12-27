import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { ShellFrame, useNoteOpen } from './ShellFrame'

function Note({ open = true }: { open?: boolean }) {
  useNoteOpen(open)
  return null
}
const shell = (notes: React.ReactNode, path = '/') => <MemoryRouter initialEntries={[path]}><ShellFrame>{notes}</ShellFrame></MemoryRouter>
const says = (container: HTMLElement, mark: string) => container.querySelector(`[${mark}]`) !== null

describe('ShellFrame', () => {
  it('says that a note is open until the last page with one closes it or leaves', () => {
    const { container, rerender } = render(shell(null))
    expect(says(container, 'data-note-open')).toBe(false)
    rerender(shell([<Note key="a" />]))
    expect(says(container, 'data-note-open')).toBe(true)
    rerender(shell([<Note key="a" />, <Note key="b" />]))
    expect(says(container, 'data-note-open')).toBe(true)
    rerender(shell([<Note key="b" />]))
    expect(says(container, 'data-note-open')).toBe(true)
    rerender(shell([<Note key="b" open={false} />]))
    expect(says(container, 'data-note-open')).toBe(false)
    rerender(shell([<Note key="b" />]))
    expect(says(container, 'data-note-open')).toBe(true)
    rerender(shell(null))
    expect(says(container, 'data-note-open')).toBe(false)
  })

  it('says whether the page is inside a Project, and lets a note page stand outside a Shell', () => {
    expect(says(render(shell(null, '/spaces/s/projects/p/notes')).container, 'data-inside-project')).toBe(true)
    expect(says(render(shell(null, '/spaces/s/projects')).container, 'data-inside-project')).toBe(false)
    expect(() => render(<Note />)).not.toThrow()
  })
})
