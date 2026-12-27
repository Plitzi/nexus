import { afterEach, describe, it, expect, vi } from 'vitest';

import { loggerMiddleware } from './loggerMiddleware';
import { persistMiddleware } from './persistMiddleware';
import createStore from '../createStore/createStore';

import type { PersistOptions, PersistStorage } from './persistMiddleware';

type State = { count: number; ui: { open: boolean } };
const initial = (): State => ({ count: 0, ui: { open: false } });

const memoryStorage = () => {
  const data = new Map<string, string>();
  let writes = 0;
  const storage: PersistStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
      writes++;
      data.set(key, value);
    },
    removeItem: key => void data.delete(key)
  };

  return { storage, data, writes: () => writes };
};

const seed = (data: Map<string, string>, key: string, envelope: unknown) => data.set(key, JSON.stringify(envelope));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('persist middleware — edge cases', () => {
  it('drops a corrupt payload and keeps the initial state', () => {
    const { storage, data } = memoryStorage();
    data.set('app', '{ not valid json');
    const store = createStore<State>(initial(), {
      middlewares: [persistMiddleware<State>({ key: 'app', storage })]
    });

    expect(store.getState()).toEqual(initial());
    expect(data.has('app')).toBe(false);
  });

  it('runs migrate when the persisted version differs', () => {
    const { storage, data } = memoryStorage();
    seed(data, 'app', { version: 0, state: { count: 1 } });

    const store = createStore<State>(initial(), {
      middlewares: [
        persistMiddleware<State>({
          key: 'app',
          storage,
          version: 1,
          migrate: persisted => ({
            count: (persisted as { count: number }).count + 100
          })
        })
      ]
    });

    expect(store.getState().count).toBe(101);
  });

  /**
   * `version` exists to say "the shape changed", so applying a payload written under a shape this build does not
   * understand is the one thing it cannot be for. It used to apply it anyway, and the failure is silent because the
   * values still LAND: a list of strings restored into a build that now stores records renders a row per entry with
   * nothing in it, and every control on those rows addresses a field that is not there.
   */
  it('ignores a stored payload from a version it cannot read', () => {
    const { storage, data } = memoryStorage();
    seed(data, 'app', { version: 5, state: { count: 7 } });

    const store = createStore<State>(initial(), {
      middlewares: [persistMiddleware<State>({ key: 'app', storage, version: 1 })]
    });

    expect(store.getState()).toEqual(initial());
  });

  /**
   * Ignored, not deleted. The payload is readable — just not by this build — so a later one that ships a `migrate`
   * can still make sense of it, and the next commit overwrites it with the current version regardless.
   */
  it('leaves the unreadable payload where it is', () => {
    const { storage, data } = memoryStorage();
    seed(data, 'app', { version: 5, state: { count: 7 } });

    createStore<State>(initial(), {
      middlewares: [persistMiddleware<State>({ key: 'app', storage, version: 1 })]
    });

    expect(JSON.parse(data.get('app') ?? 'null')).toEqual({ version: 5, state: { count: 7 } });
  });

  /** Only what cannot be read is dropped: a failure of the code around it says nothing against what is kept. */
  describe('a restore that fails', () => {
    const failure = new Error('not today');
    const fail = (): never => {
      throw failure;
    };

    const cases: Array<[string, Partial<PersistOptions<State>>, unknown]> = [
      ['`migrate`', { migrate: fail }, { version: 0, state: { count: 7 } }],
      ['`merge`', { merge: fail }, { version: 1, state: { count: 7 } }],
      ['`mergePath`', { paths: ['count'], mergePath: fail }, { version: 1, state: { count: 7 } }]
    ];

    it.each(cases)('keeps the payload when %s throws, and tells `onError`', (_name, options, envelope) => {
      const { storage, data } = memoryStorage();
      seed(data, 'app', envelope);
      const onError = vi.fn();

      const store = createStore<State>(initial(), {
        middlewares: [() => ({ onError }), persistMiddleware<State>({ key: 'app', storage, version: 1, ...options })]
      });

      expect(JSON.parse(data.get('app') ?? 'null')).toEqual(envelope);
      expect(store.getState()).toEqual(initial());
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ error: failure }));
    });

    it('tells an `onError` declared after it, once the restore waits for the mount', () => {
      const { storage, data } = memoryStorage();
      seed(data, 'app', { version: 0, state: { count: 7 } });
      const onError = vi.fn();
      const store = createStore<State>(initial(), {
        deferHydrate: true,
        middlewares: [persistMiddleware<State>({ key: 'app', storage, version: 1, migrate: fail }), () => ({ onError })]
      });

      store.hydrate?.();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(data.has('app')).toBe(true);
    });

    it('keeps the payload when a subscriber throws at what was restored', () => {
      const { storage, data } = memoryStorage();
      seed(data, 'app', { version: 1, state: { count: 7 } });
      let available = false;
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const store = createStore<State>(initial(), {
        middlewares: [
          persistMiddleware<State>({ key: 'app', storage: () => available && storage, version: 1, paths: ['count'] })
        ]
      });
      store.subscribePath('count', fail);
      available = true;

      store.setState('ui.open', true);

      expect(store.getState().count).toBe(7);
      expect(JSON.parse(data.get('app') ?? 'null')).toEqual({ version: 1, state: { count: 7 } });
    });

    it('does not break the page when nobody takes the failure: it goes to the console', () => {
      const { storage, data } = memoryStorage();
      seed(data, 'app', { version: 0, state: { count: 7 } });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const store = createStore<State>(initial(), {
        middlewares: [persistMiddleware<State>({ key: 'app', storage, version: 1, migrate: fail })]
      });

      expect(store.getState()).toEqual(initial());
      expect(data.has('app')).toBe(true);
      expect(logged).toHaveBeenCalledWith('[persist]', 'app', failure);
    });

    it('drops a payload that is JSON but holds no envelope', () => {
      const { storage, data } = memoryStorage();
      data.set('app', 'null');

      createStore<State>(initial(), { middlewares: [persistMiddleware<State>({ key: 'app', storage })] });

      expect(data.has('app')).toBe(false);
    });
  });

  it('still restores a payload whose version matches', () => {
    const { storage, data } = memoryStorage();
    seed(data, 'app', { version: 3, state: { count: 7 } });

    const store = createStore<State>(initial(), {
      middlewares: [persistMiddleware<State>({ key: 'app', storage, version: 3 })]
    });

    expect(store.getState().count).toBe(7);
  });

  it('persists only the partialized slice', () => {
    const { storage, data } = memoryStorage();
    const store = createStore<State>(initial(), {
      middlewares: [
        persistMiddleware<State>({
          key: 'app',
          storage,
          partialize: state => ({ count: state.count })
        })
      ]
    });

    store.setState('count', 3);

    const saved = JSON.parse(data.get('app') ?? 'null') as {
      state: Partial<State>;
    };
    expect(saved.state).toEqual({ count: 3 });
  });

  it('folds the persisted value through a custom merge on hydrate', () => {
    const { storage, data } = memoryStorage();
    seed(data, 'app', { version: 0, state: { count: 9 } });

    const store = createStore<State>(initial(), {
      middlewares: [
        persistMiddleware<State>({
          key: 'app',
          storage,
          merge: (persisted, current) => ({
            count: (persisted.count ?? 0) + current.count
          })
        })
      ]
    });

    expect(store.getState().count).toBe(9);
  });
});

describe('logger middleware — edge cases', () => {
  it('logs to console.log by default', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = createStore<State>(initial(), {
      middlewares: [loggerMiddleware<State>()]
    });

    store.setState('count', 1);

    expect(spy).toHaveBeenCalledWith('[store]', 'count', expect.anything());
    spy.mockRestore();
  });

  it('skips changes filtered out', () => {
    const sink = vi.fn();
    const store = createStore<State>(initial(), {
      middlewares: [
        loggerMiddleware<State>({
          filter: change => change.path !== 'count',
          sink
        })
      ]
    });

    store.setState('count', 1);
    expect(sink).not.toHaveBeenCalled();

    store.setState('ui.open', true);
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
