import { afterEach, describe, it, expect } from 'vitest';

import createStore from './createStore';
import { setCodegenEnabled } from './helpers/writeByPath';

// Random programs run on the store and on a reference: the same rules written the slow, obvious way, every subscribed
// path read in both states on every write. What is optimised in the store (one walk of the subscription index, branches
// left when both states share them, writes in place) has to answer as it does, wake by wake and in the same order. The
// seeds are fixed, so a failure names the one to run again.
//
// A listener that subscribes while it is told, that throws, and `ttl` have tests of their own (`notifySafety`, `ttl`).

type State = Record<string, unknown>;
type Wake = (path?: string) => void;
type Change = { path?: string; prev: State; next: State; prevValue: unknown; nextValue: unknown };
type WriteOptions = { canPropagate?: boolean; unmount?: boolean };

type Store = {
  getState: () => State;
  getPath: (path: string) => unknown;
  setState: (path: string | undefined, value: unknown, options?: WriteOptions) => void;
  batch: (fn: () => void) => void;
  subscribe: (listener: Wake) => () => void;
  subscribePath: (path: string, listener: Wake) => () => void;
  subscribeChange: (listener: (change: Change) => void) => () => void;
};

const isObject = (value: unknown): value is State => typeof value === 'object' && value !== null;

const read = (state: unknown, path: string | undefined): unknown =>
  path === undefined
    ? state
    : path.split('.').reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), state);

const has = (state: unknown, path: string): boolean => {
  const keys = path.split('.');
  const holder = keys.length === 1 ? state : read(state, keys.slice(0, -1).join('.'));

  return isObject(holder) && Object.hasOwn(holder, keys[keys.length - 1]);
};

// The state with `edit` made on a copy of what holds the last key, and every container on the way to it copied.
const edited = (node: unknown, keys: string[], edit: (holder: State, key: string) => void): State => {
  // An array is copied as an array; its slots are written by their index, as an object's keys.
  const copy = (Array.isArray(node) ? node.slice() : { ...(isObject(node) ? node : {}) }) as State;
  const [key, ...rest] = keys;
  if (rest.length > 0) {
    copy[key] = edited(copy[key], rest, edit);
  } else {
    edit(copy, key);
  }

  return copy;
};

const removeKey = (holder: State, key: string): void => {
  if (Array.isArray(holder)) {
    holder.splice(Number(key), 1);
  } else {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete holder[key];
  }
};

const isMergeable = (value: unknown): value is State => isObject(value) && !Array.isArray(value);

// What a scope sees where its parent and itself hold something: its own, over what its parent has beside it.
const merged = (inherited: unknown, own: unknown): unknown => {
  if (!isMergeable(own) || !isMergeable(inherited)) {
    return own;
  }

  const result: State = { ...inherited };
  Object.keys(own).forEach(key => {
    result[key] = Object.hasOwn(inherited, key) ? merged(inherited[key], own[key]) : own[key];
  });

  return result;
};

// Who listens, in order. One that leaves while they are told keeps its place, empty, until everyone was; at any other
// time the last one takes it.
class Audience<T> {
  slots: Array<((arg?: T) => void) | undefined> = [];
  waiting = 0;
  private told = 0;

  get isEmpty(): boolean {
    return this.slots.every(slot => slot === undefined);
  }

  add(listener: (arg?: T) => void): () => void {
    this.slots.push(listener);

    return () => {
      const index = this.slots.indexOf(listener);
      if (index === -1) {
        return;
      }

      this.slots[index] = undefined;
      if (this.told === 0) {
        this.slots[index] = this.slots[this.slots.length - 1];
        this.slots.pop();
      }
    };
  }

  hold(): void {
    this.told++;
  }

  release(): void {
    this.told--;
    if (this.told === 0) {
      this.slots = this.slots.filter(slot => slot !== undefined);
    }
  }

  tell(arg?: T, count = this.slots.length): void {
    this.hold();
    for (let i = 0; i < count; i++) {
      this.slots[i]?.(arg);
    }

    this.release();
  }
}

const createReference = (initial: State, parent?: Store): Store => {
  let state = initial;
  let batches = 0;
  let put: Audience<string>[] = [];
  let leaveParent: (() => void) | undefined;
  const everyone = new Audience<string>();
  const changes = new Audience<Change>();
  // In the order they were subscribed to, which is the order they are woken in.
  const paths = new Map<string, Audience<string>>();

  const getState = (): State => (parent ? (merged(parent.getState(), state) as State) : state);
  const getPath = (path: string): unknown => {
    const own = read(state, path);

    // A path the scope holds nothing at is its parent's.
    return own === undefined ? parent?.getPath(path) : merged(parent?.getPath(path), own);
  };

  const wake = (audience: Audience<string> | undefined, path: string | undefined): void => {
    if (!audience?.slots.length) {
      return;
    }

    if (batches === 0) {
      audience.tell(path);

      return;
    }

    if (audience.waiting === 0) {
      audience.hold();
      put.push(audience);
    }

    audience.waiting = audience.slots.length;
  };

  // What holds the written path, the path, and what is below it when `isAffected` says so.
  const eachPath = (
    written: string | undefined,
    isAffected: (path: string) => boolean,
    tell: (audience: Audience<string> | undefined) => void
  ): void => {
    const keys = written?.split('.') ?? [];
    keys.forEach((_, index) => tell(paths.get(keys.slice(0, index + 1).join('.'))));
    [...paths.keys()]
      .filter(path => (written === undefined || path.startsWith(`${written}.`)) && isAffected(path))
      .forEach(path => tell(paths.get(path)));
  };

  const commit = (path: string | undefined, next: State, canPropagate: boolean): void => {
    const prev = state;
    state = next;
    changes.tell({ path, prev, next, prevValue: read(prev, path), nextValue: read(next, path) });
    if (canPropagate) {
      wake(everyone, path);
      eachPath(
        path,
        below => read(prev, below) !== read(next, below),
        audience => wake(audience, path)
      );
    }
  };

  const setState: Store['setState'] = (path, value, options = {}) => {
    const { canPropagate = true, unmount = false } = options;
    if (path !== undefined && parent && !has(state, path)) {
      parent.setState(path, value, options);

      return;
    }

    if (path !== undefined && unmount) {
      if (has(state, path)) {
        commit(path, edited(state, path.split('.'), removeKey), canPropagate);
      }

      return;
    }

    const before = read(state, path);
    const after = typeof value === 'function' ? (value as (prev: unknown) => unknown)(before) : value;
    if (path === undefined) {
      commit(path, (typeof value === 'function' ? after : { ...state, ...(after as State) }) as State, canPropagate);
    } else if (before !== after) {
      const next = edited(state, path.split('.'), (holder, key) => {
        holder[key] = after;
      });
      commit(path, next, canPropagate);
    }
  };

  const batch = (fn: () => void): void => {
    batches++;
    fn();
    batches--;
    if (batches === 0) {
      const flushed = put.map(audience => ({ audience, count: audience.waiting }));
      put = [];
      flushed.forEach(({ audience }) => {
        audience.waiting = 0;
      });
      flushed.forEach(({ audience, count }) => {
        audience.tell(undefined, count);
        audience.release();
      });
    }
  };

  const onParent: Wake = path => {
    everyone.tell(path);
    eachPath(
      path,
      () => true,
      audience => audience?.tell(path)
    );
    const now = getState();
    changes.tell({ path, prev: now, next: now, prevValue: undefined, nextValue: undefined });
  };

  // A scope listens to its parent for as long as somebody listens to it.
  const followParent = (): void => {
    if (everyone.isEmpty && changes.isEmpty && paths.size === 0) {
      leaveParent?.();
      leaveParent = undefined;
    } else {
      leaveParent ??= parent?.subscribe(onParent);
    }
  };

  const followed = (leave: () => void): (() => void) => {
    followParent();

    return () => {
      leave();
      followParent();
    };
  };

  return {
    getState,
    getPath,
    setState,
    batch,
    subscribe: listener => followed(everyone.add(listener)),
    subscribeChange: listener => followed(changes.add(change => listener(change as Change))),
    subscribePath: (path, listener) => {
      const audience = paths.get(path) ?? new Audience<string>();
      paths.set(path, audience);
      const leave = audience.add(listener);

      return followed(() => {
        leave();
        if (audience.isEmpty && paths.get(path) === audience) {
          paths.delete(path);
        }
      });
    }
  };
};

// mulberry32: the same numbers for the same seed, on any engine.
const createRandom = (seed: number) => {
  let a = seed;

  return (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const PATHS = ['a', 'b', 'c', 'z', 'a.x', 'a.y', 'a.x.z', 'b.list', 'b.list.0', 'b.list.1.n', 'c.k.v', 'd.e.f.g'];
// Only the scope has it, until it removes it.
const OWN_PATHS = ['own', 'own.v', 'own.k.v'];
const STEPS = 40;
// Writes the listeners of one step may make from inside one another.
const NESTED_WRITES = 10;

type Create = (initial: State, parent?: Store) => Store;

// Every wake and every state of one program, a line each: the kind first.
const run = (create: Create, seed: number): string[] => {
  const random = createRandom(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const upTo = (n: number): number => Math.floor(random() * n);
  const log: string[] = [];
  const note = (kind: string, ...details: unknown[]) => log.push(`${kind} ${JSON.stringify(details)}`);

  const root = create({ a: { x: { z: 1 }, y: 2 }, b: { list: [{ n: 1 }, { n: 2 }] }, c: { k: { v: 0 } } });
  const scope = create({ own: { v: 1, k: { v: 1 } } }, root);
  const leaves: Array<() => void> = [];
  let budget = 0;
  // With nobody on `subscribeChange` a top-level key is written into the live state, also when a listener writes it from
  // inside another write's wakes — which then compares with what is there now, and may tell a path below it once more
  // than it needs. The reference tells it once, so half of the programs observe changes, and the listeners of the other
  // half leave the top-level keys alone.
  const isObserved = seed % 2 === 0;
  let depth = 0;
  if (isObserved) {
    [root, scope].forEach(store => store.subscribeChange(({ path }) => note('change', 'observer', path)));
  }

  const valueFor = (path: string): unknown => {
    if (path === 'b.list') {
      return pick([[], [1, { n: upTo(3) }], [{ n: 1 }, { n: upTo(3) }], null]);
    }

    return pick<() => unknown>([
      () => upTo(4),
      () => upTo(4),
      () => ({ x: { z: upTo(3) }, y: upTo(2) }),
      () => ({ v: 1, k: { v: upTo(3) } }),
      // A branch the state already holds, by reference.
      () => root.getPath('a.x'),
      () => (prev: unknown) => (typeof prev === 'number' ? prev + upTo(2) : prev),
      () => (prev: unknown) => (isObject(prev) && !Array.isArray(prev) ? { ...prev, y: upTo(3) } : upTo(3)),
      () => null,
      () => undefined,
      () => 'text'
    ])();
  };

  const write = (): void => {
    const isScope = random() < 0.4;
    const store = isScope ? scope : root;
    const paths = isScope ? [...PATHS, ...OWN_PATHS, ...OWN_PATHS] : PATHS;
    const path = pick(isObserved || depth === 0 ? paths : paths.filter(candidate => candidate.includes('.')));
    const kind = random();
    if (kind < 0.7) {
      store.setState(path, valueFor(path));
    } else if (kind < 0.78) {
      store.setState(path, undefined, { unmount: true });
    } else if (kind < 0.84) {
      store.setState(path, valueFor(path), { canPropagate: false });
    } else if (kind < 0.92) {
      const value = valueFor('c');
      root.setState(undefined, (prev: State) => ({ ...prev, c: typeof value === 'function' ? null : value }));
    } else {
      root.setState(undefined, { a: { x: root.getPath('a.x'), y: upTo(3) }, z: upTo(2) });
    }
  };

  const batch = (): void => {
    pick([root, scope]).batch(() => {
      for (let left = 1 + upTo(4); left > 0; left--) {
        // Not from inside a listener: who subscribes while they are told has tests of its own.
        if (depth === 0 && random() < 0.25) {
          subscribe();
        } else {
          write();
        }
      }
    });
  };

  const subscribe = (): void => {
    const id = leaves.length;
    const isScope = random() < 0.4;
    const store = isScope ? scope : root;
    const temper = random();
    const react = (): void => {
      depth++;
      if (temper < 0.2 && budget > 0) {
        budget--;
        write();
      } else if (temper < 0.25 && budget > 0) {
        budget--;
        batch();
      } else if (temper < 0.35) {
        pick(leaves)();
      }

      depth--;
    };

    const kind = random();
    if (kind < 0.65) {
      const path = pick(isScope ? [...PATHS, ...OWN_PATHS] : PATHS);
      const onPath: Wake = changed => {
        note('path', id, path, changed, store.getPath(path), scope.getPath(path));
        react();
      };
      leaves.push(store.subscribePath(path, onPath));
    } else if (kind < 0.85) {
      const onAny: Wake = changed => {
        note('any', id, changed, store.getState());
        react();
      };
      leaves.push(store.subscribe(onAny));
    } else {
      const onChange = ({ path, prev, next, prevValue, nextValue }: Change): void => {
        // What a scope is told of its parent's change is the merge of both, which has tests of its own.
        note('change', id, path, ...(isScope ? [] : [prev, next, prevValue, nextValue]));
        react();
      };
      leaves.push(store.subscribeChange(onChange));
    }
  };

  for (let step = 0; step < STEPS; step++) {
    budget = NESTED_WRITES;
    const kind = random();
    if (kind < 0.35) {
      subscribe();
    } else if (kind < 0.42 && leaves.length > 0) {
      pick(leaves)();
    } else if (kind < 0.52) {
      batch();
    } else {
      write();
    }

    note('state', step, root.getState(), scope.getState());
  }

  return log;
};

const createNexus: Create = (initial, parent) =>
  // The program's paths are chosen at random, so no state type can name them; a parent is one this same function made.
  createStore<State>(initial, { parent: parent as never });

describe('createStore — against the reference', () => {
  afterEach(() => setCodegenEnabled(undefined));

  it.each([
    { writer: 'recursive', codegen: false, from: 1 },
    { writer: 'compiled', codegen: true, from: 10_001 }
  ])('wakes the same listeners, in the same order, with the $writer writer', ({ codegen, from }) => {
    setCodegenEnabled(codegen);
    const counts: Record<string, number> = {};

    for (let seed = from; seed < from + 400; seed++) {
      const expected = run(createReference, seed);
      const actual = run(createNexus, seed);
      const at = expected.findIndex((line, index) => line !== actual[index]);
      if (at !== -1 || actual.length !== expected.length) {
        const index = at === -1 ? expected.length : at;
        const around = (log: string[]) => log.slice(Math.max(0, index - 3), index + 1);

        expect({ seed, index, log: around(actual) }).toEqual({ seed, index, log: around(expected) });
      }

      expected.forEach(line => {
        const kind = line.slice(0, line.indexOf(' '));
        counts[kind] = (counts[kind] ?? 0) + 1;
      });
    }

    // Programs that woke nobody would agree on anything.
    expect(counts.path).toBeGreaterThan(5000);
    expect(counts.any).toBeGreaterThan(2000);
    expect(counts.change).toBeGreaterThan(2000);
  });
});
