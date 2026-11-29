/** Bounds uploads and Groq requests in a server process, across all Spaces. */
export function createVoiceAdmission(now = Date.now) {
  const active = new Set<string>();
  const starts: Array<{ userId: string; at: number }> = [];
  return (userId: string): (() => void) | null => {
    const time = now();
    while (starts.length && time - starts[0]!.at >= 60_000) starts.shift();
    if (active.has(userId) || active.size >= 4 || starts.length >= 16
      || starts.filter(start => start.userId === userId).length >= 6) return null;
    active.add(userId);
    starts.push({ userId, at: time });
    return () => { active.delete(userId); };
  };
}
