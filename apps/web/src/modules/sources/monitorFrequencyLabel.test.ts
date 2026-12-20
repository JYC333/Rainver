import { describe, expect, it } from 'vitest'
import i18n from '../../i18n'
import { monitorFrequencyLabel } from './sourcePageModel'

// A monitor on its own time rule (set through schedule control) shows that rule, not the nearest scan label.
describe('monitor frequency label', () => {
  it('shows the rule itself, e.g. every 17 minutes, and the frequency otherwise', async () => {
    await i18n.changeLanguage('en')
    expect(monitorFrequencyLabel('hourly', { frequency: 'hourly', schedule: { kind: 'interval', every_minutes: 17 } })).toBe('Schedule: Every 17 minute(s)')
    expect(monitorFrequencyLabel('hourly', { frequency: 'hourly', minute: 5 })).toBe('Updates hourly')
    expect(monitorFrequencyLabel('manual', null)).toBe('Manual updates')
  })
})
