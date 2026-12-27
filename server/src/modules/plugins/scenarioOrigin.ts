export type ScenarioOrigin = 'manual' | 'scheduled' | 'delegated' | 'system';
export interface RunScenario {
  origin: ScenarioOrigin;
  instructingUserId: string | null;
  /** Every human who can read this Run's output. */
  audience: readonly string[];
}

/**
 * Delegation or an Agent instruction anywhere in the immediate Run marks it
 * delegated; continuation and system wakes fail closed. `effectiveOrigin` is
 * the Run lineage root's trigger origin (`OperationActor.effective_origin`),
 * so the immediate Run and its root must agree.
 */
export function scenarioOrigin(run: {trigger_origin: string; delegation_id?: string | null; instructed_by_agent_id?: string | null}, effectiveOrigin?: string): ScenarioOrigin {
  if (run.delegation_id || run.instructed_by_agent_id || run.trigger_origin === 'delegation' || effectiveOrigin === 'delegation' || effectiveOrigin === 'delegated') return 'delegated';
  if (run.trigger_origin === 'manual' && (effectiveOrigin === undefined || effectiveOrigin === 'manual')) return 'manual';
  if (run.trigger_origin === 'automation' && (effectiveOrigin === undefined || effectiveOrigin === 'automation')) return 'scheduled';
  return 'system';
}
