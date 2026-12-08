import type { Target, WorkflowStep } from '@waypoint/shared-types';

function matchesTarget(left: WorkflowStep, right: WorkflowStep): boolean {
  if (!('primaryLocator' in left) || !('primaryLocator' in right)) return false;
  return (
    JSON.stringify([
      left.primaryLocator,
      left.fallbackLocators,
      left.framePath,
      left.dataTruthId,
    ]) ===
    JSON.stringify([
      right.primaryLocator,
      right.fallbackLocators,
      right.framePath,
      right.dataTruthId,
    ])
  );
}

/** Use the step ID across the asynchronous pick, and update its generated wait only if it still refers to the original target. */
export function rebindStep(
  steps: WorkflowStep[],
  original: WorkflowStep,
  target: Target
) {
  const index = steps.findIndex((step) => step.id === original.id);
  const step = steps[index];
  if (
    !step ||
    !('primaryLocator' in step) ||
    JSON.stringify(step) !== JSON.stringify(original)
  )
    return;
  const wait = steps[index - 1];
  const waitBelongsToStep =
    wait?.type === 'waitFor' &&
    wait.debug.notes.includes('inferred-postcondition') &&
    wait.debug.sourceEventIds.some((id) => step.debug.sourceEventIds.includes(id)) &&
    matchesTarget(step, wait);
  return {
    linkedWait: Boolean(waitBelongsToStep),
    steps: steps.map((current, i) => {
      if (i !== index && !(waitBelongsToStep && i === index - 1)) return current;
      return {
        ...current,
        primaryLocator: target.primaryLocator,
        fallbackLocators: target.fallbackLocators,
        framePath: target.framePath,
        snapshot: target.snapshot,
        dataTruthId: target.dataTruthId,
      };
    }),
  };
}
