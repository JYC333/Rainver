import { expect, it } from 'vitest';
import { FOCUS_OPERATION_SCHEMAS } from '../src/focusOperations.js';

it('enforces the Domain name limit in characters on create and update', () => {
  const create = FOCUS_OPERATION_SCHEMAS['focus_area.create'].input;
  const update = FOCUS_OPERATION_SCHEMAS['focus_area.update'].input;
  const name = '🌱'.repeat(256);

  expect(create.parse({ name: ` ${name} ` }).name).toBe(name);
  expect(create.safeParse({ name: name + '一' }).success).toBe(false);
  expect(update.safeParse({ focus_area_id: 'area-1', name }).success).toBe(true);
  expect(update.safeParse({ focus_area_id: 'area-1', name: name + '一' }).success).toBe(false);
});
