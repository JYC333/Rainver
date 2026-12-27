/** Every topic term scores passages; the Note search runs with the first few. */
const NOTE_RECALL_TOPIC_TERMS = 12

// Words that carry no topic: requests, approvals, follow-ups, question and
// discourse words. A generic follow-up therefore yields no term at all.
const filler = /^(?:what|when|where|which|about|okay|continue|proceed|previous|earlier|plan|modify|change|follow|ahead|would|could|should|please|from|have|with|that|this|your|tell|find|show|notes?|help|does|approved?|confirmed?|agreed?|start|begin|sounds|good|there|their|they|them|then|than|also|just|some|into|were|been|being|because|whether|while|still|怎么|什么|如何|帮我|一下|相关|笔记|请问|可以|我们|这个|关于|查找|总结|之前|看看|哪些|好的|继续|刚才|方案|修改|调整|按照|执行|接着|就按|这样|完成|下一步|确认|开始|同意|建议|没问题|批准|修复|所有|问题|处理|这些|为什么|为何|为啥|怎样|怎么样|是否|哪里|哪个|多少|还是|因为|所以|但是|然后|已经|需要|应该|时候)$/i

/**
 * The topic terms of a question, most specific first: identifier-like words,
 * then longer words, then question order. No term is guessed from the answer.
 */
export function noteRecallTopicTerms(question: string): string[] {
  const seen = new Map<string, { specific: boolean; length: number; at: number }>()
  for (const part of new Intl.Segmenter(undefined,{granularity:'word'}).segment(question.slice(0,512))) {
    if (!part.isWordLike) continue
    const word = part.segment.toLowerCase()
    if (filler.test(word) || word.length > 64 || (/\p{Script=Han}/u.test(word) ? word.length < 2 : word.length < 4)) continue
    // Identifier-like (an inner capital or a digit): names a topic more specifically than an ordinary word.
    const specific = /\p{Lu}/u.test(part.segment.slice(1)) || /\p{N}/u.test(part.segment)
    const known = seen.get(word)
    if (known) known.specific ||= specific
    else seen.set(word, { specific, length: word.length, at: part.index })
  }
  return [...seen].sort(([,a],[,b]) => Number(b.specific)-Number(a.specific) || b.length-a.length || a.at-b.at)
    .slice(0,NOTE_RECALL_TOPIC_TERMS).map(([word]) => word)
}
