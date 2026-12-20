import { expect, it } from 'vitest'
import { clipboardPointer } from '../NotePointer'

it('accepts canonical same-origin pointers only', () => {
  const base = location.origin + '/spaces/team/knowledge/notes/target'
  for (const [hash, version, sourceBlockId] of [
    ['', null, null], ['#note-version-2', 2, null], ['#note-block-a', null, 'a'], ['#note-version-3-block-a%2Fb', 3, 'a/b'],
  ] as const) {
    expect(clipboardPointer(base + hash)).toEqual({ spaceId: 'team', noteId: 'target', version, sourceBlockId })
  }
  for (const invalid of [null, base.replace(location.origin, 'https://foreign.test'), base.slice(location.origin.length),
    base + '?title=secret', base + '#note-version-0', base + '#note-version-2147483648', base + '#note-block-%FF',
    base + '#note-version-01', base + '#unexpected', base + '/../other']) expect(clipboardPointer(invalid)).toBe(false)
})
