import { isDisabled } from './isDisabled';
import getByPath from '../helpers/getByPath';
import isPathAffected from '../helpers/isPathAffected';

import type { MiddlewareOptions, PathOf, StoreApi, StoreMiddleware } from '../types';

export type PersistStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

export type PersistTarget = PersistStorage | 'local' | 'session';

// A fixed target, or a resolver read per operation so the destination — or whether to persist at all (`false`) —
// can depend on state.
export type PersistTargetOption<TState extends object> = PersistTarget | ((state: TState) => PersistTarget | false);

export type PersistOptions<TState extends object> = MiddlewareOptions<TState> & {
  key: string;
  storage?: PersistTargetOption<TState>;
  // Persist only these subtrees and rehydrate each in place. Takes precedence over `partialize`.
  paths?: ReadonlyArray<PathOf<TState>>;
  partialize?: (state: TState) => Partial<TState>;
  // `paths` mode's `partialize`: what is written for one path — its value, unless this says otherwise. Leaves a part
  // of a persisted subtree out (a secret, a value meant to start fresh) without persisting each sibling separately.
  partializePath?: (path: PathOf<TState>, value: unknown, state: TState) => unknown;
  version?: number;
  migrate?: (persisted: unknown, version: number) => unknown;
  // Not used in `paths` mode, where each path is restored at its own location — see `mergePath`.
  merge?: (persisted: Partial<TState>, current: TState) => Partial<TState>;
  // `paths` mode's `merge`: what a stored value becomes when it is put back at its path, given the value the path holds
  // at that moment. Without it the stored value replaces the path whole, so a key the app has added since — a new
  // default — is gone after the first restore of an older entry, and so is anything written before the restore.
  mergePath?: (path: PathOf<TState>, persisted: unknown, current: unknown, state: TState) => unknown;
  // When the storage is written: after `each` change (the default), or once a `tick` — every change of one synchronous
  // run gathered into one `setItem`, written in a microtask, before the page can be hidden (`pagehide`) and when the
  // store is destroyed. It only removes work, but it moves when storage is written, so it is asked for. A write that
  // fails then (a full quota) is reported to the store's `onError` once, until one succeeds.
  writes?: 'each' | 'tick';
};

const resolveStorage = (target: PersistTarget = 'local'): PersistStorage | undefined => {
  if (typeof target !== 'string') {
    return target;
  }

  try {
    // SSR / non-browser: `globalThis.*Storage` is `undefined`, so the caller skips persistence. Accessing it can also
    // throw (sandboxed iframes, some privacy modes) rather than being undefined, hence the try/catch.
    return target === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
  } catch {
    return undefined;
  }
};

type Envelope = { version: number; state: unknown };

// Mirrors the store to a key/value storage and rehydrates on creation. Place it first in `middlewares` so it hydrates
// before logger/history observe anything.
export const persistMiddleware = <TState extends object>(options: PersistOptions<TState>): StoreMiddleware<TState> => {
  const {
    key,
    storage: target,
    paths,
    partialize,
    partializePath,
    version = 0,
    migrate,
    merge,
    mergePath,
    writes = 'each',
    enabled
  } = options;
  const dynamicTarget = typeof target === 'function' ? target : undefined;
  const staticStorage = typeof target === 'function' ? undefined : resolveStorage(target);

  // A fixed target that isn't reachable skips the whole middleware; a dynamic one is resolved per operation instead.
  if (!dynamicTarget && !staticStorage) {
    return () => undefined;
  }

  const storageFor = (state: TState): PersistStorage | undefined => {
    if (!dynamicTarget) {
      return staticStorage;
    }

    const resolved = dynamicTarget(state);

    return resolved ? resolveStorage(resolved) : undefined;
  };

  const buildPayload = (state: TState): unknown => {
    if (paths) {
      const fragment: Record<string, unknown> = {};
      for (const path of paths) {
        const value = getByPath(state, path);
        fragment[path] = partializePath ? partializePath(path, value, state) : value;
      }

      return fragment;
    }

    return partialize ? partialize(state) : state;
  };

  const write = (api: StoreApi<TState>): void => {
    const state = api.getState();
    const storage = storageFor(state);
    if (!storage) {
      return;
    }

    const payload: Envelope = { version, state: buildPayload(state) };
    storage.setItem(key, JSON.stringify(payload));
  };

  // `onChange` observes EVERY committed change. In `paths` mode, only persisted subtrees matter — writing on
  // unrelated changes is wasteful and, worse, can clobber the stored value with a not-yet-hydrated one during boot.
  const affectsPersisted = (changedPath: PathOf<TState> | undefined): boolean =>
    !paths || paths.some(path => isPathAffected(changedPath, path));

  return (api, { reportError }) => {
    if (isDisabled(enabled, api.getState())) {
      return;
    }

    let hydrated = false;
    /** A gathered write waits for its microtask; `failing` keeps a storage that refuses from being reported per tick. */
    let pending = false;
    let failing = false;
    // The page whose hiding flushes a gathered write — none on a server, where nothing is hidden.
    const page = typeof window === 'undefined' ? undefined : window;
    const flush = (): void => {
      if (!pending) {
        return;
      }

      pending = false;
      page?.removeEventListener('pagehide', flush);
      try {
        write(api);
        failing = false;
      } catch (error) {
        if (!failing) {
          failing = true;
          reportError(error);
        }
      }
    };
    const gather = (): void => {
      if (pending) {
        return;
      }

      pending = true;
      // Listened to only while a write waits: a page hidden in the same task loses nothing, and no store that is gone
      // is held by the window.
      page?.addEventListener('pagehide', flush);
      queueMicrotask(flush);
    };

    // Restore once a storage is resolvable. A dynamic `storage` can be unavailable at mount (a setting that picks or
    // gates it loads after the store), so `onChange` — which runs after each commit — retries until it can. Restoring
    // there is safe to do synchronously: nexus change-listeners are depth-counted, so the restore's own write nests
    // cleanly without needing to defer.
    const restore = (): void => {
      if (hydrated) {
        return;
      }

      const storage = storageFor(api.getState());
      if (!storage) {
        return;
      }

      hydrated = true;
      const raw = storage.getItem(key);
      if (!raw) {
        return;
      }

      let envelope: Envelope | undefined;
      try {
        envelope = JSON.parse(raw) as Envelope;

        /**
         * A version the caller did not write, and no way to read it: leave it alone and start from the initial state.
         *
         * `version` exists to say "the shape changed". Applying a payload written under a shape this build does not
         * understand is the one thing the option cannot be for — and it fails silently, because the values still LAND:
         * a list of strings restored into a build that now stores records renders a row per entry with nothing in it,
         * and every control on those rows addresses a field that is not there.
         *
         * Not removed, deliberately. The payload is readable, just not by this build — a later one that ships a
         * `migrate` can still make sense of it, and the next commit overwrites it with the current version anyway.
         */
        const stale = envelope.version !== version;
        if (stale && !migrate) {
          return;
        }

        const persisted = stale && migrate ? migrate(envelope.state, envelope.version) : envelope.state;

        if (paths) {
          const fragment = persisted as Record<string, unknown>;
          api.batch(() => {
            for (const path of paths) {
              if (path in fragment) {
                const value = mergePath
                  ? mergePath(path, fragment[path], getByPath(api.getState(), path), api.getState())
                  : fragment[path];
                api.setState(path, value as never);
              }
            }
          });
        } else {
          // A full-state `setState` shallow-merges the partial at runtime; the type demands the whole shape, so cast.
          const next = persisted as Partial<TState>;
          api.setState(undefined, (merge ? merge(next, api.getState()) : next) as TState);
        }
      } catch (error) {
        if (!envelope) {
          storage.removeItem(key);

          return;
        }

        // What failed is the code around the payload — `migrate`, a merge, a subscriber told of the restore — so it stays,
        // for a build that gets it right. With no `onError` to take it, it goes to the console: a page opens all the same.
        try {
          reportError(error);
        } catch {
          console.error('[persist]', key, error);
        }
      }
    };

    return {
      // Runs after React mount (or synchronously standalone) to avoid SSR/client hydration mismatches.
      hydrate: restore,
      onChange: change => {
        restore();

        if (affectsPersisted(change.path)) {
          if (writes === 'tick') {
            gather();
          } else {
            write(api);
          }
        }
      },
      ...(writes === 'tick' ? { onDestroy: flush } : {})
    };
  };
};
