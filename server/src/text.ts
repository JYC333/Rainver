/** Keep the UTF-16 budget without splitting a surrogate pair. */
export function excerptHead(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  const next = text.charCodeAt(max);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? max - 1 : max);
}
