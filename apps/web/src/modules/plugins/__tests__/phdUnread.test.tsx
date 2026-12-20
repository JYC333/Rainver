import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import i18n from '@/i18n'
import { Unread, useReminders } from '../../../../../../plugins/official/phd_application/web/src/workActions'
import { WorkList, WorkRow } from '../../projects/overview/WorkList'
import type { Ctx, UI } from '../../../../../../plugins/official/phd_application/web/src/viewKit'

function Reminders({ ctx }: { ctx: Ctx }) {
  return <Unread ctx={ctx} records={[]} tasks={[]} editing={false} start={() => {}} reminders={useReminders(ctx, 0)} />
}

it.each([
  ['en', 'Pending application checks were cancelled. Review the applications manually.', 'New opportunities'],
  ['zh-CN', '待执行的申请核查已取消，请人工复核相关申请。', '发现新机会'],
])('distinguishes cancelled checks from new opportunities in unread reminders (%s)', async (locale, cancelled, matches) => {
  const common = { at: '2026-12-01T12:00:00Z', application: null, task: null, markRead: async () => {} }
  const ui: Partial<UI> = {
    loadReminders: async () => [
      { ...common, id: 'cancelled', title: 'Pending application checks cancelled', search: '?view=search' },
      { ...common, id: 'matches', title: 'New PhD opportunities (1)', search: '?batch=one' },
    ],
    t: key => i18n.t(key, { lng: locale }),
    formatInstant: at => at,
    Button: ({ children }) => <button>{children}</button>,
    WorkList, WorkRow,
    EntryLink: ({ entry, search, children }) => <a href={entry + search}>{children}</a>,
  }
  render(<Reminders ctx={{ ui } as Ctx} />)

  const links = await screen.findAllByRole('link')
  expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([
    [cancelled, 'opportunities?view=search'],
    [matches, 'opportunities?batch=one'],
  ])
})
