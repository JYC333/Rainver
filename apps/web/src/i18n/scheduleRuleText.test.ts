import { afterEach, describe, expect, it } from 'vitest'
import i18n from './index'
import { scheduleRuleText } from './scheduleRuleText'

afterEach(async () => { await i18n.changeLanguage('en') })
const text = (spec: Parameters<typeof scheduleRuleText>[0]) => scheduleRuleText(spec, i18n.t.bind(i18n) as never)

describe('scheduleRuleText', () => {
  it('reads every kind of rule in English and Chinese from the rule itself', async () => {
    expect(text({ kind: 'calendar', times: ['08:00', '18:30'], weekdays: [1, 2, 3, 4, 5], timezone: 'Europe/Berlin' })).toBe('Weekdays at 08:00, 18:30 (Europe/Berlin)')
    expect(text({ kind: 'calendar', times: ['09:00'], month_days: [1, -1], months: [3, 6], timezone: 'UTC' })).toBe('On day 1, last of the month at 09:00, in Mar, Jun (UTC)')
    expect(text({ kind: 'calendar', times: ['10:00'], nth_weekdays: [{ nth: 1, weekday: 1 }], timezone: 'UTC' })).toBe('On the first Mon at 10:00 (UTC)')
    expect(text({ kind: 'interval', every_minutes: 17 })).toBe('Every 17 minute(s)')
    expect(text({ kind: 'interval', every_minutes: 120 })).toBe('Every 2 hour(s)')
    expect(text({ kind: 'cron', expressions: ['0 9 * * 1', '30 17 * * 5'], timezone: 'Asia/Shanghai' })).toBe('Cron 0 9 * * 1 | 30 17 * * 5 (Asia/Shanghai)')
    await i18n.changeLanguage('zh-CN')
    expect(text({ kind: 'calendar', times: ['08:00', '18:30'], weekdays: [1, 2, 3, 4, 5], timezone: 'Europe/Berlin' })).toBe('工作日 08:00、18:30（Europe/Berlin）')
    expect(text({ kind: 'calendar', times: ['07:30'], weekdays: [1, 3], timezone: 'Asia/Shanghai' })).toBe('周一、周三 07:30（Asia/Shanghai）')
    expect(text({ kind: 'interval', every_minutes: 120 })).toBe('每 2 小时')
    expect(text({ kind: 'calendar', times: ['09:00'], month_days: [-1], timezone: 'UTC' })).toBe('每月最后一日 09:00（UTC）')
  })
})
