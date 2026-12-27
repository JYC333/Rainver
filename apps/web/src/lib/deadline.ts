/** For a connection that may stop saying anything without closing: `passed` rejects when it is not extended in time. */
export function deadline(reason: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let reject: (error: Error) => void
  const passed = new Promise<never>((_, refuse) => { reject = refuse })
  passed.catch(() => {})
  return { passed, stop: () => clearTimeout(timer), extend: (within: number) => { clearTimeout(timer); timer = setTimeout(() => reject(new Error(reason)), within) } }
}

/** An answer that has this long to come. After it the wait fails with `reason`, and either way the request is let go, also if it takes no notice. */
export async function answerWithin<Answer>(ms: number, reason: string, signal: AbortSignal, request: (signal: AbortSignal) => Promise<Answer>): Promise<Answer> {
  const late = deadline(reason), own = new AbortController()
  const end = () => { late.stop(); own.abort() }
  signal.addEventListener('abort', end, { once: true })
  late.extend(ms)
  try { return await Promise.race([request(own.signal), late.passed]) } finally { signal.removeEventListener('abort', end); end() }
}
