export type AnyListener = (...args: never[]) => void;

// A removed-while-notifying slot. Calling it is a harmless no-op, so the notify loop never has to branch.
const TOMBSTONE: AnyListener = () => {};

export const NO_ERROR: unique symbol = Symbol('no-error');

// The first failure nobody took, held so that everyone is told of a change before it is raised.
export class FirstFailure {
  private held: { error: unknown } | undefined;

  run(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.held ??= { error };
    }
  }

  raise(): void {
    const { held } = this;
    if (held) {
      this.held = undefined;
      throw held.error;
    }
  }
}

// A listener list that is safe to mutate from inside its own notification. A removal during an active notify can't
// be a swap-pop (that reorders the array the loop is walking, skipping or double-calling a sibling); instead the
// slot is tombstoned and the array is compacted once the outermost notify ends. Outside a notify, removal is a plain
// O(1) swap-pop and iteration is a tight indexed loop — no copy, no allocation on the hot path.
class Subscribers<F extends AnyListener> {
  readonly items: F[] = [];
  // How many were listening when a `batch` put this list off, for its flush to wake; none is waiting at 0.
  held = 0;
  private notifying = 0;
  private dead = 0;

  get length(): number {
    return this.items.length - this.dead;
  }

  add(listener: F): () => void {
    this.items.push(listener);
    // Once only: a second call would remove another subscription of the same function.
    let subscribed = true;

    return () => {
      if (subscribed) {
        subscribed = false;
        this.remove(listener);
      }
    };
  }

  remove(listener: F): void {
    const idx = this.items.indexOf(listener);
    if (idx === -1) {
      return;
    }

    if (this.notifying > 0) {
      this.items[idx] = TOMBSTONE as F;
      this.dead++;

      return;
    }

    const last = this.items.pop() as F;
    if (idx < this.items.length) {
      this.items[idx] = last;
    }
  }

  begin(): void {
    this.notifying++;
  }

  end(): void {
    if (--this.notifying === 0 && this.dead > 0) {
      this.compact();
    }
  }

  // Calls everyone with `arg` — or `cb` with each of them —, even when some throw, and returns the first error, or
  // `NO_ERROR`, for the caller to route: the inner `for` stays a tight walk, and the `try` only re-enters on a throw.
  // Nothing is allocated, and a frame is all it takes: how deep a listener can write from inside another's is counted
  // in them.
  tell(arg?: Parameters<F>[0], cb?: (listener: F) => void): unknown {
    // `F` takes one argument at most, `arg`, which its own parameter types.
    const items = this.items as unknown as Array<(arg: unknown) => void>;
    const n = items.length;
    let error: unknown = NO_ERROR;
    this.begin();
    for (let i = 0; i < n; i++) {
      try {
        for (; i < n; i++) {
          if (cb) {
            cb(this.items[i]);
          } else {
            items[i](arg);
          }
        }
      } catch (err) {
        error = error === NO_ERROR ? err : error;
      }
    }

    this.end();

    return error;
  }

  // The first error goes to `onError` (so a logger can record it) or is re-raised when none is given.
  forEach(cb: (listener: F) => void, onError?: (error: unknown) => void): void {
    const error = this.tell(undefined, cb);
    if (error !== NO_ERROR) {
      if (!onError) {
        throw error;
      }

      onError(error);
    }
  }

  clear(): void {
    // Clearing from inside a listener (e.g. `store.destroy()` mid-notification) must not truncate the array the
    // active loop is walking, nor reset `notifying` out from under the `begin`/`end` pair. Tombstone every slot
    // instead: remaining listeners become no-ops and the outermost `end()` compacts them away.
    if (this.notifying > 0) {
      const { items } = this;
      for (let i = 0, n = items.length; i < n; i++) {
        items[i] = TOMBSTONE as F;
      }

      this.dead = items.length;

      return;
    }

    this.items.length = 0;
    this.dead = 0;
  }

  private compact(): void {
    const { items } = this;
    let write = 0;
    for (let read = 0; read < items.length; read++) {
      if (items[read] !== TOMBSTONE) {
        items[write++] = items[read];
      }
    }

    items.length = write;
    this.dead = 0;
  }
}

export default Subscribers;
