import { createObservable } from '../helpers/createObservable';

import type { PathOf, PathValues, StoreApi } from '../types';

export type Derived<R> = {
  // Current value, recomputed lazily if a dependency changed since the last read.
  get: () => R;
  // Wakes `listener` only when the computed value actually changes.
  subscribe: (listener: () => void) => () => void;
  destroy: () => void;
};

export type DerivedOptions<R> = {
  equalityFn?: (a: R, b: R) => boolean;
};

// A memoized value computed from store paths — the store's answer to reselect / Jotai derived atoms / MobX computed.
// It recomputes only when one of its `deps` changes and only notifies subscribers when the *result* changes, so a
// dependency edit that doesn't affect the output costs nothing downstream. Define `total` once, read it everywhere.
// The compute function receives the changed path as a second argument so callers can write incremental updates
// (e.g., O(1) delta recompute instead of O(n) full sum) by storing previous values in a closure. It receives none when
// it has to compute whole: the first time, and when several paths changed since it last ran.
export function createDerived<TState extends object, const Paths extends readonly PathOf<TState>[], R>(
  store: StoreApi<TState>,
  deps: Paths,
  compute: (values: PathValues<TState, Paths>, changedPath?: string) => R,
  options: DerivedOptions<R> = {}
): Derived<R> {
  const equalityFn = options.equalityFn ?? Object.is;
  let lastChangedPath: string | undefined;
  // Whether a change is waiting for a compute that has not run yet, the first one included.
  let pending = true;

  const observable = createObservable<R>(() => {
    const path = lastChangedPath;

    lastChangedPath = undefined;
    pending = false;

    return compute(deps.map(p => store.getPath(p)) as PathValues<TState, Paths>, path);
  });

  // Naming one of several changed paths would have an incremental compute leave the others out: it is told none, as on
  // the first compute, and computes whole.
  const markChanged = (changedPath?: string): void => {
    lastChangedPath = pending && lastChangedPath !== changedPath ? undefined : changedPath;
    pending = true;
    observable.invalidate();
  };

  const onDependencyChange = (changedPath?: string): void => {
    if (!observable.hasListeners()) {
      markChanged(changedPath);

      return;
    }

    const prev = observable.get();
    markChanged(changedPath);
    if (!equalityFn(prev, observable.get())) {
      observable.notify();
    }
  };

  const unsubscribes = deps.map(path => store.subscribePath(path, onDependencyChange));

  return {
    get: observable.get,
    subscribe: listener => {
      observable.get();

      return observable.subscribe(listener);
    },
    destroy: () => {
      unsubscribes.forEach(unsubscribe => unsubscribe());
      observable.destroy();
    }
  };
}
