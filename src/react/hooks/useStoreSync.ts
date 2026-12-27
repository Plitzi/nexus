/* eslint-disable @typescript-eslint/no-explicit-any */

import { useRef } from 'react';

import { useResolvedStore } from './shared';
import shallowEqual from '../../helpers/shallowEqual';
import useIsomorphicLayoutEffect from '../useIsomorphicLayoutEffect';

import type {
  PathOf,
  PathOrFn,
  PathValue,
  PathValues,
  StoreApi,
  UseStoreSyncMultiOptions,
  UseStoreSyncOptions
} from '../../types';

export type { UseStoreSyncOptions, UseStoreSyncMultiOptions };

/** Where a value was last synced to. A path given as a function is resolved at each sync, so it names no path here. */
type SyncTarget = { store: unknown; path: string | undefined };

// The same value still has to be written where it has not been: at another path, or into another store.
const hasMoved = (last: SyncTarget | undefined, store: unknown, path: string | undefined): boolean =>
  last !== undefined && (last.store !== store || last.path !== path);

function useStoreSyncMulti<TState extends object>(
  store: StoreApi<TState>,
  paths: ReadonlyArray<PathOrFn<TState>>,
  values: readonly unknown[],
  options: UseStoreSyncMultiOptions<TState>
): void {
  const { mode = 'sync', enabled = true, syncStrategy = 'afterRender', raw = false, ttl } = options;
  const pathsKey = paths.map((p, i) => (typeof p === 'function' ? `fn_${i}` : p)).join('|');

  const mountedRef = useRef(false);
  const isFirstRender = !mountedRef.current;
  mountedRef.current = true;

  const lastSyncedRef = useRef<readonly unknown[] | undefined>(undefined);
  const syncedAtRef = useRef<SyncTarget | undefined>(undefined);

  const shouldSync =
    enabled &&
    (isFirstRender ||
      (mode === 'sync' &&
        (hasMoved(syncedAtRef.current, store, pathsKey) ||
          values.some((v, i) => !Object.is(lastSyncedRef.current?.[i], v)))));

  const runSync = (canPropagate = true) => {
    lastSyncedRef.current = values;
    syncedAtRef.current = { store, path: pathsKey };
    // One wake pass for the whole multi-path sync instead of one per path.
    store.batch(() => {
      paths.forEach((p, i) => {
        const resolvedPath = typeof p === 'function' ? p(store.getState()) : p;
        store.setState(resolvedPath, values[i] as PathValue<TState, PathOf<TState>>, { canPropagate, raw, ttl });
      });
    });
  };

  if (syncStrategy === 'render') {
    if (shouldSync) {
      runSync();
    }
  } else {
    // Silent, like the single-path sync: this one runs DURING the render, so waking subscribers here would be a
    // setState from inside another component's render. The value is in the store for anything rendering below,
    // and every later sync goes through the layout effect, where waking is safe.
    if (shouldSync && isFirstRender) {
      runSync(false);
    }

    // eslint-disable-next-line react-hooks/rules-of-hooks
    useIsomorphicLayoutEffect(() => {
      if (shouldSync && !isFirstRender) {
        runSync();
      }
    }, [shouldSync, values, pathsKey, store]);
  }
}

function useStoreSyncSingle<TState extends object, P extends PathOf<TState>>(
  store: StoreApi<TState>,
  path: P | ((state: TState) => P) | undefined,
  value: PathValue<TState, P> | TState,
  options: UseStoreSyncOptions<PathValue<TState, P> | TState, any>
): void {
  const isFullState = path === undefined;
  const isDynamicPath = typeof path === 'function';
  const defaultEq = isFullState ? shallowEqual : Object.is;
  const {
    mode = 'sync',
    enabled = true,
    equalityFn = defaultEq,
    syncStrategy = 'afterRender',
    raw = false,
    ttl
  } = options;

  const lastSyncedRef = useRef<typeof value | undefined>(undefined);
  const syncedAtRef = useRef<SyncTarget | undefined>(undefined);
  const target = typeof path === 'string' ? path : undefined;
  const mountedRef = useRef(false);
  const isFirstRender = !mountedRef.current;
  mountedRef.current = true;

  const lastSynced = lastSyncedRef.current;
  const shouldSync =
    enabled &&
    (isFirstRender ||
      (mode === 'sync' &&
        (lastSynced === undefined || hasMoved(syncedAtRef.current, store, target) || !equalityFn(lastSynced, value))));

  const runSync = (canPropagate = true) => {
    lastSyncedRef.current = value;
    syncedAtRef.current = { store, path: target };
    if (isFullState) {
      store.setState(undefined, prev => ({ ...prev, ...value }), {
        canPropagate
      });
    } else if (isDynamicPath) {
      const resolvedPath = path(store.getState());
      store.setState(resolvedPath, value as PathValue<TState, P>, {
        canPropagate,
        raw,
        ttl
      });
    } else {
      store.setState(path, value as PathValue<TState, P>, { canPropagate, raw, ttl });
    }
  };

  if (syncStrategy === 'render') {
    if (shouldSync) {
      runSync();
    }
  } else {
    if (shouldSync && isFirstRender) {
      runSync(false);
    }

    // eslint-disable-next-line react-hooks/rules-of-hooks
    useIsomorphicLayoutEffect(() => {
      if (shouldSync && !isFirstRender) {
        runSync();
      }
    }, [shouldSync, value, path, store]);
  }
}

function useStoreSync<TState extends object>(
  path: undefined,
  value: TState | Partial<TState>,
  options?: UseStoreSyncOptions<TState, TState>
): void;

function useStoreSync<TState extends object, P extends PathOf<TState>>(
  path: P | ((state: TState) => P),
  value: PathValue<TState, P>,
  options?: UseStoreSyncOptions<PathValue<TState, P>, TState>
): void;

function useStoreSync<TState extends object, const Paths extends ReadonlyArray<PathOf<TState>>>(
  paths: Paths,
  values: PathValues<TState, Paths>,
  options?: UseStoreSyncMultiOptions<TState>
): void;

function useStoreSync<TState extends object>(
  paths: ReadonlyArray<PathOrFn<TState>>,
  values: readonly unknown[],
  options?: UseStoreSyncMultiOptions<TState>
): void;

function useStoreSync<TState extends object, P extends PathOf<TState>>(
  pathOrPaths: P | ((state: TState) => P) | ReadonlyArray<PathOrFn<TState>> | undefined,
  value: PathValue<TState, P> | TState | readonly unknown[],
  options: UseStoreSyncOptions<any, any> | UseStoreSyncMultiOptions<TState> = {}
): void {
  const syncOptions = options as UseStoreSyncOptions<any, any>;
  const store = useResolvedStore(syncOptions.store, 'useStoreSync', syncOptions.storeId);

  if (Array.isArray(pathOrPaths)) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useStoreSyncMulti(
      store,
      pathOrPaths as ReadonlyArray<PathOrFn<TState>>,
      value as readonly unknown[],
      options as UseStoreSyncMultiOptions<TState>
    );
    return;
  }

  // eslint-disable-next-line react-hooks/rules-of-hooks
  useStoreSyncSingle(
    store,
    pathOrPaths as P | ((state: TState) => P) | undefined,
    value as PathValue<TState, P> | TState,
    options as UseStoreSyncOptions<PathValue<TState, P> | TState, any>
  );
}

export default useStoreSync;
