import { deleteByPath, UNCHANGED, writeByPath } from './writeByPath';
import { isDev } from '../../env';
import getByPath from '../../helpers/getByPath';
import parsePath from '../../helpers/parsePath';
import setByPath from '../../helpers/setByPath';
import { CANCEL } from '../../types';

import type FreshnessRegistry from './FreshnessRegistry';
import type PathTrie from './PathTrie';
import type Subscribers from './Subscribers';
import type {
  ChangeListener,
  Listener,
  PathOf,
  PathValue,
  SetState,
  SetStateOptions,
  StoreApi,
  StoreErrorReporter,
  WriteInterceptor
} from '../../types';

const NO_ERROR: unique symbol = Symbol('no-error');

// Runs every callback even if some throw (the `try` only re-enters on a throw, so the no-error path pays nothing) and
// returns the first error, or `NO_ERROR`, for the caller to route.
const runIsolated = <A>(items: ArrayLike<(arg: A) => void>, arg: A, count: number): unknown => {
  let i = 0;
  let error: unknown = NO_ERROR;
  while (i < count) {
    try {
      for (; i < count; i++) {
        items[i](arg);
      }
    } catch (err) {
      if (error === NO_ERROR) {
        error = err;
      }

      i++;
    }
  }

  return error;
};

// `obj['__proto__'] = x` hits the prototype setter rather than creating an own property, so a `__proto__` path segment
// would swap a state object's prototype and inject phantom keys.
const PROTO_KEY = '__proto__';

// Structural ownership: every segment exists as an own property locally, so an explicit `undefined` the child owns
// stays local while a path it never declared delegates to the parent.
const ownsPath = (state: object, segments: readonly string[]): boolean => {
  let current: unknown = state;
  for (let i = 0, n = segments.length; i < n; i++) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segments[i])) {
      return false;
    }

    current = (current as Record<string, unknown>)[segments[i]];
  }

  return true;
};

export type SetStateDeps<TState extends object> = {
  getOwnState: () => TState;
  getOwnSnapshot: () => TState;
  // `isShared` (the default) says somebody else may hold `next` — a change listener is given it — so it has to be copied
  // before a later write mutates it in place.
  setOwnState: (next: TState, isShared?: boolean) => void;
  // The live state was handed to a caller's function without being replaced: the next in-place write copies it first.
  shareOwnState?: () => void;
  mutateOwnKey: (key: string, value: unknown) => void;
  // Removes an own top-level key in place (the `unmount` counterpart of `mutateOwnKey`), so an unmounted path leaves
  // no lingering `undefined` entry.
  deleteOwnKey: (key: string) => void;
  parent: StoreApi<TState> | undefined;
  listeners: Subscribers<Listener>;
  changeListeners: Subscribers<ChangeListener<TState>>;
  pathListeners: PathTrie;
  interceptors: WriteInterceptor<TState>[];
  // Paths this scope refuses to mutate. A write to a read-only path — or to an ancestor/descendant of one — throws in
  // dev (surfacing the bug) and is silently dropped in production. Empty (the default) skips the check entirely.
  readOnly: ReadonlyArray<string>;
  // Where a `ttl` write is recorded. Only the scope that commits the write records it, so a delegated write's
  // freshness lives beside its value.
  freshness: FreshnessRegistry;
  reportError: StoreErrorReporter<TState>;
  // Invalidate scoped descendants' cached reads after every commit. Detached scopes don't receive
  // subscriber notifications, so they rely on this invalidation channel to keep their cache correct.
  invalidateDescendants: () => void;
  // Dev-only: a write this scope doesn't own is delegated to the parent. Reported so sibling scopes delegating the
  // same path can be flagged. Undefined in production.
  onDelegateToParent?: (path: string) => void;
};

export type SetStateApi<TState extends object> = {
  setState: SetState<TState>;
  batch: <R>(fn: () => R) => R;
};

export function createSetState<TState extends object>(deps: SetStateDeps<TState>): SetStateApi<TState> {
  const {
    getOwnState,
    getOwnSnapshot,
    setOwnState,
    shareOwnState,
    mutateOwnKey,
    deleteOwnKey,
    parent,
    listeners,
    pathListeners,
    changeListeners,
    interceptors,
    readOnly,
    freshness,
    reportError,
    invalidateDescendants,
    onDelegateToParent
  } = deps;

  // A write to `path` violates read-only when it targets a protected path, a descendant of one (would mutate inside
  // it), or an ancestor of one (would replace the protected subtree). Only consulted when `readOnly` is non-empty.
  const violatesReadOnly = (path: string): boolean => {
    for (let i = 0, n = readOnly.length; i < n; i++) {
      const r = readOnly[i];
      if (path === r || path.startsWith(`${r}.`) || r.startsWith(`${path}.`)) {
        return true;
      }
    }

    return false;
  };

  // Enforces the read-only contract: throws in dev to surface the offending write, drops it silently in production.
  // Returns true when the caller should abort the write.
  const rejectedByReadOnly = (path: string): boolean => {
    if (readOnly.length === 0 || !violatesReadOnly(path)) {
      return false;
    }

    if (isDev) {
      throw new Error(`@plitzi/nexus: refused to write to read-only path "${path}"`);
    }

    return true;
  };

  // A failure no `onError` took (`reportError` threw it back), held until the commit it interrupted has told everyone:
  // the state is already written, so a listener that throws must not leave the others showing the old one. Each commit
  // holds its own, between `open` and `settle`, so a write made by a listener raises only its own. Not a wrapper around
  // `setState`: a frame more per write is that much less a listener can write from inside another's.
  let unhandled: unknown = NO_ERROR;
  const open = (): unknown => {
    const outer = unhandled;
    unhandled = NO_ERROR;

    return outer;
  };

  const settle = (outer: unknown): void => {
    const own = unhandled;
    unhandled = outer;
    if (own !== NO_ERROR) {
      throw own;
    }
  };

  const guard = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      unhandled = unhandled === NO_ERROR ? err : unhandled;
    }
  };

  const report: StoreErrorReporter<TState> = (error, phase, path) => guard(() => reportError(error, phase, path));

  // Runs interceptors in order, each seeing the previous one's result. Returns the final value, or `CANCEL` if any
  // aborted; a thrown interceptor is reported and fails the write closed (its validation outcome is unknown).
  const runInterceptors = (path: PathOf<TState> | undefined, value: unknown, prev: unknown): unknown => {
    let current = value;
    for (let i = 0, n = interceptors.length; i < n; i++) {
      let result: unknown;
      try {
        result = interceptors[i]({ path, value: current, prev });
      } catch (err) {
        reportError(err, 'beforeChange', path);

        return CANCEL;
      }

      if (result === CANCEL) {
        return CANCEL;
      }

      if (result !== undefined) {
        current = result;
      }
    }

    return current;
  };

  // A write replaces the subtree at `path`, so the freshness records inside it described values that are gone: a
  // `ttl` write replaces them with its own, any other write leaves the path with none — stale, like any value nobody
  // said how long stays current. Records above the path are kept: a change inside a current value leaves it current.
  const stamp = (path: string, ttl: number | undefined, silent: boolean): void => {
    if (ttl !== undefined) {
      guard(() => freshness.record(path, ttl, Date.now(), silent));
    } else if (freshness.size > 0) {
      guard(() => freshness.drop(path, silent));
    }
  };

  // Inside `batch(fn)` writes still apply immediately (reads see them), but listener wakes are buffered here and
  // fired once at the end, deduplicated — so N writes touching the same subscriber re-render it once. The single
  // `batchDepth` check per `notify` keeps the un-batched hot path free.
  //
  // What is kept is the lists to wake and how many of each were listening, each list held in its notifying state until
  // the flush: one unsubscribed meanwhile leaves a tombstone, so it is not called and nobody's place shifts.
  let batchDepth = 0;
  let pendingWakes = new Map<Subscribers<Listener>, number>();

  const notify = (subs: Subscribers<Listener>, path: string | undefined): void => {
    const { items } = subs;
    if (items.length === 0) {
      return;
    }

    if (batchDepth > 0) {
      if (!pendingWakes.has(subs)) {
        subs.begin();
      }

      pendingWakes.set(subs, items.length);

      return;
    }

    subs.begin();
    try {
      const err = runIsolated(items, path, items.length);
      if (err !== NO_ERROR) {
        report(err, 'notify', path as PathOf<TState> | undefined);
      }
    } finally {
      subs.end();
    }
  };

  const flushBatch = (): void => {
    const wakes = pendingWakes;
    pendingWakes = new Map();
    const called = new Set<Listener>();
    const outer = open();
    wakes.forEach((count, subs) => {
      for (let i = 0; i < count; i++) {
        const listener = subs.items[i];
        if (!called.has(listener)) {
          called.add(listener);
          guard(listener);
        }
      }

      subs.end();
    });

    try {
      settle(outer);
    } catch (err) {
      reportError(err, 'notify', undefined);
    }
  };

  const batch = <R>(fn: () => R): R => {
    batchDepth++;
    try {
      return fn();
    } finally {
      batchDepth--;
      if (batchDepth === 0 && pendingWakes.size > 0) {
        flushBatch();
      }
    }
  };

  const emitChange = (path: PathOf<TState> | undefined, prev: TState, next: TState): void => {
    const prevValue = path === undefined ? prev : getByPath(prev, path);
    const nextValue = path === undefined ? next : getByPath(next, path);
    const change = { path, prev, next, prevValue, nextValue };
    const { items } = changeListeners;
    changeListeners.begin();
    try {
      const err = runIsolated(items, change, items.length);
      if (err !== NO_ERROR) {
        report(err, 'onChange', path);
      }
    } finally {
      changeListeners.end();
    }
  };

  // Wakes listeners at every ancestor of the changed path: uses the trie to walk segments without allocating prefix
  // strings.
  const wakeAncestors = (changedPath: string, segments: readonly string[]): void => {
    pathListeners.walkAncestors(segments, subs => notify(subs, changedPath));
  };

  // Wakes descendants whose own value changed, so a sibling edit doesn't wake them. Works with cached segment
  // arrays from `parsePath` instead of string slices — base is at `segmentOffset` depth from each descendant.
  const wakeChangedDescendants = (
    changedPath: string,
    prevBase: unknown,
    nextBase: unknown,
    segmentOffset: number
  ): void => {
    const descendants = pathListeners.getDescendants(changedPath);
    if (!descendants) {
      return;
    }

    // Over a copy: a listener that subscribes to its path again re-inserts it, and the live set would reach it again,
    // for ever.
    for (const descendant of [...descendants]) {
      const arr = pathListeners.direct.get(descendant);
      if (!arr) {
        continue;
      }

      const relative = parsePath(descendant).slice(segmentOffset);
      if (getByPath(prevBase, relative as never) !== getByPath(nextBase, relative as never)) {
        notify(arr, changedPath);
      }
    }
  };

  // Cold path: non-string paths and whole-state merges. With no single changed path to walk, it wakes by diffing
  // every registered path.
  const handleFallback = <P extends PathOf<TState>>(
    path: P | undefined,
    value:
      | PathValue<TState, P>
      | ((prev: PathValue<TState, P>) => PathValue<TState, P>)
      | TState
      | ((prev: TState) => TState),
    prevState: TState,
    canPropagate: boolean,
    isUpdater: boolean
  ): void => {
    const prevValue: unknown = path ? getByPath(prevState, path) : undefined;
    let resolvedValue: unknown = path
      ? isUpdater
        ? (value as (prev: PathValue<TState, P>) => PathValue<TState, P>)(prevValue as PathValue<TState, P>)
        : value
      : undefined;

    if (path && interceptors.length > 0) {
      const intercepted = runInterceptors(path, resolvedValue, prevValue);
      if (intercepted === CANCEL) {
        return;
      }

      resolvedValue = intercepted;
    }

    if (path && prevValue === resolvedValue) {
      return;
    }

    if (path) {
      // Resolving the value may have written elsewhere (an updater, an interceptor): build on what is there now.
      prevState = getOwnState();
    } else {
      // The updater and the interceptors below are given the live state itself, and may keep it.
      shareOwnState?.();
    }

    let nextState: TState = path
      ? setByPath(prevState, path, resolvedValue as PathValue<TState, P>)
      : isUpdater
        ? (value as (prev: TState) => TState)(prevState)
        : { ...prevState, ...(value as Partial<TState>) };

    // A whole-state write (`path === undefined`) intercepts the full next state, so a permission/validation
    // middleware can reject or replace the entire replacement.
    if (!path && interceptors.length > 0) {
      const intercepted = runInterceptors(undefined, nextState, prevState);
      if (intercepted === CANCEL) {
        return;
      }

      nextState = intercepted as TState;
    }

    if (nextState === prevState) {
      return;
    }

    // A whole-state (or array-path) write can't be gated by the entry-level read-only check, so diff each protected
    // path against the computed next state and reject the write when one would change.
    const violated = readOnly.find(
      candidate => getByPath(prevState, candidate as P) !== getByPath(nextState, candidate as P)
    );
    if (violated !== undefined && rejectedByReadOnly(violated)) {
      return;
    }

    const outer = open();
    if (freshness.size > 0) {
      // No single replaced subtree to name here, so every record whose value this write replaced goes.
      guard(() => freshness.dropChanged(prevState, nextState, !canPropagate));
    }

    setOwnState(nextState);
    // Before anyone is told: a scope below read from inside a listener must not answer from what it had cached.
    invalidateDescendants();
    if (changeListeners.length > 0) {
      emitChange(path, prevState, nextState);
    }

    if (canPropagate) {
      notify(listeners, path);
      // Over a copy, as in `wakeChangedDescendants`.
      for (const candidate of [...pathListeners.direct.keys()]) {
        const arr = pathListeners.direct.get(candidate);
        if (
          arr &&
          getByPath(prevState, candidate as PathOf<TState>) !== getByPath(nextState, candidate as PathOf<TState>)
        ) {
          notify(arr, path);
        }
      }
    }

    settle(outer);
  };

  const setState: SetState<TState> = <P extends PathOf<TState>>(
    path: P | undefined,
    value:
      | PathValue<TState, P>
      | ((prev: PathValue<TState, P>) => PathValue<TState, P>)
      | TState
      | ((prev: TState) => TState),
    options: SetStateOptions = {}
  ) => {
    const { canPropagate = true, unmount = false, raw = false, ttl } = options;
    let prevState = getOwnState();
    // A bare function is an updater; `raw` says this one is the value itself (a stored callback), so never call it.
    const isUpdater = !raw && typeof value === 'function';

    // Reject prototype-pollution paths before any write. The cheap substring gate keeps normal paths a single scan.
    // An array path, untyped but taken (`handleFallback`), reaches the same prototype setter.
    if (path?.includes(PROTO_KEY) && (typeof path !== 'string' || parsePath(path).includes(PROTO_KEY))) {
      throw new Error(`@plitzi/nexus: refused to write to unsafe path "${path}" (\`__proto__\` segment)`);
    }

    // Read-only paths are rejected before any delegation, so a child can't slip a protected write up to the parent.
    if (typeof path === 'string' && rejectedByReadOnly(path)) {
      return;
    }

    // A scope that doesn't structurally own the path delegates to the parent — so an explicit `undefined` on a key the
    // child owns stays local instead of leaking upward. `unmount` (and `canPropagate`) ride along to the owning scope.
    if (parent && typeof path === 'string') {
      const dot = path.indexOf('.');
      const owns = dot === -1 ? Object.hasOwn(prevState, path) : ownsPath(prevState, parsePath(path));
      if (!owns) {
        onDelegateToParent?.(path);
        parent.setState(path, value as PathValue<TState, P>, {
          canPropagate,
          unmount,
          raw,
          ttl
        });

        return;
      }
    }

    if (typeof path !== 'string') {
      handleFallback(path, value, prevState, canPropagate, isUpdater);

      return;
    }

    const singleSegment = path.indexOf('.') === -1;

    if (singleSegment) {
      if (unmount) {
        // Nothing to remove if the key was never present locally — treat as a no-op rather than a change.
        if (!Object.hasOwn(prevState, path)) {
          return;
        }

        const prevValue: unknown = (prevState as Record<string, unknown>)[path];
        // Interceptors still run (value `undefined`) so a read-only/validation middleware can veto the removal.
        if (interceptors.length > 0 && runInterceptors(path, undefined, prevValue) === CANCEL) {
          return;
        }

        const outer = open();
        stamp(path, undefined, !canPropagate);
        const prevSnapshot = changeListeners.length > 0 ? getOwnSnapshot() : undefined;
        deleteOwnKey(path);
        invalidateDescendants();
        if (prevSnapshot !== undefined) {
          emitChange(path, prevSnapshot, getOwnSnapshot());
        }

        if (canPropagate) {
          notify(listeners, path);
          if (pathListeners.size > 0) {
            const exact = pathListeners.direct.get(path);
            if (exact) {
              notify(exact, path);
            }

            wakeChangedDescendants(path, prevValue, undefined, 1);
          }
        }

        settle(outer);

        return;
      }

      // Mutate the live state in place (O(1), no top-level spread). Safe: snapshots are distinct clones, and this
      // rebinds a key rather than mutating any object already handed out.
      const prevValue: unknown = (prevState as Record<string, unknown>)[path];
      const resolvedValue: unknown = isUpdater
        ? (value as (prev: PathValue<TState, P>) => PathValue<TState, P>)(prevValue as PathValue<TState, P>)
        : value;

      let finalValue = resolvedValue;
      if (interceptors.length > 0) {
        const intercepted = runInterceptors(path, resolvedValue, prevValue);
        if (intercepted === CANCEL) {
          return;
        }

        finalValue = intercepted;
      }

      // Before the unchanged check: an answer identical to the one held still says whether it is current. And before
      // the wakes, so a subscriber reading freshness in response sees this write's.
      const outer = open();
      stamp(path, ttl, !canPropagate);

      if (prevValue === finalValue) {
        settle(outer);

        return;
      }

      const prevSnapshot = changeListeners.length > 0 ? getOwnSnapshot() : undefined;
      mutateOwnKey(path, finalValue);
      // Before anyone is told: a scope below read from inside a listener must not answer from what it had cached.
      invalidateDescendants();
      if (prevSnapshot !== undefined) {
        emitChange(path, prevSnapshot, getOwnSnapshot());
      }

      if (canPropagate) {
        notify(listeners, path);
        if (pathListeners.size > 0) {
          const exact = pathListeners.direct.get(path);
          if (exact) {
            notify(exact, path);
          }

          wakeChangedDescendants(path, prevValue, finalValue, 1);
        }
      }

      settle(outer);

      return;
    }

    // Multi-segment: immutable structural-sharing write that shares untouched subtrees.
    const segments = parsePath(path);
    let result: TState | typeof UNCHANGED;
    let outer: unknown;
    if (unmount) {
      // Interceptors still run (value `undefined`) so a read-only/validation middleware can veto the removal.
      if (interceptors.length > 0 && runInterceptors(path, undefined, getByPath(prevState, path)) === CANCEL) {
        return;
      }

      outer = open();
      stamp(path, undefined, !canPropagate);
      prevState = getOwnState();
      result = deleteByPath(prevState, segments) as TState | typeof UNCHANGED;
    } else if (interceptors.length > 0) {
      // Resolve the leaf up front so interceptors see a concrete value, then write the (possibly transformed) result
      // as a plain value rather than re-running a setter function.
      const prevValue: unknown = getByPath(prevState, path);
      const resolvedValue: unknown = isUpdater
        ? (value as (prev: PathValue<TState, P>) => PathValue<TState, P>)(prevValue as PathValue<TState, P>)
        : value;
      const intercepted = runInterceptors(path, resolvedValue, prevValue);
      if (intercepted === CANCEL) {
        return;
      }

      // Resolving the value may have written elsewhere (an interceptor that keeps a count): build on what is there now.
      prevState = getOwnState();
      result = writeByPath(prevState, path, segments, intercepted, false) as TState | typeof UNCHANGED;
    } else {
      result = writeByPath(prevState, path, segments, value, isUpdater) as TState | typeof UNCHANGED;
      const current = getOwnState();
      if (current !== prevState && result !== UNCHANGED) {
        // The updater wrote elsewhere while it ran: put its answer on what is there now, not on what it started from.
        prevState = current;
        result = writeByPath(prevState, path, segments, getByPath(result, path), false) as TState | typeof UNCHANGED;
      }
    }

    if (!unmount) {
      outer = open();
      stamp(path, ttl, !canPropagate);
    }

    if (result === UNCHANGED) {
      settle(outer);

      return;
    }

    const nextState = result;

    setOwnState(nextState, changeListeners.length > 0);
    invalidateDescendants();
    if (changeListeners.length > 0) {
      emitChange(path, prevState, nextState);
    }

    if (canPropagate) {
      notify(listeners, path);
      if (pathListeners.size > 0) {
        wakeAncestors(path, segments);
        wakeChangedDescendants(path, prevState, nextState, 0);
      }
    }

    settle(outer);
  };

  return { setState, batch };
}
