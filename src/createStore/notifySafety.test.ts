import { describe, it, expect, vi } from 'vitest';

import createStore from './createStore';

// Mutating the subscriber list from inside a notification used to corrupt the live array (swap-pop reorders it
// mid-iteration). These lock in the safe behaviour: removals tombstone + compact, additions wait for the next pass.

type State = { n: number };

describe('notify safety — mutating subscribers mid-notification', () => {
  it('does not skip a sibling when a listener unsubscribes itself', () => {
    const store = createStore<State>({ n: 0 });
    const order: string[] = [];

    const offA = store.subscribe(() => {
      order.push('a');
      offA();
    });
    store.subscribe(() => order.push('b'));
    store.subscribe(() => order.push('c'));

    store.setState('n', 1);

    // a runs once and removes itself; b and c are NOT skipped despite the mid-loop removal.
    expect(order).toEqual(['a', 'b', 'c']);

    order.length = 0;
    store.setState('n', 2);
    expect(order).toEqual(['b', 'c']); // a is gone for good
  });

  it('does not call a later sibling that an earlier listener unsubscribes mid-notify', () => {
    const store = createStore<State>({ n: 0 });
    const calls: string[] = [];

    let offC: () => void = () => {};
    store.subscribe(() => {
      calls.push('a');
      offC();
    });
    store.subscribe(() => calls.push('b'));
    offC = store.subscribe(() => calls.push('c'));

    store.setState('n', 1);

    expect(calls).toEqual(['a', 'b']); // c was removed before the loop reached it, no double, no crash
  });

  it('does not call a listener added during the same notification', () => {
    const store = createStore<State>({ n: 0 });
    const calls: string[] = [];

    store.subscribe(() => {
      calls.push('a');
      store.subscribe(() => calls.push('late'));
    });

    store.setState('n', 1);
    expect(calls).toEqual(['a']);

    store.setState('n', 2);
    expect(calls).toEqual(['a', 'a', 'late']); // the late listener joins from the next notification on
  });

  it('keeps path subscribers consistent when one unsubscribes during a wake', () => {
    const store = createStore<State>({ n: 0 });
    const calls: string[] = [];

    const offFirst = store.subscribePath('n', () => {
      calls.push('first');
      offFirst();
    });
    store.subscribePath('n', () => calls.push('second'));

    store.setState('n', 1);
    expect(calls).toEqual(['first', 'second']);

    calls.length = 0;
    store.setState('n', 2);
    expect(calls).toEqual(['second']);
  });

  it('survives a listener that throws without leaving the list in a notifying state', () => {
    const store = createStore<State>({ n: 0 });
    let bCalls = 0;
    store.subscribe(() => {
      throw new Error('listener blew up');
    });
    store.subscribe(() => bCalls++);

    // The throw propagates, but `end()` still runs (finally), so the next write is clean.
    expect(() => store.setState('n', 1)).toThrow('listener blew up');

    const off = store.subscribe(() => {});
    off(); // a normal swap-pop removal must still work afterwards
    expect(() => store.setState('n', 2)).toThrow();
  });

  it('runs every listener even when an earlier one throws, then re-raises the error', () => {
    const store = createStore<State>({ n: 0 });
    const order: string[] = [];

    store.subscribe(() => {
      order.push('a');
      throw new Error('a blew up');
    });
    store.subscribe(() => order.push('b'));

    // A throwing listener does not starve the next one, and the error still surfaces to the caller.
    expect(() => store.setState('n', 1)).toThrow('a blew up');
    expect(order).toEqual(['a', 'b']);
  });

  it('store.destroy() from inside a listener does not crash and tombstones the rest', () => {
    const store = createStore<State>({ n: 0 });

    let destroyRan = false;
    store.subscribe(() => {
      if (!destroyRan) {
        destroyRan = true;
        store.destroy?.();
      }
    });
    const afterDestroy = vi.fn();
    store.subscribe(afterDestroy);

    // clear() during notification tombstones the remaining slots instead of truncating the array the loop walks,
    // so the pass finishes cleanly and the torn-down listener never fires.
    expect(() => store.setState('n', 1)).not.toThrow();
    expect(afterDestroy).not.toHaveBeenCalled();
  });

  it('keeps the notify counter consistent after destroy() from inside a listener', () => {
    const store = createStore<State>({ n: 0 });

    let destroyRan = false;
    store.subscribe(() => {
      if (!destroyRan) {
        destroyRan = true;
        store.destroy?.();
      }
    });

    store.setState('n', 1);

    // Had clear() reset `notifying` mid-pass, end() would have driven it negative and later removals during a
    // notify would swap-pop instead of tombstone. A fresh subscribe + write must still fire exactly once.
    const reSub = vi.fn();
    const unsub = store.subscribe(reSub);

    store.setState('n', 2);

    expect(reSub).toHaveBeenCalledTimes(1);

    unsub();
  });
});

describe('notify safety — subscribing again from inside a notification', () => {
  type Tree = { a: { b: number; c: number }; n: number };
  const tree = (): Tree => ({ a: { b: 0, c: 0 }, n: 0 });

  // Bounded, so a store that calls the listener again for ever fails the test instead of hanging it.
  const resubscribing = (subscribe: (listener: () => void) => () => void) => {
    const calls = { count: 0 };
    let off: () => void = () => {};
    const listener = () => {
      calls.count++;
      if (calls.count > 20) {
        return;
      }

      off();
      off = subscribe(listener);
    };
    off = subscribe(listener);

    return calls;
  };

  it('calls a path listener once on a whole-state write', () => {
    const store = createStore<Tree>(tree());
    const calls = resubscribing(listener => store.subscribePath('n', listener));

    store.setState(undefined, { ...tree(), n: 1 });

    expect(calls.count).toBe(1);
  });

  it('calls a descendant listener once when its ancestor is written', () => {
    const store = createStore<Tree>(tree());
    const calls = resubscribing(listener => store.subscribePath('a.b', listener));
    store.subscribePath('a.c', () => {});

    store.setState('a', { b: 1, c: 1 });

    expect(calls.count).toBe(1);
  });

  it('calls a scoped listener once when the parent writes the whole state or an ancestor', () => {
    const parent = createStore<Tree>(tree());
    const child = createStore<Tree>({}, { parent });
    const calls = resubscribing(listener => child.subscribePath('a.b', listener));
    child.subscribePath('a.c', () => {});

    parent.setState(undefined, { ...tree(), n: 1 });
    expect(calls.count).toBe(1);

    parent.setState('a', { b: 1, c: 1 });
    expect(calls.count).toBe(2);
  });
});

describe('notify safety — unsubscribing', () => {
  it('removes one subscription however many times its unsubscribe is called', () => {
    const store = createStore<State>({ n: 0 });
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.subscribe(listener);
    const offPath = store.subscribePath('n', listener);
    store.subscribePath('n', listener);

    off();
    off();
    offPath();
    offPath();
    store.setState('n', 1);

    expect(listener).toHaveBeenCalledTimes(2); // the full-state one and the path one still subscribed
  });

  it('does not call a path listener once the store is destroyed by a sibling', () => {
    const store = createStore<State>({ n: 0 });
    const after = vi.fn();
    store.subscribePath('n', () => store.destroy?.());
    store.subscribePath('n', after);

    store.setState('n', 1);

    expect(after).not.toHaveBeenCalled();
  });
});

describe('notify safety — a throwing listener and the rest of the commit', () => {
  it('still wakes path subscribers when a change listener or a full-state one throws, then re-raises', () => {
    const store = createStore<State>({ n: 0 });
    const onPath = vi.fn();
    const offChange = store.subscribeChange(() => {
      throw new Error('change blew up');
    });
    store.subscribePath('n', onPath);

    expect(() => store.setState('n', 1)).toThrow('change blew up');
    expect(onPath).toHaveBeenCalledTimes(1);

    offChange();
    store.subscribe(() => {
      throw new Error('listener blew up');
    });

    expect(() => store.setState('n', 2)).toThrow('listener blew up');
    expect(onPath).toHaveBeenCalledTimes(2);
  });

  it('wakes every path a scope listens to when one of its listeners throws', () => {
    const parent = createStore<State>({ n: 0 });
    const child = createStore<State>({}, { parent });
    const onPath = vi.fn();
    child.subscribe(() => {
      throw new Error('scoped listener blew up');
    });
    child.subscribePath('n', onPath);

    expect(() => parent.setState('n', 1)).toThrow('scoped listener blew up');
    expect(onPath).toHaveBeenCalledTimes(1);
  });

  it('raises the first error, and does not raise it into a write another listener makes', () => {
    type Pair = { a: number; b: number };
    const store = createStore<Pair>({ a: 0, b: 0 });
    let finished = false;
    store.subscribe(path => {
      if (path === 'a') {
        throw new Error('first');
      }
    });
    store.subscribePath('a', () => {
      store.setState('b', 1);
      finished = true;
      throw new Error('second');
    });

    expect(() => store.setState('a', 1)).toThrow('first');
    expect(finished).toBe(true);
    expect(() => store.setState('b', 2)).not.toThrow(); // nothing left over from the failed write
  });
});

describe('notify safety — a scope read from inside a notification', () => {
  type Nested = { n: number; a: { b: number } };

  it('reads the committed value in a detached scope, from any listener of its parent', () => {
    const parent = createStore<Nested>({ n: 0, a: { b: 0 } });
    const child = createStore<Nested>({}, { parent });
    const read = () => [child.getPath('n'), child.getPath('a.b')];
    read(); // cached
    const seen: unknown[] = [];
    parent.subscribeChange(() => seen.push(read()));
    parent.subscribe(() => seen.push(read()));

    parent.setState('n', 1);
    parent.setState('a.b', 1);

    expect(seen).toEqual([
      [1, 0],
      [1, 0],
      [1, 1],
      [1, 1]
    ]);
  });

  it('does not leave a scope reading the old value when a listener throws', () => {
    const parent = createStore<Nested>({ n: 0, a: { b: 0 } });
    const child = createStore<Nested>({}, { parent });
    expect(child.getPath('n')).toBe(0);
    parent.subscribe(() => {
      throw new Error('boom');
    });

    expect(() => parent.setState('n', 1)).toThrow('boom');

    expect(child.getPath('n')).toBe(1);
  });
});
