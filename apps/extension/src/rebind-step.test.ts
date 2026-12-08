import { expect, it } from 'vitest';
import { TargetSchema, WorkflowStepSchema } from '@waypoint/shared-types';
import { rebindStep } from './rebind-step.js';

const original = TargetSchema.parse({
  primaryLocator: { kind: 'role', role: 'button', name: 'Delete' },
  dataTruthId: 'alpha',
  snapshot: { tagName: 'button', expectedTruthId: 'alpha' },
});
const replacement = TargetSchema.parse({
  primaryLocator: { kind: 'css', selector: '#replacement' },
  dataTruthId: 'beta',
  snapshot: { tagName: 'button', expectedTruthId: 'beta' },
});
const action = WorkflowStepSchema.parse({
  id: 'action',
  type: 'click',
  ...original,
  debug: { sourceEventIds: ['event-2'] },
});
const wait = WorkflowStepSchema.parse({
  id: 'wait',
  type: 'waitFor',
  ...original,
  debug: { sourceEventIds: ['event-1', 'event-2'], notes: ['inferred-postcondition'] },
});
const explicit = WorkflowStepSchema.parse({
  id: 'explicit',
  type: 'waitFor',
  ...original,
});

it('replaces the stable step and its generated wait with complete new target data', () => {
  const change = rebindStep([explicit, wait, action], action, replacement)!;
  expect(change.linkedWait).toBe(true);
  expect(change.steps[0]).toBe(explicit);
  expect(change.steps[1]).toMatchObject({ id: 'wait', ...replacement });
  expect(change.steps[2]).toMatchObject({ id: 'action', ...replacement });
  expect(action).toMatchObject(original);
});

it('preserves explicit waits and refuses a stale edit', () => {
  expect(rebindStep([explicit, action], action, replacement)?.steps[0]).toBe(explicit);
  expect(
    rebindStep([wait, { ...action, label: 'Another edit' }], action, replacement)
  ).toBeUndefined();
});

it('clears the former snapshot identity when selecting an unannotated control', () => {
  const unannotated = TargetSchema.parse({
    primaryLocator: { kind: 'text', text: 'Confirm' },
  });
  const update = rebindStep([action], action, unannotated)!;
  expect(update.steps[0]).toMatchObject({
    snapshot: undefined,
    dataTruthId: undefined,
  });
});
