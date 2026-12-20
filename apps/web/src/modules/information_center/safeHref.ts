/** Only an http(s) address is ever rendered as a link (a `javascript:` or other scheme from collected data never is). */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null
  try { return ['http:', 'https:'].includes(new URL(url).protocol) ? url : null } catch { return null }
}
