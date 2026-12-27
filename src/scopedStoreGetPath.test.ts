import { renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import createStore from './createStore';
import { getStoreHistory, historyMiddleware } from './middleware/historyMiddleware';
import { createStoreHook } from './react';
import { makeSingleSnapshot } from './react/hooks/shared';
import StoreProvider from './react/StoreProvider';

import type { StoreApiInternal, StoreMiddleware } from './types';
import type { ReactNode } from 'react';
import type { MockInstance } from 'vitest';

// Coverage + micro-benchmark for `getPath` (single-path chain resolution). Kept out of the large
// `scopedStore.test.tsx`. The win is avoiding the full-state deep-merge for reads of a path the scope does not
// own (the common case from nested scopes: globals, sibling sources).

type S = { a: number; nested: { x: number; y: number } };

describe('scoped store: getPath resolves a single path through the chain', () => {
  it('returns the own value when the scope owns the path', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({ a: 99 }, { parent });

    expect(child.getPath('a')).toBe(99); // shadows parent
  });

  it('falls through to the parent for paths the scope does not own', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    expect(child.getPath('a')).toBe(1);
    expect(child.getPath('nested')).toEqual({ x: 1, y: 2 });
    expect(child.getPath('nested.x')).toBe(1);
  });

  /**
   * A list row and its list publish under the same source key, so every read of it is a merge. An ancestor write
   * anywhere — a source registering, the route changing — used to hand back a new merged object with the same content,
   * and every element reading the path rendered again for it.
   */
  it('keeps a merged path the same object while neither side of it changes', () => {
    type N = { sources: Record<string, unknown>; runtime: { sources: Record<string, unknown> } };
    const root = createStore<N>({ sources: {}, runtime: { sources: { variables: { a: 1 } } } });
    const list = createStore<N>({ runtime: { sources: { list: { items: [1, 2] } } } }, { parent: root });
    const row = createStore<N>({ runtime: { sources: { list: { item: 1 } } } }, { parent: list });

    const first = row.getPath('runtime.sources.list');
    root.setState('sources.registered', { id: 'x' });
    root.setState('runtime.sources.navigation', { page: 'b' });

    expect(first).toEqual({ items: [1, 2], item: 1 });
    expect(row.getPath('runtime.sources.list')).toBe(first);
  });

  it('merges again once either side of a merged path changes', () => {
    type N = { runtime: { sources: Record<string, unknown> } };
    const list = createStore<N>({ runtime: { sources: { list: { items: [1] } } } });
    const row = createStore<N>({ runtime: { sources: { list: { item: 1 } } } }, { parent: list });

    const first = row.getPath('runtime.sources.list');
    list.setState('runtime.sources.list', { items: [1, 2] });
    const second = row.getPath('runtime.sources.list');
    row.setState('runtime.sources.list', { item: 2 });

    expect(second).not.toBe(first);
    expect(second).toEqual({ items: [1, 2], item: 1 });
    expect(row.getPath('runtime.sources.list')).toEqual({ items: [1, 2], item: 2 });
  });

  it('deep-merges when both the scope and the chain contribute an object at the path', () => {
    type N = { runtime: { sources: Record<string, unknown> } };
    const parent = createStore<N>({
      runtime: { sources: { variables: { a: 1 } } }
    });
    const child = createStore<N>({ runtime: { sources: { record: { b: 2 } } } }, { parent });

    expect(child.getPath('runtime.sources')).toEqual({
      variables: { a: 1 },
      record: { b: 2 }
    });
  });

  it('resolves through multiple chain levels', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const mid = createStore<S>({}, { parent });
    const leaf = createStore<S>({}, { parent: mid });

    expect(leaf.getPath('a')).toBe(1);
  });
});

describe('scoped store: getPath memoizes fall-through reads and invalidates on change', () => {
  it('returns a fresh value after an ancestor write (cache invalidated by version)', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    expect(child.getPath('a')).toBe(1);
    expect(child.getPath('a')).toBe(1); // served from cache, same value

    parent.setState('a', 7);

    expect(child.getPath('a')).toBe(7);
  });

  it('returns a fresh value after the scope starts shadowing the path (own write)', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({ a: 1 }, { parent });

    expect(child.getPath('a')).toBe(1);

    child.setState('a', 42);

    expect(child.getPath('a')).toBe(42);
  });

  it('propagates an ancestor write through multiple cached levels', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const mid = createStore<S>({}, { parent });
    const leaf = createStore<S>({}, { parent: mid });

    expect(leaf.getPath('a')).toBe(1);
    expect(mid.getPath('a')).toBe(1);

    parent.setState('a', 99);

    expect(leaf.getPath('a')).toBe(99);
    expect(mid.getPath('a')).toBe(99);
  });

  it('bumps version so a non-propagating ancestor write is still observed on the next read', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    expect(child.getPath('a')).toBe(1);

    parent.setState('a', 5, { canPropagate: false }); // canPropagate=false: silent, but the parent's own version still bumps

    expect(child.getPath('a')).toBe(5);
  });

  it('invalidates a deep leaf after a silent write two levels up (invalidate channel cascades)', () => {
    const root = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const mid = createStore<S>({}, { parent: root });
    const leaf = createStore<S>({}, { parent: mid });

    expect(leaf.getPath('a')).toBe(1);

    root.setState('a', 9, { canPropagate: false }); // silent: mid's forwarder never fires, the invalidate channel must carry it down

    expect(leaf.getPath('a')).toBe(9);
  });

  it('reflects parent undo and redo through a live child read', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } }, { middlewares: [historyMiddleware()] });
    const child = createStore<S>({}, { parent });

    expect(child.getPath('a')).toBe(1);
    parent.setState('a', 2);
    parent.setState('a', 3);
    expect(child.getPath('a')).toBe(3);

    const history = getStoreHistory(parent);
    history?.undo();
    expect(child.getPath('a')).toBe(2); // back

    history?.undo();
    expect(child.getPath('a')).toBe(1);

    history?.redo();
    expect(child.getPath('a')).toBe(2); // forward
  });

  it('keeps multiple sibling scopes sharing one parent independently fresh', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const first = createStore<S>({}, { parent });
    const second = createStore<S>({}, { parent });

    expect(first.getPath('a')).toBe(1);
    expect(second.getPath('a')).toBe(1);

    parent.setState('a', 50);

    expect(first.getPath('a')).toBe(50);
    expect(second.getPath('a')).toBe(50);

    parent.setState('a', 7, { canPropagate: false }); // silent reaches every registered sibling

    expect(first.getPath('a')).toBe(7);
    expect(second.getPath('a')).toBe(7);
  });

  it('invalidates detached child cache after a propagating parent write (single-segment path)', () => {
    // Without calling `invalidateDescendants()` in the `canPropagate=true` branch of single-segment writes
    // in createSetState.ts, a detached scoped child would not see the parent's change because its cache
    // would never be invalidated. The child only receives invalidation events via `subscribeInvalidate`,
    // not via the normal `subscribe` channel (which requires the child to be attached).
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    expect(child.getPath('a')).toBe(1);

    parent.setState('a', 99);

    expect(child.getPath('a')).toBe(99);
  });

  it('invalidates child cache after a silent parent write following destroy/reconnect cycle', () => {
    // After a `destroy()` → `reconnect()` cycle (React StrictMode), the child's `subscribeInvalidate`
    // subscription must be re-established. Otherwise, silent parent writes (`canPropagate: false`)
    // won't invalidate the child's cache, causing stale reads.
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    // Populate cache
    expect(child.getPath('a')).toBe(1);

    // Simulate StrictMode: destroy then reconnect
    child.destroy?.();
    child.reconnect?.();

    // Re-populate cache after reconnect
    expect(child.getPath('a')).toBe(1);

    // Silent parent write
    parent.setState('a', 99, { canPropagate: false });

    // Child should see the new value
    expect(child.getPath('a')).toBe(99);
  });

  it('does not accumulate invalidate subscriptions when reconnect is called multiple times', () => {
    // If `reconnect()` is called multiple times without an intervening `destroy()`, it should not
    // accumulate multiple subscriptions to `subscribeInvalidate`. Each call should replace the previous one.
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    // Populate cache
    expect(child.getPath('a')).toBe(1);

    // Call reconnect multiple times (simulating edge cases or bugs in consumer code)
    child.reconnect?.();
    child.reconnect?.();
    child.reconnect?.();

    // Re-populate cache
    expect(child.getPath('a')).toBe(1);

    // Silent parent write should trigger invalidation exactly once
    parent.setState('a', 99, { canPropagate: false });

    // Child should see the new value (if subscriptions accumulated, this would still work,
    // but we'd be doing extra work)
    expect(child.getPath('a')).toBe(99);

    // Verify that the parent's invalidateListeners count is reasonable (should be 1, not 3+)
    const parentInternal = parent as StoreApiInternal<unknown>;
    const listenerCount = parentInternal.invalidateListeners.length;
    expect(listenerCount).toBe(1);
  });
});

describe('scoped store: dev-only sibling collision detection', () => {
  it('throws when two sibling scopes delegate a write to the same parent path', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const first = createStore<S>({}, { parent });
    const second = createStore<S>({}, { parent });

    first.setState('a', 10); // delegates to parent (not owned locally)

    expect(() => {
      second.setState('a', 20); // same delegated path from a different sibling
    }).toThrow('scope collision');
  });

  it('does not throw when one scope delegates the same path repeatedly', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });

    child.setState('a', 1);
    child.setState('a', 2);
    child.setState('a', 3);
  });

  it('releases the claims of a destroyed scope so its replacement can delegate the same path', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const first = createStore<S>({}, { parent });

    first.setState('a', 10);
    first.destroy?.();

    const replacement = createStore<S>({}, { parent });

    expect(() => replacement.setState('a', 20)).not.toThrow();
  });

  it('still throws when a live sibling delegates a path a destroyed sibling never claimed', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const first = createStore<S>({}, { parent });
    const second = createStore<S>({}, { parent });
    const third = createStore<S>({}, { parent });

    first.setState('a', 10);
    second.destroy?.();

    expect(() => third.setState('a', 30)).toThrow('scope collision');
  });

  it('does not throw when siblings declare the same key but never delegate (the List pattern)', () => {
    const parent = createStore<S>({ nested: { x: 1, y: 2 } });
    const first = createStore<S>({ a: 1 }, { parent });
    const second = createStore<S>({ a: 2 }, { parent });

    first.setState('a', 11); // owned locally — stays in its own scope
    second.setState('a', 22);
  });
});

describe('scoped store: getPath avoids full-merge materialization (benchmark)', () => {
  it('reading a parent-owned leaf never triggers a full deep-merge', () => {
    const parent = createStore<S>({ a: 1, nested: { x: 1, y: 2 } });
    const child = createStore<S>({}, { parent });
    const snapshot = makeSingleSnapshot(child, 'a');

    let lastValue: unknown;
    for (let m = 1; m <= 50; m++) {
      parent.setState('a', m);
      lastValue = snapshot();
    }

    expect(lastValue).toBe(50);
    // Path-scoped resolution walks straight to the owner → 0 full-state merges in the child scope.
    // Before getPath, each read went through `getByPath(getState(), path)` → 50 merges (one per change).
    expect((child as StoreApiInternal<S>).getMergeCount?.()).toBe(0);
  });
});

describe('scoped store: referential stability when detached', () => {
  type NestedState = { runtime: { sources: Record<string, unknown> } };

  describe('getPath must return the same reference on consecutive calls even when detached', () => {
    it('returns the same object reference on every getPath call when detached (both-objects-merge branch)', () => {
      const parent = createStore<NestedState>({
        runtime: { sources: { variables: { a: 1 } } }
      });
      const child = createStore<NestedState>({ runtime: { sources: { record: { b: 2 } } } }, { parent });

      expect((child as StoreApiInternal<NestedState>).listeners.length).toBe(0);

      const first = child.getPath('runtime.sources');
      const second = child.getPath('runtime.sources');
      const third = child.getPath('runtime.sources');

      expect(first).toBe(second);
      expect(second).toBe(third);
    });

    it('returns the same object reference on every getState call when detached', () => {
      const parent = createStore<NestedState>({
        runtime: { sources: { variables: { a: 1 } } }
      });
      const child = createStore<NestedState>({ runtime: { sources: { record: { b: 2 } } } }, { parent });

      expect((child as StoreApiInternal<NestedState>).listeners.length).toBe(0);

      const first = child.getState();
      const second = child.getState();
      const third = child.getState();

      expect(first).toBe(second);
      expect(second).toBe(third);
    });

    it('returns the same reference on consecutive calls when attached (cache works)', () => {
      const parent = createStore<NestedState>({
        runtime: { sources: { variables: { a: 1 } } }
      });
      const child = createStore<NestedState>({ runtime: { sources: { record: { b: 2 } } } }, { parent });

      const unsubscribe = child.subscribe(vi.fn());

      const first = child.getPath('runtime.sources');
      const second = child.getPath('runtime.sources');
      const third = child.getPath('runtime.sources');

      expect(first).toBe(second);
      expect(second).toBe(third);

      unsubscribe();
    });

    it('invalidates cached reads after a parent write while detached', () => {
      const parent = createStore<NestedState>({
        runtime: { sources: { variables: { a: 1 } } }
      });
      const child = createStore<NestedState>({ runtime: { sources: { record: { b: 2 } } } }, { parent });

      const before = child.getPath('runtime.sources');

      parent.setState('runtime.sources.variables', { a: 99 });

      const after = child.getPath('runtime.sources');

      expect(after).not.toBe(before);
      expect((after as Record<string, unknown>).variables).toEqual({ a: 99 });
    });
  });

  describe('useStore hook must not trigger infinite loop warning with scoped stores', () => {
    let consoleErrorSpy: MockInstance<typeof console.error>;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleErrorSpy.mockRestore();
    });

    it('does not warn about getSnapshot caching when reading a merged path from a scoped store', () => {
      type S = { runtime: { sources: Record<string, unknown> } };
      const { useStore } = createStoreHook<S>();

      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(
          StoreProvider<S>,
          { value: { runtime: { sources: { parentSource: { x: 1 } } } } },
          createElement(
            StoreProvider<S>,
            {
              inherit: 'live',
              value: { runtime: { sources: { childSource: { y: 2 } } } }
            },
            children
          )
        );

      renderHook(() => useStore('runtime.sources'), { wrapper });

      const errorCalls = consoleErrorSpy.mock.calls;
      const hasInfiniteLoopWarning = errorCalls.some((call: Parameters<typeof console.error>) =>
        call.some((arg: unknown) => typeof arg === 'string' && arg.includes('getSnapshot should be cached'))
      );

      expect(hasInfiniteLoopWarning).toBe(false);
    });
  });
});

describe('scoped store: values that are not plain objects', () => {
  type Values = { value: unknown };

  it('hands back the own Date, Map or Set whole instead of merging it with the one above', () => {
    const pairs: [unknown, unknown][] = [
      [new Date(1), new Date(2)],
      [new Map([['a', 1]]), new Map([['b', 2]])],
      [new Set([1]), new Set([2])],
      [/a/, /b/]
    ];

    for (const [above, own] of pairs) {
      const child = createStore<Values>({ value: own }, { parent: createStore<Values>({ value: above }) });

      expect(child.getPath('value')).toBe(own);
      expect(child.getState().value).toBe(own);
    }
  });

  it('still merges plain objects, prototype-less ones and instances of a class', () => {
    class Point {
      constructor(readonly x: number) {}
    }
    const bare = Object.assign(Object.create(null) as object, { y: 2 });

    for (const own of [{ y: 2 }, bare]) {
      const child = createStore<Values>({ value: own }, { parent: createStore<Values>({ value: { x: 1 } }) });

      expect(child.getPath('value')).toEqual({ x: 1, y: 2 });
    }

    const child = createStore<Values>({ value: { y: 2 } }, { parent: createStore<Values>({ value: new Point(1) }) });
    expect(child.getPath('value')).toEqual({ x: 1, y: 2 });
  });
});

describe('scoped store: destroy and reconnect with middlewares', () => {
  type Local = { shared: number; own: number };

  it('tears the scope down even when a middleware throws from onDestroy, and re-raises it', () => {
    const parent = createStore<Local>({ shared: 0, own: 0 });
    const failing: StoreMiddleware<Local> = () => ({
      onDestroy: () => {
        throw new Error('onDestroy blew up');
      }
    });
    const flushed = vi.fn();
    const child = createStore<Local>({ own: 1 }, { parent, middlewares: [failing, () => ({ onDestroy: flushed })] });
    const listener = vi.fn();
    child.subscribe(listener);

    expect(() => child.destroy?.()).toThrow('onDestroy blew up');
    parent.setState('shared', 1);

    expect(flushed).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it('gives its middlewares back their changes, once each, when it reconnects', () => {
    const parent = createStore<Local>({ shared: 0, own: 0 });
    const paths: (string | undefined)[] = [];
    const observer: StoreMiddleware<Local> = () => ({ onChange: ({ path }) => paths.push(path) });
    const child = createStore<Local>({ own: 1 }, { parent, middlewares: [observer] });

    child.reconnect?.(); // a first mount: nothing was torn down
    child.setState('own', 2);
    expect(paths).toEqual(['own']);

    child.destroy?.();
    child.setState('own', 3);
    expect(paths).toEqual(['own']);

    child.reconnect?.();
    child.setState('own', 4);
    parent.setState('shared', 1);
    expect(paths).toEqual(['own', 'own', 'shared']);
  });
});
