type ShutdownStep = {
  name: string;
  run: () => void | Promise<void>;
};

export async function runShutdownSteps(
  steps: readonly ShutdownStep[],
  reportFailure: (step: string, error: unknown) => void,
): Promise<0 | 1> {
  let exitCode: 0 | 1 = 0;
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      exitCode = 1;
      reportFailure(step.name, error);
    }
  }
  return exitCode;
}
