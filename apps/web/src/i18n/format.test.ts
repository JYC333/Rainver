import { afterEach, describe, expect, it } from 'vitest'
import i18n from './index'
import { formatBytes, formatConversationTimestamp, formatDate, formatDateTime, formatNumber, formatRelativeTime, formatTime } from './format'

afterEach(async () => { await i18n.changeLanguage('en') })

describe('locale-aware formatting', () => {
  it('writes the same moment in the current UI locale, without changing its day', async () => {
    const moment = '2026-10-14T23:30:00Z'
    expect(formatDate(moment, { timeZone: 'UTC' })).toBe('Oct 14, 2026')
    await i18n.changeLanguage('zh-CN')
    expect(formatDate(moment, { timeZone: 'UTC' })).toBe('2026年10月14日')
    // The business time zone decides the day, not the locale.
    expect(formatDate(moment, { timeZone: 'Asia/Shanghai' })).toBe('2026年10月15日')
  })

  it('adds calendar context to older conversation messages while keeping their clock time', async () => {
    const now = new Date(2026, 10, 25, 0, 5)
    expect(formatConversationTimestamp(now, now)).toBe(formatTime(now))
    for (const [date, label] of [
      [new Date(2026, 10, 24, 23, 55), 'yesterday'],
      [new Date(2026, 10, 23, 23, 55), '2 days ago'],
      [new Date(2026, 10, 11, 23, 55), '2 weeks ago'],
      [new Date(2026, 8, 25, 23, 55), '2 months ago'],
    ] as const) {
      expect(formatConversationTimestamp(date, now)).toBe(`${label} · ${formatTime(date)}`)
    }
    const old = new Date(2025, 10, 25, 12)
    expect(formatConversationTimestamp(old, now)).toBe(formatDateTime(old))
    await i18n.changeLanguage('zh-CN')
    const yesterday = new Date(2026, 10, 24, 23, 55)
    expect(formatConversationTimestamp(yesterday, now)).toBe(`昨天 · ${formatTime(yesterday)}`)
  })

  it.each([
    [59 * 60 + 20, '59 minutes ago', 'in 59 minutes'],
    [59 * 60 + 30, '1 hour ago', 'in 1 hour'],
    [23 * 3600 + 40 * 60, 'yesterday', 'tomorrow'],
    [6.6 * 86400, 'last week', 'next week'],
  ])('rounds a duration of %s seconds consistently at unit boundaries', (seconds, past, future) => {
    const now = new Date('2026-11-30T12:00:00Z')
    expect(formatRelativeTime(new Date(now.getTime() - seconds * 1000), now)).toBe(past)
    expect(formatRelativeTime(new Date(now.getTime() + seconds * 1000), now)).toBe(future)
  })

  it.each([
    [1024 ** 2 - 52, '1,023.9 kB'],
    [1024 ** 2 - 51, '1 MB'],
    [-(1024 ** 2 - 51), '-1 MB'],
    [1024 ** 3 - 20, '1 GB'],
  ])('uses the larger unit when %s bytes round up to it', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected)
  })

  it('formats numbers, sizes and relative times per locale, and empty input as a dash', async () => {
    expect(formatNumber(12345)).toBe('12,345')
    expect(formatBytes(1536)).toBe('1.5 kB')
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB')
    expect(formatBytes(10)).toBe('10B')
    expect(formatRelativeTime(new Date(Date.UTC(2026, 9, 14, 12, 0)), new Date(Date.UTC(2026, 9, 14, 12, 3)))).toBe('3 minutes ago')
    expect(formatDateTime(null)).toBe('—')
    await i18n.changeLanguage('zh-CN')
    expect(formatBytes(10)).toBe('10 B')
    expect(formatRelativeTime(new Date(Date.UTC(2026, 9, 14, 12, 0)), new Date(Date.UTC(2026, 9, 14, 12, 3)))).toBe('3分钟前')
  })
})
