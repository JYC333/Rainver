import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import i18n from '../../i18n'
import { work, workRun } from './fixtures.test-support'
import { WorkSummaryList } from './WorkSummaryList'
import { workHref, workTitle } from './workLinks'

afterEach(async () => { await i18n.changeLanguage('en') })
const decision = { kind: 'run_decision' as const, run_id: 'held', responsible: { kind: 'user' as const, id: 'user', display_name: 'Ada' } }

it('lists each work once with its state, what it needs and where it lives', () => {
  const open = vi.fn()
  const { container } = render(<WorkSummaryList empty="Nothing" onOpen={open} spaceName={() => 'Team'} items={[
    work({ work_key: 'a', title: 'Ship it', project_name: 'Launch', group: 'needs_you', reasons: [decision], visible_run_count: 12,
      runs: [workRun({ run_id: 'held' }), workRun({ run_id: 'retry', retry_superseded: true })], operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }] }),
    work({ work_key: 'b', title: 'Agent work', group: 'working', activity: 'executing', runs: [workRun({ run_id: 'lone', agent_name: 'Builder' })] }),
  ]} />)
  const rows = screen.getAllByRole('button')
  expect(rows).toHaveLength(2)
  expect(rows[0]).toHaveTextContent(/Ship it.*Needs action.*Team · Launch.*Your decision is needed/)
  expect(rows[1]).toHaveTextContent(/Work by Builder/)
  expect(within(rows[1]!).getByRole('status', { name: 'Conversation running' })).toBeInTheDocument()
  expect(container.textContent).not.toMatch(/\bRuns?\b|held|lone|retry|12/)
  fireEvent.click(rows[0]!)
  expect(open).toHaveBeenLastCalledWith('space-b', '/tasks/task-1')
})
it('reads in Chinese without execution wording', async () => {
  await i18n.changeLanguage('zh-CN')
  const { container } = render(<WorkSummaryList empty="" onOpen={vi.fn()} items={[work({ title: '发布', group: 'needs_you', reasons: [decision] })]} />)
  expect(container.textContent).not.toMatch(/Run|运行|agent_work|run-b/)
})
it('names unnamed work by its Agent and prefers the Task, then the conversation, as its place', () => {
  const t = (key: string, values?: Record<string, unknown>) => `${key}:${values?.agent ?? ''}`
  expect(workTitle(work({ title: '', runs: [workRun()] }), t)).toBe('work_ui.untitled_plain:')
  const session = { kind: 'open_session' as const, space_id: 'space-b', session_id: 's', room_id: null, agent_id: 'a' }
  expect(workHref(work({ operations: [session, { kind: 'open_task', space_id: 'space-b', task_id: 't' }] }))).toBe('/tasks/t')
  expect(workHref(work({ operations: [session] }))).toBe('/agents/a/chat?session=s')
  expect(workHref(work({ operations: [session], access_level: 'summary' }))).toBe('/runs/run-b')
})
