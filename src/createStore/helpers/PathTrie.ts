import Subscribers from './Subscribers';
import getByPath from '../../helpers/getByPath';
import parsePath from '../../helpers/parsePath';

import type { Listener, Path } from '../../types';

class TrieNode {
  subscribers: Subscribers<Listener> | null = null;
  children: Map<string, TrieNode> | null = null;
  // What is subscribed to here, and when it first was: paths are woken in the order they were subscribed to.
  path = '';
  order = 0;

  constructor(
    readonly segment = '',
    readonly parent?: TrieNode
  ) {}
}

// Stands for a value that differs from any other, at every depth.
const ALL: unique symbol = Symbol('all');

const byOrder = (a: TrieNode, b: TrieNode): number => a.order - b.order;

const childOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

// Index of path subscriptions: a `direct` map for the exact path, and a trie by segments for its ancestors (O(depth),
// with no prefix string built per ancestor) and its descendants.
class PathTrie {
  readonly direct = new Map<string, Subscribers<Listener>>();
  private readonly root = new TrieNode();
  // Counts the paths that came and went: a node reached before calling anybody is still the one there while it holds.
  private changes = 0;

  get size(): number {
    return this.direct.size;
  }

  add(path: string, listener: Listener): () => void {
    const segments = parsePath(path);
    let subs = this.direct.get(path);
    if (!subs) {
      subs = new Subscribers<Listener>();
      this.direct.set(path, subs);

      let node = this.root;
      for (const seg of segments) {
        node.children ??= new Map();
        let child = node.children.get(seg);
        if (!child) {
          child = new TrieNode(seg, node);
          node.children.set(seg, child);
        }

        node = child;
      }

      node.subscribers = subs;
      node.path = path;
      node.order = ++this.changes;
    }

    const unsubscribe = subs.add(listener);

    return () => {
      unsubscribe();
      if (subs.length === 0 && this.direct.get(path) === subs) {
        this.forget(path, segments);
      }
    };
  }

  // Drops a path nobody listens to any more: its subscribers, then the nodes no other path goes through — a path
  // subscribed to once (an id that is gone) is not held for the store's life.
  private forget(path: string, segments: readonly string[]): void {
    this.direct.delete(path);
    this.changes++;

    let node = this.nodeAt(segments);
    if (node) {
      node.subscribers = null;
    }

    while (node?.parent && !node.subscribers && !node.children?.size) {
      node.parent.children?.delete(node.segment);
      node = node.parent;
    }
  }

  private nodeAt(segments: readonly string[]): TrieNode | undefined {
    let node: TrieNode | undefined = this.root;
    for (let i = 0, n = segments.length; node && i < n; i++) {
      node = node.children?.get(segments[i]);
    }

    return node;
  }

  // The subscribed nodes below `node` whose value differs between `prev` and `next` — a branch both share is left
  // without walking it — or, with `ALL` for a change with no before and after to compare, every one.
  private below(node: TrieNode, prev: unknown, next: unknown, found: TrieNode[] = []): TrieNode[] {
    if (node.children) {
      for (const [seg, child] of node.children) {
        const before = prev === ALL ? ALL : childOf(prev, seg);
        const after = childOf(next, seg);
        // The empty path names the whole state, which changed.
        if (before === after && (seg || !child.subscribers || child.path)) {
          continue;
        }

        if (child.subscribers) {
          found.push(child);
        }

        this.below(child, before, after, found);
      }
    }

    return found;
  }

  // Calls `cb` with the subscribers of each ancestor of the path at `at`, of the path itself, and of each path below it
  // whose own value differs between `prev` and `next` — so a sibling edit doesn't wake it. With segments the two are
  // states, read at the path only if anybody listens below it (none: the whole state); with a top-level key, which is
  // written in place and leaves no state before it, they are what it held and holds. `changedPath` is handed on to
  // `cb`, which needs no closure for it: each frame and each allocation here is paid by every write. Callers treat the
  // Subscribers object as read-only during iteration.
  walkChanged<T>(
    at: string | readonly string[],
    prev: unknown,
    next: unknown,
    cb: (subs: Subscribers<Listener>, changedPath: T) => void,
    changedPath: T
  ): void {
    const { changes } = this;
    const isKey = typeof at === 'string';
    let node: TrieNode | undefined = this.root;
    if (isKey) {
      node = node.children?.get(at);
      if (node?.subscribers) {
        cb(node.subscribers, changedPath);
      }
    } else {
      for (let i = 0, n = at.length; node && i < n; i++) {
        node = node.children?.get(at[i]);
        if (node?.subscribers) {
          cb(node.subscribers, changedPath);
        }
      }
    }

    // Whoever was just told may have subscribed below, or left.
    if (changes !== this.changes) {
      node = this.nodeAt(isKey ? [at] : at);
    }

    if (node?.children) {
      const read = (value: unknown): unknown => (isKey || value === ALL ? value : getByPath(value, at as never));
      // Looked up as its turn comes: a listener may have dropped a path since, or subscribed to it again.
      for (const { path } of this.below(node, read(prev), read(next)).sort(byOrder)) {
        const subs = this.direct.get(path);
        if (subs) {
          cb(subs, changedPath);
        }
      }
    }
  }

  // The ancestors of the given segments, and the path itself.
  walkAncestors(segments: readonly string[], cb: (subs: Subscribers<Listener>) => void): void {
    this.walkChanged(segments, undefined, undefined, cb, undefined);
  }

  getDescendants(path: string): Set<string> | undefined {
    const node = this.nodeAt(parsePath(path));
    const found = node ? this.below(node, ALL, undefined).sort(byOrder) : [];

    return found.length > 0 ? new Set(found.map(descendant => descendant.path)) : undefined;
  }

  // Calls `cb` for every list whose value could change when `changedPath` changes — the exact path, its ancestors (their
  // subtree now holds a new reference) and its descendants. Conservative: it leaves the precise diff to the caller
  // (parent→scope forwarding has no before/after to compare). A non-string path means a full-state change: everyone.
  walkAffected(changedPath: Path | undefined, cb: (subs: Subscribers<Listener>) => void): void {
    this.walkChanged(typeof changedPath === 'string' ? parsePath(changedPath) : [], ALL, undefined, cb, undefined);
  }

  // As `walkAffected`, wakes every listener of each list.
  forEachAffected(
    changedPath: Path | undefined,
    cb: (listener: Listener) => void,
    onError?: (error: unknown) => void
  ): void {
    this.walkAffected(changedPath, subs => subs.forEach(cb, onError));
  }

  clear(): void {
    // Each list as well as the index: one being walked right now must not go on to its remaining listeners.
    this.direct.forEach(subs => subs.clear());
    this.direct.clear();
    this.root.children = null;
    this.root.subscribers = null;
  }
}

export default PathTrie;
