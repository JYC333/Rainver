export function waitsForClaudeRun(error: string | null | undefined) {
  return error === 'Claude usage updates the next time Claude runs.'
    || error === 'Claude usage will be available after Claude Code renews this login on the host.'
}
