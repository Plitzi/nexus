import { overlaps } from './FreshnessRegistry';
import { NO_ERROR } from './Subscribers';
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

  // Enforces the read-only contract on a write to a protected path, a descendant of one (would mutate inside it) or an
  // ancestor of one (would replace the protected subtree): throws in dev to surface it, drops it silently in production.
  // Returns true when the caller should abort the write.
  const rejectedByReadOnly = (path: string): boolean => {
    if (!readOnly.some(protectedPath => overlaps(path, protectedPath))) {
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
    if (ttl !== undefined || freshness.size > 0) {
      guard(() => (ttl === undefined ? freshness.drop(path, silent) : freshness.record(path, ttl, Date.now(), silent)));
    }
  };

  // Inside `batch(fn)` writes still apply immediately (reads see them), but listener wakes are buffered here and
  // fired once at the end, deduplicated — so N writes touching the same subscriber re-render it once. The single
  // `batchDepth` check per `notify` keeps the un-batched hot path free.
  //
  // What is kept is the lists to wake and how many of each were listening (`held`), each list in its notifying state
  // until the flush: one unsubscribed meanwhile leaves a tombstone, so it is not called and nobody's place shifts.
  let batchDepth = 0;
  let pendingWakes: Subscribers<Listener>[] = [];

  const notify = (subs: Subscribers<Listener>, path: string | undefined): void => {
    if (subs.items.length === 0) {
      return;
    }

    if (batchDepth > 0) {
      if (subs.held === 0) {
        subs.begin();
        pendingWakes.push(subs);
      }

      subs.held = subs.items.length;

      return;
    }

    const err = subs.tell(path);
    if (err !== NO_ERROR) {
      report(err, 'notify', path as PathOf<TState> | undefined);
    }
  };

  const flushBatch = (): void => {
    const wakes = pendingWakes;
    pendingWakes = [];
    // Taken before anyone is called: a listener's own batch may put one of these lists off again.
    const counts = wakes.map(subs => {
      const count = subs.held;
      subs.held = 0;

      return count;
    });
    const called = new Set<Listener>();
    const outer = open();
    wakes.forEach((subs, index) => {
      for (let i = 0; i < counts[index]; i++) {
        const { size } = called;
        called.add(subs.items[i]);
        if (called.size > size) {
          guard(subs.items[i]);
        }
      }

      subs.end();
    });

    const err = unhandled;
    unhandled = outer;
    if (err !== NO_ERROR) {
      reportError(err, 'notify', undefined);
    }
  };

  const batch = <R>(fn: () => R): R => {
    batchDepth++;
    try {
      return fn();
    } finally {
      batchDepth--;
      if (batchDepth === 0 && pendingWakes.length > 0) {
        flushBatch();
      }
    }
  };

  const emitChange = (path: PathOf<TState> | undefined, prev: TState, next: TState): void => {
    // Of no path, the whole state.
    const err = changeListeners.tell({
      path,
      prev,
      next,
      prevValue: getByPath(prev, path as PathOf<TState>),
      nextValue: getByPath(next, path as PathOf<TState>)
    });
    if (err !== NO_ERROR) {
      report(err, 'onChange', path);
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
      pathListeners.walkChanged([], prevState, nextState, notify, path);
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

    // One segment is written by its key, with nothing to parse. An array path, untyped but taken (`handleFallback`), is
    // its own segments.
    const segments = typeof path === 'string' ? (path.indexOf('.') === -1 ? undefined : parsePath(path)) : path;
    if (segments ? segments.includes(PROTO_KEY) : path === PROTO_KEY) {
      throw new Error(`@plitzi/nexus: refused to write to unsafe path "${path}" (\`__proto__\` segment)`);
    }

    if (typeof path !== 'string') {
      handleFallback(path, value, prevState, canPropagate, !raw && typeof value === 'function');

      return;
    }

    // Read-only paths are rejected before any delegation, so a child can't slip a protected write up to the parent.
    if (readOnly.length > 0 && rejectedByReadOnly(path)) {
      return;
    }

    // A scope that doesn't structurally own the path delegates to the parent — so an explicit `undefined` on a key the
    // child owns stays local instead of leaking upward. `unmount` (and `canPropagate`) ride along to the owning scope.
    if (parent && !(segments ? ownsPath(prevState, segments) : Object.hasOwn(prevState, path))) {
      onDelegateToParent?.(path);
      parent.setState(path, value as PathValue<TState, P>, { canPropagate, unmount, raw, ttl });

      return;
    }

    // What is left by a removal is `undefined`, and nothing to keep current.
    const written: unknown = unmount ? undefined : value;
    const lasts = unmount ? undefined : ttl;
    // A bare function is an updater; `raw` says this one is the value itself (a stored callback), so never call it.
    const updater = !raw && typeof written === 'function' ? (written as (prev: unknown) => unknown) : undefined;

    // What the write leaves for the one ending below: the state a change listener is told it was, and what to walk from.
    let outer: unknown;
    let prevSnapshot: TState | undefined;
    let before: unknown;
    let after: unknown;
    if (!segments) {
      // Nothing to remove if the key was never present locally — treat as a no-op rather than a change.
      if (unmount && !Object.hasOwn(prevState, path)) {
        return;
      }

      // Mutate the live state in place (O(1), no top-level spread). Safe: snapshots are distinct clones, and this
      // rebinds a key rather than mutating any object already handed out.
      before = (prevState as Record<string, unknown>)[path];
      after = updater ? updater(before) : written;
      // They run for a removal too (value `undefined`), so a read-only/validation middleware can veto it.
      if (interceptors.length > 0) {
        after = runInterceptors(path, after, before);
        if (after === CANCEL) {
          return;
        }
      }

      // Before the unchanged check: an answer identical to the one held still says whether it is current. And before
      // the wakes, so a subscriber reading freshness in response sees this write's.
      outer = open();
      stamp(path, lasts, !canPropagate);

      if (!unmount && before === after) {
        settle(outer);

        return;
      }

      prevSnapshot = changeListeners.length > 0 ? getOwnSnapshot() : undefined;
      if (unmount) {
        after = undefined;
        deleteOwnKey(path);
      } else {
        mutateOwnKey(path, after);
      }
    } else {
      // Multi-segment: immutable structural-sharing write that shares untouched subtrees.
      let leaf = written;
      let isUpdater = updater !== undefined;
      if (interceptors.length > 0) {
        // Resolve the leaf up front so interceptors see a concrete value (`undefined` for a removal, which they can
        // veto), then write the (possibly transformed) result as a plain value rather than re-running a setter function.
        const prevValue: unknown = getByPath(prevState, path);
        leaf = runInterceptors(path, updater ? updater(prevValue) : written, prevValue);
        if (leaf === CANCEL) {
          return;
        }

        isUpdater = false;
        // Resolving the value may have written elsewhere (an interceptor that keeps a count): build on what is there now.
        prevState = getOwnState();
      }

      let result = unmount ? UNCHANGED : writeByPath(prevState, path, segments, leaf, isUpdater);
      outer = open();
      if (lasts !== undefined || freshness.size > 0) {
        // Whoever follows freshness is told here, and may write: shared, a write of theirs shows as another state below.
        shareOwnState?.();
        stamp(path, lasts, !canPropagate);
      }

      const current = getOwnState();
      if (unmount) {
        result = deleteByPath(current, segments);
      } else if (current !== prevState && result !== UNCHANGED) {
        // The updater, or whoever follows freshness, wrote elsewhere: put the answer on what is there now, not on what
        // it started from.
        result = writeByPath(current, path, segments, getByPath(result, path), false);
      }

      if (result === UNCHANGED) {
        settle(outer);

        return;
      }

      before = prevSnapshot = current;
      after = result;
      setOwnState(result as TState, changeListeners.length > 0);
    }

    // One ending for both, and no `return` of its own in the first: V8 counts a call by where it leaves the function,
    // and a write that left halfway was optimised after nearly three times the calls.
    //
    // Before anyone is told: a scope below read from inside a listener must not answer from what it had cached.
    invalidateDescendants();
    if (prevSnapshot && changeListeners.length > 0) {
      emitChange(path, prevSnapshot, getOwnSnapshot());
    }

    if (canPropagate) {
      notify(listeners, path);
      if (pathListeners.size > 0) {
        pathListeners.walkChanged(segments ?? path, before, after, notify, path);
      }
    }

    settle(outer);
  };

  return { setState, batch };
}
