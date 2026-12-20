export type DiffLine = { kind: "same" | "added" | "removed"; text: string };

/**
 * Bounded line comparison of two retained versions (LCS); null when either side has too many lines or the two
 * together too many characters to compare and return here (the response would otherwise carry both texts again).
 */
export function diffLines(before: string, after: string, maxLines = 1500, maxChars = 400_000): DiffLine[] | null {
  if (before.length + after.length > maxChars) return null;
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  if (a.length > maxLines || b.length > maxLines) return null;
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i]! }); i++; j++; }
    else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) out.push({ kind: "removed", text: a[i++]! });
    else out.push({ kind: "added", text: b[j++]! });
  }
  while (i < a.length) out.push({ kind: "removed", text: a[i++]! });
  while (j < b.length) out.push({ kind: "added", text: b[j++]! });
  return out;
}
