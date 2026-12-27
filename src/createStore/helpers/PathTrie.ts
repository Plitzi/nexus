import Subscribers from './Subscribers';
import parsePath from '../../helpers/parsePath';

import type { Listener, Path } from '../../types';

class TrieNode {
  subscribers: Subscribers<Listener> | null = null;
  children: Map<string, TrieNode> | null = null;
}

// Index of path subscriptions. Uses a segment-based trie for O(depth) ancestor traversal (avoiding prefix string
// allocation per ancestor), plus a `direct` map and a `descendants` map for the remaining access patterns.
class PathTrie {
  readonly direct = new Map<string, Subscribers<Listener>>();
  private readonly descendants = new Map<string, Set<string>>();
  private readonly root = new TrieNode();
  size = 0;

  add(path: string, listener: Listener): () => void {
    const segments = parsePath(path);
    let subs = this.direct.get(path);
    if (!subs) {
      subs = new Subscribers<Listener>();
      this.direct.set(path, subs);

      // Populate trie — walk existing nodes or create as needed, then attach subs at the leaf.
      let node = this.root;
      for (const seg of segments) {
        if (!node.children) {
          node.children = new Map();
        }

        let child = node.children.get(seg);
        if (!child) {
          child = new TrieNode();
          node.children.set(seg, child);
        }

        node = child;
      }

      node.subscribers = subs;

      // Populate descendants index — every proper prefix gains this path.
      this.size++;
      let prefix = '';
      for (let i = 0; i < segments.length - 1; i++) {
        prefix = prefix ? `${prefix}.${segments[i]}` : segments[i];
        let set = this.descendants.get(prefix);
        if (!set) {
          set = new Set();
          this.descendants.set(prefix, set);
        }

        set.add(path);
      }
    }

    const unsubscribe = subs.add(listener);

    return () => {
      unsubscribe();
      if (subs.length === 0 && this.direct.get(path) === subs) {
        this.forget(path, segments);
      }
    };
  }

  // Drops a path nobody listens to any more from every index.
  private forget(path: string, segments: readonly string[]): void {
    this.direct.delete(path);
    this.size--;

    // The trie: its subscribers, then the nodes no other path goes through — a path subscribed to once (an id that is
    // gone) is not held for the store's life.
    const parents: TrieNode[] = [];
    let node = this.root;
    for (const seg of segments) {
      const next = node.children?.get(seg);
      if (!next) {
        return;
      }

      parents.push(node);
      node = next;
    }

    node.subscribers = null;
    for (let i = parents.length - 1; i >= 0 && !node.subscribers && !node.children?.size; i--) {
      node = parents[i];
      node.children?.delete(segments[i]);
    }

    // Clean up descendants index — every proper prefix loses this path.
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? `${prefix}.${segments[i]}` : segments[i];
      const set = this.descendants.get(prefix);
      if (set) {
        set.delete(path);
        if (set.size === 0) {
          this.descendants.delete(prefix);
        }
      }
    }
  }

  // Walk ancestors of the given segments in the trie, calling `cb` for each node that has subscribers. Callers
  // treat the returned Subscribers object as read-only during iteration.
  walkAncestors(segments: readonly string[], cb: (subs: Subscribers<Listener>) => void): void {
    let node = this.root;
    for (const seg of segments) {
      if (!node.children) {
        return;
      }

      const next = node.children.get(seg);
      if (!next) {
        return;
      }

      node = next;
      if (node.subscribers) {
        cb(node.subscribers);
      }
    }
  }

  getDescendants(path: string): Set<string> | undefined {
    return this.descendants.get(path);
  }

  // Wakes every listener whose value could change when `changedPath` changes — the exact path, its ancestors (their
  // subtree now holds a new reference) and its descendants. Conservative: it wakes all candidates and leaves the
  // precise diff to the caller (parent→scope forwarding has no before/after to compare). A non-string path means a
  // full-state change, so wake everyone.
  forEachAffected(
    changedPath: Path | undefined,
    cb: (listener: Listener) => void,
    onError?: (error: unknown) => void
  ): void {
    const wake = (subs: Subscribers<Listener> | undefined): void => {
      if (subs) {
        subs.forEach(cb, onError);
      }
    };

    let affected: Iterable<string> | undefined = this.direct.keys();
    if (typeof changedPath === 'string') {
      this.walkAncestors(parsePath(changedPath), wake);
      affected = this.descendants.get(changedPath);
    }

    // Over a copy: a listener that subscribes to its path again re-inserts it, and the live collection would reach it
    // again, for ever.
    for (const path of [...(affected ?? [])]) {
      wake(this.direct.get(path));
    }
  }

  clear(): void {
    // Each list as well as the index: one being walked right now must not go on to its remaining listeners.
    this.direct.forEach(subs => subs.clear());
    this.direct.clear();
    this.descendants.clear();
    this.root.children = null;
    this.root.subscribers = null;
    this.size = 0;
  }
}

export default PathTrie;
