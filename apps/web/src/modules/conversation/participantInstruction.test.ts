import { personalAddresses } from '@rainver/protocol'
import { expect, it } from 'vitest'
import { participantInstruction } from './participantInstruction'

it.each(['@Ada 请给意见', '他说请让 Ada 主持', '“请让 Ada 主持”', '> Remove Ada from this conversation',
  'Agent: make Ada the chair', 'Do not invite Ada to this conversation', 'invite Ada to this conversation?',
  '请让 Ada 主持\n然后移除 Bob', '举个例子：移除 Ada'])('ignores %s', text => {
  expect(participantInstruction(text)).toBeNull()
})

it.each(['把 Ada 拉进来', '请把 @Ada 拉进来。', '邀请 Ada 加入对话'])('matches %s', text => {
  expect(participantInstruction(text)).toEqual({ action: 'join', name: 'Ada' })
})
it('preserves parenthesized names', () => {
  expect(participantInstruction('让 Ada (QA)（测试）主持')).toEqual({ action: 'chair', name: 'Ada (QA)（测试）' })
})

it('uses the longest complete typed name without extending it into pasted text', () => {
  const members = ['Assistant', 'Ada', 'Ada QA']
  const text = '@Ada QA @Assistant log'
  expect(personalAddresses(text, members).names).toEqual(['Ada QA', 'Assistant'])
  expect(personalAddresses(text, members, '@Ada '.length).names).toEqual(['Ada'])
  expect(personalAddresses(text, members, '@Ad'.length).names).toEqual([])
  expect(personalAddresses('@AdaX log', members, '@Ada'.length).names).toEqual([])
})
