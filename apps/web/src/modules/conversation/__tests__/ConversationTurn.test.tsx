import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { RunTurn, ToolCallTurnPart, TurnPart } from '../../../types/api'
import { ConversationTurn } from '../ConversationTurn'
import { settledTurn } from '../settledTurn'

// `SpaceLink` resolves a logical path against the active Space; the turn's
// links are in-space destinations, so the context has to exist.
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', preferredSpaceId: 'space-1', userId: 'user-1' }),
}))

function turn(state: RunTurn['state'], parts: TurnPart[], blockedOn: RunTurn['blocked_on'] = null): RunTurn {
  return {
    schema_version: 'run_turn.v1',
    run_id: 'run-1',
    state,
    source: 'run_events',
    parts,
    blocked_on: blockedOn,
    cursor: parts.length,
    updated_at: null,
  }
}

const tool = (index: number, name: string, status: 'running' | 'succeeded' | 'failed'): ToolCallTurnPart =>
  ({ type: 'tool_call', index, call_id: `c${index}`, name, kind: null, status, input: null, output: null })

function show(node: React.ReactElement) {
  return render(<MemoryRouter>{node}</MemoryRouter>)
}

describe('ConversationTurn states', () => {
  it('folds progress after completion and keeps it available after saved-message readback', () => {
    const parts: TurnPart[] = [
      { type: 'text', index: 0, text: 'I will inspect the code.' },
      tool(1, 'read', 'succeeded'),
      { type: 'text', index: 2, text: 'The change is ready; checking tests.' },
      tool(3, 'test', 'succeeded'),
      { type: 'text', index: 4, text: 'Fixed. All checks passed.' },
    ]
    const live = { ...turn('working', parts), source: 'host_thread_events' as const }
    const { rerender } = show(<ConversationTurn turn={live} />)
    expect(screen.getByText('I will inspect the code.')).toBeInTheDocument()
    const saved = settledTurn(live, 'done', parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(''))!
    rerender(<MemoryRouter><ConversationTurn turn={saved} /></MemoryRouter>)
    expect(screen.queryByText('I will inspect the code.')).not.toBeInTheDocument()
    expect(screen.queryByText('The change is ready; checking tests.')).not.toBeInTheDocument()
    expect(screen.getByText('Fixed. All checks passed.')).toBeInTheDocument()
    const disclosure = screen.getByRole('button', { name: 'show work (4 steps)' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(disclosure)
    expect(screen.getByText('I will inspect the code.')).toBeInTheDocument()
    expect(screen.getByText('The change is ready; checking tests.')).toBeInTheDocument()
    expect(screen.getAllByText('Fixed. All checks passed.')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'hide work' }))
    expect(screen.queryByText('I will inspect the code.')).not.toBeInTheDocument()
  })

  it('keeps live prose visible and tool details collapsed, then folds history even after opening a tool', () => {
    const parts: TurnPart[] = [
      { type: 'text', index: 0, text: 'Inspecting the code.' },
      { ...tool(1, 'read_file', 'succeeded'), output: 'File contents.' },
      { type: 'text', index: 2, text: 'Checking the result.' },
      { ...tool(3, 'run_checks', 'running'), output: 'Check output.' },
    ]
    const live = { ...turn('working', parts), source: 'host_thread_events' as const }
    const { rerender } = show(<ConversationTurn turn={live} />)
    expect(screen.getByText('Inspecting the code.')).toBeInTheDocument()
    expect(screen.getByText('Checking the result.')).toBeInTheDocument()
    expect(screen.queryByText('File contents.')).not.toBeInTheDocument()
    expect(screen.queryByText('Check output.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /read_file/ }))
    expect(screen.getByText('File contents.')).toBeInTheDocument()
    expect(screen.getByText('Inspecting the code.')).toBeInTheDocument()
    const saved = settledTurn({ ...live, parts: [...parts,
      { type: 'text', index: 4, text: 'Final conclusion.' },
    ] }, 'done', 'Final conclusion.')!
    rerender(<MemoryRouter><ConversationTurn turn={saved} /></MemoryRouter>)
    expect(screen.getByText('Final conclusion.')).toBeInTheDocument()
    expect(screen.queryByText('Inspecting the code.')).not.toBeInTheDocument()
    expect(screen.queryByText('Checking the result.')).not.toBeInTheDocument()
    expect(screen.queryByText('File contents.')).not.toBeInTheDocument()
    expect(screen.queryByText('read_file')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /show work/ }))
    expect(screen.getByText('Inspecting the code.')).toBeInTheDocument()
    expect(screen.getByText('Checking the result.')).toBeInTheDocument()
    expect(screen.getByText('File contents.')).toBeInTheDocument()
  })

  it('never hides the only remaining prose or guesses boundaries in a legacy combined reply', () => {
    const reply = 'Checking the code. Fixed. Tests passed.'
    show(<ConversationTurn turn={turn('done', [
      { type: 'text', index: 0, text: reply },
      tool(1, 'test', 'succeeded'),
    ])} />)
    expect(screen.getByText(reply)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toBeInTheDocument()
  })

  it('keeps progress visible when the turn fails or waits for a decision', () => {
    const parts: TurnPart[] = [
      { type: 'text', index: 0, text: 'Checking access.' },
      tool(1, 'write', 'failed'),
      { type: 'text', index: 2, text: 'Need authorization.' },
    ]
    const { rerender } = show(<ConversationTurn turn={turn('failed', parts)} />)
    expect(screen.getByText('Checking access.')).toBeInTheDocument()
    expect(screen.getByText('Need authorization.')).toBeInTheDocument()
    rerender(<MemoryRouter><ConversationTurn turn={turn('blocked', parts, 'authorization')} /></MemoryRouter>)
    expect(screen.getByText('Checking access.')).toBeInTheDocument()
    expect(screen.getByText('approval needed')).toBeInTheDocument()
  })

  it('separates failed status and exit code from ordinary command output', () => {
    const { container } = show(<ConversationTurn turn={turn('failed', [{
      ...tool(0, 'exec_command', 'failed'),
      output: JSON.stringify({ formatted_output: '[WARN] engine mismatch\nfile.ts', exit_code: '1', truncated: true }),
    }])} />)
    fireEvent.click(screen.getByText('exec_command'))
    expect(screen.getByText('Exit code: 1')).toBeInTheDocument()
    expect(screen.getByText(/Output is incomplete/)).toBeInTheDocument()
    expect(container.textContent).toContain('[WARN] engine mismatch')
    expect(container.textContent).not.toContain('formatted_output')
    const output = container.querySelector('pre')
    expect(output?.closest('.text-destructive')).toBeNull()
  })

  it('shows a nonzero command result neutrally without changing the working turn into a failure', () => {
    show(<ConversationTurn turn={turn('working', [{
      ...tool(0, 'exec_command', 'failed'),
      output: JSON.stringify({ formatted_output: '', exit_code: 1 }),
    }])} />)
    expect(screen.getByText('Command returned')).toBeInTheDocument()
    expect(screen.queryByText('Exit code: 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Error')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('exec_command'))
    expect(screen.getByText('Exit code: 1')).toBeInTheDocument()
    expect(screen.getByText(/can mean no matches/)).toBeInTheDocument()
    expect(screen.queryByText(/The tool reported failure/)).not.toBeInTheDocument()
  })

  it('keeps a tool failure without a process exit code visible as an error', () => {
    show(<ConversationTurn turn={turn('working', [{ ...tool(0, 'read', 'failed'), output: 'Permission denied' }])} />)
    expect(screen.getByText('Tool failed')).toBeInTheDocument()
    fireEvent.click(screen.getByText('read'))
    expect(screen.getByText(/The tool reported failure/)).toBeInTheDocument()
  })

  it('explains empty output with a nonzero exit code', () => {
    show(<ConversationTurn turn={turn('failed', [{ ...tool(0, 'exec_command', 'failed'), output: '{"formatted_output":"","exit_code":1}' }])} />)
    fireEvent.click(screen.getByText('exec_command'))
    expect(screen.getByText('Exit code: 1')).toBeInTheDocument()
    expect(screen.getByText('No output was reported.')).toBeInTheDocument()
  })

  it('marks previously truncated summaries as incomplete without inventing an exit code', () => {
    show(<ConversationTurn turn={turn('failed', [{ ...tool(0, 'exec_command', 'failed'), output: '{"formatted_output":"[WARN]…' }])} />)
    fireEvent.click(screen.getByText('exec_command'))
    expect(screen.getByText(/Output is incomplete/)).toBeInTheDocument()
    expect(screen.queryByText(/Exit code:/)).not.toBeInTheDocument()
  })
  it('working: retains completed tools alongside the live text', () => {
    show(<ConversationTurn turn={turn('working', [
      tool(0, 'search', 'succeeded'),
      { type: 'text', index: 1, text: 'Looking at the results.' },
    ])} />)
    expect(screen.queryByText(/tool call completed/)).not.toBeInTheDocument()
    expect(screen.getByText('search')).toBeInTheDocument()
    expect(screen.getByText('Looking at the results.')).toBeInTheDocument()
    expect(screen.queryByText(/show work/)).not.toBeInTheDocument()
  })

  it('renders messages and completed tools in order while keeping reasoning private', () => {
    const { container } = show(<ConversationTurn turn={turn('working', [
      { type: 'text', index: 0, text: 'I will inspect.' },
      tool(1, 'read', 'succeeded'),
      { type: 'reasoning', index: 2, text: 'Checking details.' },
      { type: 'text', index: 3, text: 'Done.' },
    ])} />)
    const text = container.textContent ?? ''
    expect(text.indexOf('I will inspect.')).toBeLessThan(text.indexOf('Done.'))
    expect(screen.getByText('read')).toBeInTheDocument()
    expect(screen.queryByText(/Thought for/)).not.toBeInTheDocument()
    expect(screen.queryByText('Checking details.')).not.toBeInTheDocument()
  })

  it('working: summarizes the group and expands the consecutive activity in order', () => {
    show(<ConversationTurn turn={turn('working', [
      tool(0, 'inquiry.list_threads', 'succeeded'),
      tool(1, 'task.create', 'succeeded'),
      tool(2, 'task.complete', 'succeeded'),
      tool(3, 'search', 'running'),
      tool(4, 'write', 'failed'),
    ])} />)
    expect(screen.queryByText(/tool calls completed/)).not.toBeInTheDocument()
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    const summary = screen.getByRole('button', { name: /Tools.*1 failed.*1 running.*3 completed/ })
    expect(screen.queryByText('task.create')).not.toBeInTheDocument()
    fireEvent.click(summary)
    expect(screen.getByText('write')).toBeInTheDocument()
    expect(screen.getByText('search')).toBeInTheDocument()
    expect(screen.getByText('task.create')).toBeInTheDocument()
  })

  it('keeps completed tools in the protocol chronology', () => {
    show(<ConversationTurn turn={turn('working', [
      tool(0, 'first', 'succeeded'),
      { type: 'text', index: 1, text: 'Between calls.' },
      tool(2, 'second', 'succeeded'),
    ])} />)
    expect(screen.getByText('Between calls.')).toBeInTheDocument()
    expect(screen.getByText('first')).toBeInTheDocument()
    expect(screen.getByText('second')).toBeInTheDocument()
  })

  it('reports a mixed group even if its last tool succeeded, and distinguishes recovery and cancellation', () => {
    show(<ConversationTurn turn={turn('done', [
      tool(0, 'read', 'failed'),
      { ...tool(1, 'stop', 'failed'), details: { cancelled: true } },
      { ...tool(2, 'run command', 'failed'), details: { exit_code: 1 } },
      tool(3, 'unreported', 'running'),
      { ...tool(4, 'retry', 'failed'), recovered: true },
      tool(5, 'read', 'succeeded'),
      { type: 'text', index: 6, text: 'Done.' },
    ])} />)
    fireEvent.click(screen.getByRole('button', { name: /show work/ }))
    const summary = screen.getByRole('button', { name: /1 failed/ })
    for (const outcome of ['1 cancelled', '1 with exit codes', '1 unreported', '1 recovered', '1 completed']) {
      expect(summary).toHaveTextContent(outcome)
    }
    fireEvent.click(summary)
    expect(screen.getByText('Recovered')).toBeInTheDocument()
    expect(screen.getByText('Result not reported')).toBeInTheDocument()
  })

  it('shows only the current retry wait, without a diagnostics log', () => {
    show(<ConversationTurn turn={turn('working', [
      { type: 'diagnostic', index: 0, level: 'info', error_code: 'runtime_retry_waiting', text: '2026-12-11T10:00:00Z' },
      { type: 'diagnostic', index: 1, level: 'info', error_code: 'runtime_retry_finished', text: '' },
      { type: 'diagnostic', index: 2, level: 'info', error_code: 'runtime_retry_waiting', text: '2026-12-11T11:00:00Z' },
    ])} />)
    expect(screen.getAllByText(/The runtime is waiting to retry/)).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /diagnostic/i })).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/runtime_retry/)
  })

  it('done: the reply stays prominent and completed tools remain in the work disclosure', () => {
    show(<ConversationTurn turn={turn('done', [
      tool(0, 'search', 'succeeded'),
      tool(1, 'read', 'succeeded'),
      { type: 'text', index: 2, text: 'Found three.' },
    ])} />)
    expect(screen.getByText('Found three.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /show work/ })).toBeInTheDocument()
    expect(screen.queryByText('search')).not.toBeInTheDocument()
    expect(screen.queryByText('read')).not.toBeInTheDocument()
    expect(screen.queryByText('Parameters')).not.toBeInTheDocument()
  })

  it('done: keeps a non-sensitive plan available behind the work disclosure', () => {
    show(<ConversationTurn turn={turn('done', [
      { type: 'plan', index: 0, entries: [{ content: 'Check the schema', status: 'completed', priority: null }] },
      { type: 'text', index: 1, text: 'Done.' },
    ])} />)
    fireEvent.click(screen.getByText('show work (1 step)'))
    expect(screen.getByText('Plan')).toBeInTheDocument()
    expect(screen.getByText('Check the schema')).toBeInTheDocument()
  })

  it('failed: the bubble carries the failure, and the steps stay open', () => {
    show(<ConversationTurn turn={turn('failed', [
      tool(0, 'inspect', 'succeeded'),
      { ...tool(1, 'write', 'failed'), output: 'Upstream refused.' },
      { type: 'diagnostic', index: 2, level: 'error', text: 'Upstream refused.', error_code: 'provider_unavailable' },
    ])} />)
    // The raw error stays in the record; the person is told what to do.
    expect(screen.queryByText('Upstream refused.')).not.toBeInTheDocument()
    expect(screen.getByText(/This request did not finish/)).toBeInTheDocument()
    expect(screen.queryByText(/tool call completed/)).not.toBeInTheDocument()
    expect(screen.queryByText('inspect')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Tools.*1 failed/ })).toBeInTheDocument()
    expect(screen.queryByText(/show work/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Tools.*1 failed/ }))
    expect(screen.getByText('inspect')).toBeInTheDocument()
    fireEvent.click(screen.getByText('write'))
    expect(screen.getAllByText('Upstream refused.')).toHaveLength(1)
    expect(screen.queryByText('null')).not.toBeInTheDocument()
  })

  it.each([
    ['runtime_nonzero_exit', 'ACP agent exited: host_disconnected', /lost its connection/],
    ['runtime_nonzero_exit', 'exit status 1', /did not finish/],
    ['runtime_auth_required', 'OAuth token expired', /sign in again/],
    ['subscription_quota_exhausted', 'HTTP 429', /usage limit/],
    ['verification_failed', 'npm test exited 1', /checks did not pass/],
    ['route_no_candidate', 'no eligible profile', /selected model or options/],
    ['execution_host_unavailable', 'resolved none', /lost its connection/],
    ['gmail_digest_not_delivered', 'not delivered', /Connectors → Gmail/],
    ['a_code_added_later', 'stack trace', /did not finish/],
  ])('words a %s failure for a person and never shows its code or text (%s)', (code, text, said) => {
    const { container } = show(<ConversationTurn turn={turn('failed', [
      { type: 'text', index: 0, text: 'Half of the report.' },
      { type: 'diagnostic', index: 1, level: 'error', text, error_code: code },
      { type: 'diagnostic', index: 2, level: 'error', text, error_code: code },
    ])} />)
    expect(screen.getAllByText(said)).toHaveLength(1)
    expect(screen.getByText('Half of the report.')).toBeInTheDocument()
    expect(container.textContent).not.toContain(text)
    expect(container.textContent).not.toContain(code)
  })

  it('does not mistake the Agent quoting a Host token for a lost Host', () => {
    show(<ConversationTurn turn={turn('done', [{ type: 'text', index: 0, text: 'The log says host_disconnected.' }])} />)
    expect(screen.getByText('The log says host_disconnected.')).toBeInTheDocument()
    expect(screen.queryByText(/lost its connection/)).not.toBeInTheDocument()
  })

  it('keeps what a retry got past silent, and a retried publication out of the conversation', () => {
    const parts: TurnPart[] = [
      { type: 'diagnostic', index: 0, level: 'error', text: 'exit 1', error_code: 'runtime_nonzero_exit' },
      { type: 'diagnostic', index: 1, level: 'warning', text: 'Publishing this reply failed (attempt 1 of 5); it will be retried.', error_code: 'chat_finalization_failed' },
    ]
    const working = show(<ConversationTurn turn={turn('working', parts)} />)
    expect(screen.queryByText(/did not finish|Publishing/)).not.toBeInTheDocument()
    working.unmount()
    show(<ConversationTurn turn={turn('done', [...parts, { type: 'text', index: 2, text: 'Done.' }])} />)
    expect(screen.queryByText(/did not finish|Publishing/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('show work (1 step)'))
    expect(screen.getByText(/did not finish/)).toBeInTheDocument()
    expect(screen.queryByText(/Publishing/)).not.toBeInTheDocument()
  })

  it('blocked: says what it is waiting for; its surface shows the controls', () => {
    show(<ConversationTurn
      turn={turn('blocked', [tool(0, 'write_file', 'succeeded')], 'authorization')}
    />)
    expect(screen.getByText('approval needed')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('write_file')).toBeInTheDocument()
    expect(screen.queryByText(/tool call completed/)).not.toBeInTheDocument()
  })

  it('blocked on a supervisor decision reads differently from an approval', () => {
    show(<ConversationTurn turn={turn('blocked', [], 'run_decision')} />)
    expect(screen.getByText('waiting for a decision')).toBeInTheDocument()
  })

  it('blocked on the workspace says so and sends nobody anywhere', () => {
    show(<ConversationTurn turn={turn('blocked', [], 'workspace')} />)
    expect(screen.getByText(/waiting for the directory/)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows reported failed-tool summaries without JSON quoting', () => {
    const reported: TurnPart = {
      type: 'tool_call', index: 0, call_id: 'c0', name: 'read', kind: null,
      status: 'failed', input: 'path=/a.ts, limit=100', output: '42 lines',
    }
    const { container } = show(
      <ConversationTurn turn={turn('failed', [reported, { type: 'text', index: 1, text: 'Could not read.' }])} />)
    // A failed tool call's detail is expandable. Open it.
    fireEvent.click(screen.getByText('read'))
    // Shown as the runtime summarised it. Serialising a summary as JSON would
    // wrap it in quotes and escape it.
    expect([...container.querySelectorAll('pre')].map(text => text.textContent)).toEqual(['path=/a.ts, limit=100', '42 lines'])
  })

  it('shows each step exactly the text that was reported for it, and never runs it', () => {
    const step = (index: number, input: string, output: string): TurnPart => ({ ...tool(index, `step ${index}`, 'succeeded'), kind: 'execute', input, output })
    // Two results of one shape: the same length and the same ends, another id in between.
    const pad = 'x'.repeat(200)
    const first = step(0, 'cat a', `${pad}\nid: 11111111\n${pad}`), second = step(1, 'cat b', `${pad}\nid: 22222222\n${pad}`)
    const spaced = step(2, '  if x:\n\tpass', `\n  two  spaces\n\n\n\ttab\r\n${'wide '.repeat(2000)}\n`)
    const markup = step(3, '<script>window.ran = true</script>', '<img src=x onerror="window.ran = true"> &amp; **bold** \u001b[31mred')
    const { container } = show(<ConversationTurn turn={turn('failed', [first, second, spaced, markup])} />)
    const texts = () => [...container.querySelectorAll('pre')].map(text => text.textContent)
    fireEvent.click(screen.getByText('Tools'))
    expect(texts()).toEqual([])
    for (const part of [first, second, spaced, markup]) fireEvent.click(screen.getByText((part as ToolCallTurnPart).name))
    expect(texts()).toEqual([first, second, spaced, markup].flatMap(part => [(part as ToolCallTurnPart).input, (part as ToolCallTurnPart).output]))
    expect(container.querySelector('pre code *')).toBeNull()
  })

  it('follows an open step as its output arrives', () => {
    const at = (state: RunTurn['state'], more: Partial<ToolCallTurnPart>) => <MemoryRouter><ConversationTurn turn={turn(state, [{ ...tool(0, 'build', 'running'), input: 'make', ...more }])} /></MemoryRouter>
    const { container, rerender } = render(at('working', {}))
    const texts = () => [...container.querySelectorAll('pre')].map(text => text.textContent)
    fireEvent.click(screen.getByText('build'))
    expect(texts()).toEqual(['make'])
    rerender(at('working', { output: 'one\n' }))
    expect(texts()).toEqual(['make', 'one\n'])
    rerender(at('failed', { output: 'one\ntwo…', status: 'failed' }))
    expect(texts()).toEqual(['make', 'one\ntwo…'])
    expect(screen.getByText(/Output is incomplete/)).toBeInTheDocument()
    expect(screen.getByText('Tool failed')).toBeInTheDocument()
  })

  it('does not append run navigation to a completed conversation turn', () => {
    show(<ConversationTurn turn={turn('done', [{ type: 'text', index: 0, text: 'Done.' }])} />)
    expect(screen.queryByRole('link', { name: /Open run/i })).not.toBeInTheDocument()
  })
})

it('shows only the final reply when buffered progress has no intervening tool',()=>{
 const parts:TurnPart[]=[tool(0,'read','succeeded'),{type:'text',index:1,text:'Checking the first file.'},{type:'text',index:2,text:'Checking the second file.'},{type:'text',index:3,text:'Only the final answer.'}];
 const saved=settledTurn({...turn('working',parts),source:'host_thread_events'},'done','Only the final answer.')!;
 show(<ConversationTurn turn={saved}/>);
 expect(screen.getByText('Only the final answer.')).toBeInTheDocument();
 expect(screen.queryByText('Checking the first file.')).not.toBeInTheDocument();
 expect(screen.queryByText('Checking the second file.')).not.toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:/show work/i}));
 expect(screen.getByText('Checking the first file.')).toBeInTheDocument();
 expect(screen.getByText('Checking the second file.')).toBeInTheDocument();
});
