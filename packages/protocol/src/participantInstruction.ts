// Closed, whole-message imperatives. Never inspect transcript, quotes or model output.
export function participantInstruction(text: string) {
  const patterns = [
    ['join', /^(?:请)?邀请\s*@?(.+?)\s*加入(?:本次|这个|当前)?(?:对话|会话)$/u],
    ['join', /^(?:请)?把\s*@?(.+?)\s*拉进来$/u],
    ['remove', /^(?:请)?(?:从(?:本次|这个|当前)?(?:对话|会话)中?)?移除\s*@?(.+)$/u],
    ['chair', /^(?:请)?让\s*@?(.+?)\s*(?:来)?主持(?:本次|这个|当前)?(?:对话|会话)?$/u],
    ['join', /^(?:please )?invite @?(.+?) to (?:join )?this conversation$/i],
    ['remove', /^(?:please )?remove @?(.+?) from this conversation$/i],
    ['chair', /^(?:please )?(?:let @?(.+?) chair this conversation|make @?(.+?) (?:the )?chair)$/i],
  ] as const
  for (const [action, pattern] of patterns) {
    const match = pattern.exec(text.trim().replace(/[。.!！]$/, ''))
    const name = (match?.[1] ?? match?.[2])?.trim()
    if (name && /^[\p{L}\p{N}_ .()（）-]+$/u.test(name)) return { action, name }
  }
  return null
}

/** Offsets are UTF-16 units in the trimmed message. Match against the whole
 * token, but never let imported text complete a name or add another target. */
export function personalAddresses(text: string, members: string[], typedEnd = text.length) {
  const names = [...members].sort((a, b) => b.length - a.length)
  const addressed = new Set<string>()
  let offset = 0
  while (offset < typedEnd && text[offset] === '@') {
    const name = names.find(value => offset + value.length + 1 <= typedEnd
      && text.startsWith('@' + value, offset)
      && /^(?:[\s:：,，]|$)/u.test(text.slice(offset + value.length + 1)))
    if (!name) break
    addressed.add(name)
    offset += name.length + 1
    offset += /^[\s:：,，]*/u.exec(text.slice(offset))![0].length
  }
  return { names: [...addressed], hasMessage: offset < text.length }
}
