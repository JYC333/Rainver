import { describe, expect, it } from 'vitest'
import { spaceLabels } from './spaceLabels'

const facts = {
  type: (space: { type: string }) => space.type,
  created: (space: { created_at: string }) => space.created_at.slice(0, 10),
  label: (name: string, detail: string) => `${name} (${detail})`,
}
const space = (id: string, name: string, type: 'personal' | 'household' | 'team', created_at: string) => ({ id, name, type, created_at })

describe('spaceLabels', () => {
  it('keeps unique names bare and adds the first fact that tells each same-named group apart', () => {
    const labels = spaceLabels([
      space('a0000000-1', 'Solo', 'team', '2026-01-01T00:00:00Z'),
      space('b0000000-1', 'Home', 'personal', '2026-01-01T00:00:00Z'),
      space('b0000000-2', 'Home', 'team', '2026-01-01T00:00:00Z'),
      space('c0000000-1', 'Lab', 'team', '2026-01-01T00:00:00Z'),
      space('c0000000-2', 'Lab', 'team', '2026-03-01T00:00:00Z'),
      space('d1111111-1', 'Twin', 'team', '2026-01-01T00:00:00Z'),
      space('d2222222-1', 'Twin', 'team', '2026-01-01T09:00:00Z'),
      space('e0000000-1', 'Same', 'team', '2026-01-01T00:00:00Z'),
      space('e0000000-2', 'Same', 'team', '2026-01-01T00:00:00Z'),
    ], facts)
    expect(Object.fromEntries(labels)).toEqual({
      'a0000000-1': 'Solo',
      'b0000000-1': 'Home (personal)', 'b0000000-2': 'Home (team)',
      'c0000000-1': 'Lab (2026-01-01)', 'c0000000-2': 'Lab (2026-03-01)',
      'd1111111-1': 'Twin (#d1111111)', 'd2222222-1': 'Twin (#d2222222)',
      // Ids that share their first eight characters are shown whole.
      'e0000000-1': 'Same (#e0000000-1)', 'e0000000-2': 'Same (#e0000000-2)',
    })
  })
})
