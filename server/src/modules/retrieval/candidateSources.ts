/** Every Source connection the candidates came through, once each, in the order first met. */
export function uniqueSourceConnectionIds(candidates: readonly { sourceConnectionIds?: readonly string[] }[]): string[] {
  return [...new Set(candidates.flatMap((candidate) => candidate.sourceConnectionIds ?? []).filter(Boolean))];
}
