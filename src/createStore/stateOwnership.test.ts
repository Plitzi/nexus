import { describe, it, expect } from 'vitest';

import createStore from './createStore';
import { CANCEL } from '../types';

import type { StoreChange, StoreMiddleware } from '../types';

// Single-segment writes mutate the live state in place, so the store may only do that to an object nobody else holds.
// One a change listener or an updater was given is somebody else's. The initial state is the exception: it is taken as it
// is, unless it cannot be written.

type State = { count: number; user: { name: string } };
const initial = (): State => ({ count: 0, user: { name: 'ada' } });

describe('state ownership — the store never writes into an object it handed out', () => {
  it('accepts a frozen initial state', () => {
    const store = createStore<State>(Object.freeze(initial()));

    store.setState('count', 1);

    expect(store.getState().count).toBe(1);
  });

  it('leaves the object an updater returned for the whole state alone', () => {
    const store = createStore<State>(initial());
    const next: State = { count: 5, user: { name: 'grace' } };
    store.setState(undefined, () => next);

    store.setState('count', 6);

    expect(next.count).toBe(5);
    expect(store.getState().count).toBe(6);
  });

  it('leaves the previous state a whole-state updater was given alone, committed or not', () => {
    const store = createStore<State>(initial());
    const given: State[] = [];
    store.setState(undefined, prev => {
      given.push(prev);

      return prev;
    });

    store.setState('count', 1);

    expect(given[0].count).toBe(0);
  });

  it('leaves the previous state a cancelled whole-state write showed its interceptor alone', () => {
    const seen: State[] = [];
    const guard: StoreMiddleware<State> = () => ({
      beforeChange: ({ path, prev }) => {
        if (path !== undefined) {
          return undefined;
        }

        // A whole-state write hands the interceptor the whole previous state.
        seen.push(prev as State);

        return CANCEL;
      }
    });
    const store = createStore<State>(initial(), { middlewares: [guard] });
    store.setState(undefined, { count: 9, user: { name: 'x' } });

    store.setState('count', 1);

    expect(seen[0].count).toBe(0);
  });

  it('keeps the `next` a change listener was given as it was at that change', () => {
    const store = createStore<State>(initial());
    const changes: StoreChange<State>[] = [];
    store.subscribeChange(change => changes.push(change));

    store.setState('user.name', 'grace');
    store.setState('count', 1);

    expect(changes[0].next).toEqual({ count: 0, user: { name: 'grace' } });
    expect(changes[1].prev).toEqual({ count: 0, user: { name: 'grace' } });
    expect(changes[1].next).toEqual({ count: 1, user: { name: 'grace' } });
  });
});

describe('writes made while another write is being resolved are kept', () => {
  type Audited = { audit: { writes: number }; user: { name: string } };

  it('keeps what a `beforeChange` interceptor wrote elsewhere', () => {
    const audit: StoreMiddleware<Audited> = api => ({
      beforeChange: ({ path }) => {
        if (path !== 'audit.writes') {
          api.setState('audit.writes', n => n + 1);
        }
      }
    });
    const store = createStore<Audited>({ audit: { writes: 0 }, user: { name: 'ada' } }, { middlewares: [audit] });

    store.setState('user.name', 'grace');
    expect(store.getState()).toEqual({ audit: { writes: 1 }, user: { name: 'grace' } });

    store.setState('user.name', undefined as never, { unmount: true });
    expect(store.getState()).toEqual({ audit: { writes: 2 }, user: {} });
  });

  it('keeps what an updater wrote elsewhere', () => {
    const store = createStore<Audited>({ audit: { writes: 0 }, user: { name: 'ada' } });

    store.setState('user.name', name => {
      store.setState('audit.writes', 1);

      return `${name}!`;
    });

    expect(store.getState()).toEqual({ audit: { writes: 1 }, user: { name: 'ada!' } });
  });
});
