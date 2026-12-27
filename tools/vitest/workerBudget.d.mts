export function workerBudget(options: {
  workerMb: number; cap?: number; argv?: readonly string[]; cpus?: number; freeMb?: number; totalMb?: number;
}): number | string;
export function endFirstWhenOutOfMemory(): void;
