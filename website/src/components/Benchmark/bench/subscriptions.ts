import { createStore } from '@plitzi/nexus';

import { work } from './shared';

import type { Sample } from './shared';

/**
 * A container replaced whole with one item of it changed — an updater over the map, what a query's answer or an undo
 * does — while a field of every item is watched. Not a comparison: the gate's alone (`runNexusOnly`).
 */

type Items = { items: Record<string, { attributes: { text: number } }> };

export const subtreeReplaced = (watched: number, updates: number): Sample => {
  const store = createStore<Items>({
    items: Object.fromEntries(Array.from({ length: watched }, (_, i) => [`i${String(i)}`, { attributes: { text: 0 } }]))
  });
  let wakes = 0;
  for (let i = 0; i < watched; i++) {
    store.subscribePath(`items.i${String(i)}.attributes.text`, () => {
      wakes++;
      work(wakes);
    });
  }

  const start = performance.now();
  for (let j = 0; j < updates; j++) {
    store.setState('items', items => ({ ...items, i0: { attributes: { text: j + 1 } } }));
  }

  return { name: 'nexus', wakes, ms: performance.now() - start };
};
