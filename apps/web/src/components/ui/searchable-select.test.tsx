import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { SearchableSelect, type SearchableSelectOption } from './searchable-select'

function Harness({ initial = '' }: { initial?: string }) {
  const [value, setValue] = useState(initial)
  return <>
    <SearchableSelect ariaLabel="Project" value={value} onChange={setValue} placeholder="All Projects" searchPlaceholder="Search Projects"
      emptyMessage="No match" clearLabel="Clear Project" options={[
        { value: '', label: 'All Projects' },
        { value: 'p1', label: 'Report', description: 'Home · Can edit', keywords: 'id-1' },
        { value: 'p2', label: 'Report', description: 'Work · Read only', keywords: 'id-2' },
        { value: 'p3', label: 'Garden', description: 'Home · Can edit', keywords: 'id-3' },
      ]} />
    <output data-testid="value">{value}</output>
  </>
}

describe('SearchableSelect', () => {
  it('filters by label, description and keywords, chooses with the keyboard and returns focus to the trigger', async () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Project' })
    expect(trigger).toHaveTextContent('All Projects')
    await userEvent.click(trigger)
    const search = screen.getByRole('combobox', { name: 'Search Projects' })
    expect(search).toHaveFocus()
    await userEvent.type(search, 'work')
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['ReportWork · Read only'])
    await userEvent.clear(search)
    await userEvent.type(search, 'id-3')
    expect(screen.getByRole('option')).toHaveTextContent('Garden')
    await userEvent.clear(search)
    await userEvent.type(search, 'report')
    await userEvent.keyboard('{ArrowDown}')
    expect(search).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1]!.id)
    await userEvent.keyboard('{Enter}')
    expect(screen.getByTestId('value')).toHaveTextContent('p2')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('shows an empty result, closes on Escape without choosing, and clears the value', async () => {
    render(<Harness initial="p3" />)
    const trigger = screen.getByRole('button', { name: 'Project' })
    expect(trigger).toHaveTextContent('Garden')
    await userEvent.click(trigger)
    await userEvent.type(screen.getByRole('combobox'), 'nothing like this')
    expect(screen.getByText('No match')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(screen.getByTestId('value')).toHaveTextContent('p3')
    await userEvent.click(screen.getByRole('button', { name: 'Clear Project' }))
    expect(screen.getByTestId('value')).toBeEmptyDOMElement()
    expect(trigger).toHaveTextContent('All Projects')
    expect(screen.queryByRole('button', { name: 'Clear Project' })).not.toBeInTheDocument()
  })

  const home = { value: 'home', label: 'Report', description: 'Home · Can edit' }
  const work = { value: 'work', label: 'Report', description: 'Work · Read only' }
  /** Options the test replaces while the menu is open, as late Space reads do. */
  function Async({ options, status }: { options: SearchableSelectOption[]; status?: React.ReactNode }) {
    const [value, setValue] = useState('')
    return <>
      <button type="button">Before</button>
      <SearchableSelect ariaLabel="Project" value={value} onChange={setValue} placeholder="All Projects" searchPlaceholder="Search Projects"
        emptyMessage="No match" clearLabel="Clear Project" options={options} status={status} />
      <button type="button">After</button>
      <output data-testid="value">{value}</output>
    </>
  }
  const activeLabel = () => {
    const id = screen.getByRole('combobox').getAttribute('aria-activedescendant')
    return id ? document.getElementById(id)?.textContent : null
  }

  it('keeps the highlighted option when a late response puts another before it, and chooses nothing once it is removed', async () => {
    const { rerender } = render(<Async options={[work]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    await userEvent.type(screen.getByRole('combobox'), 'report')
    expect(activeLabel()).toBe('ReportWork · Read only')
    // Another Space answers later and sorts its same-named Project first: the highlight stays, and Enter chooses it.
    rerender(<Async options={[home, work]} />)
    expect(activeLabel()).toBe('ReportWork · Read only')
    await userEvent.keyboard('{Enter}')
    expect(screen.getByTestId('value')).toHaveTextContent('work')

    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(activeLabel()).toBe('ReportWork · Read only')
    // The highlighted Project is removed (its Space refused): nothing is active and Enter chooses nothing.
    rerender(<Async options={[home]} />)
    expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-activedescendant')
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.getByTestId('value')).toHaveTextContent('work')
    // It comes back (the Space answers again): still nothing is active, so Enter cannot choose it unseen.
    rerender(<Async options={[home, work]} />)
    expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-activedescendant')
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.getByTestId('value')).toHaveTextContent('work')
    // Moving again highlights a shown option.
    await userEvent.keyboard('{ArrowDown}')
    expect(activeLabel()).toBe('ReportHome · Can edit')
    await userEvent.keyboard('{Enter}')
    expect(screen.getByTestId('value')).toHaveTextContent('home')
  })

  it('keeps the chosen option highlighted when it loads after the menu opens', async () => {
    function Chosen({ options }: { options: SearchableSelectOption[] }) {
      const [value, setValue] = useState('work')
      return <SearchableSelect ariaLabel="Project" value={value} onChange={setValue} selectedLabel="Report" placeholder="All Projects"
        searchPlaceholder="Search Projects" emptyMessage="No match" options={options} />
    }
    const { rerender } = render(<Chosen options={[home]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-activedescendant')
    rerender(<Chosen options={[home, work]} />)
    expect(activeLabel()).toBe('ReportWork · Read only')
  })

  it('takes the first option that arrives while the search has no match yet', async () => {
    const { rerender } = render(<Async options={[]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    await userEvent.type(screen.getByRole('combobox'), 'rep')
    expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-activedescendant')
    rerender(<Async options={[work]} />)
    expect(activeLabel()).toBe('ReportWork · Read only')
    rerender(<Async options={[home, work]} />)
    expect(activeLabel()).toBe('ReportWork · Read only')
  })

  it('leaves keys that confirm an input method composition to it', async () => {
    render(<Async options={[home, work]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    const search = screen.getByRole('combobox')
    expect(activeLabel()).toBe('ReportHome · Can edit')
    fireEvent.keyDown(search, { key: 'ArrowDown', isComposing: true })
    fireEvent.keyDown(search, { key: 'ArrowDown', keyCode: 229 })
    expect(activeLabel()).toBe('ReportHome · Can edit')
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(search, { key: 'Escape', keyCode: 229 })
    // Tab is neither cancelled nor wrapped back to the field by the popover's focus scope.
    expect(fireEvent.keyDown(search, { key: 'Tab', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(search, { key: 'Tab', shiftKey: true, keyCode: 229 })).toBe(true)
    expect(search).toHaveFocus()
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.getByTestId('value')).toBeEmptyDOMElement()
    // After the composition the same keys act on the picker again.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(screen.getByTestId('value')).toHaveTextContent('work')
  })

  it('returns focus to the search field when a focused Retry disappears, and Tab leaves from the trigger\'s place', async () => {
    function Retrying() {
      const [failed, setFailed] = useState(true)
      return <Async options={[home]} status={failed && <button type="button" onClick={() => setFailed(false)}>Retry</button>} />
    }
    render(<Retrying />)
    const trigger = screen.getByRole('button', { name: 'Project' })
    await userEvent.click(trigger)
    const search = screen.getByRole('combobox')
    // Tab reaches the menu's Retry; starting it removes the button and the search field takes focus back.
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(search).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(screen.getByTestId('value')).toHaveTextContent('home')
    expect(trigger).toHaveFocus()

    // Tab past the menu's last control continues after the trigger (its clear button); Shift+Tab before it.
    await userEvent.click(trigger)
    await userEvent.tab()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear Project' })).toHaveFocus()
    await userEvent.click(trigger)
    await userEvent.tab({ shift: true })
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus()
    // Clearing keeps focus on the trigger, and the cleared picker's Tab goes on to the next control.
    await userEvent.click(screen.getByRole('button', { name: 'Clear Project' }))
    expect(screen.getByTestId('value')).toBeEmptyDOMElement()
    expect(trigger).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('combobox')).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
  })

  it('keeps focus on the trigger when Tab leaves the menu and no control lies on that side', async () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Project' })
    await userEvent.click(trigger)
    await userEvent.tab()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    await userEvent.tab({ shift: true })
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
})
