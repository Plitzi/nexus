import { describe, it, expect, vi } from 'vitest';

import PathTrie from './PathTrie';

// The nodes are private; what a trie holds on to is the point here, so they are counted from outside.
const countNodes = (trie: PathTrie): number => {
  type Node = { children: Map<string, Node> | null };
  const count = (node: Node): number =>
    [...(node.children?.values() ?? [])].reduce((total, child) => total + 1 + count(child), 0);

  return count(Reflect.get(trie, 'root') as Node);
};

describe('PathTrie — what it holds once its subscribers are gone', () => {
  it('forgets the nodes of a path nobody listens to any more', () => {
    const trie = new PathTrie();

    for (let i = 0; i < 100; i++) {
      trie.add(`items.${i}.value`, () => {})();
    }

    expect(countNodes(trie)).toBe(0);
    expect(trie.size).toBe(0);
  });

  it('keeps the nodes other paths still go through', () => {
    const trie = new PathTrie();
    const onParent = vi.fn();
    const onLeaf = vi.fn();
    const offParent = trie.add('items.a', onParent);
    const offLeaf = trie.add('items.a.value', onLeaf);
    const offSibling = trie.add('items.b', () => {});

    offParent();
    trie.forEachAffected('items.a.value', listener => listener());
    expect(onLeaf).toHaveBeenCalledTimes(1);
    expect(onParent).not.toHaveBeenCalled();
    expect(countNodes(trie)).toBe(4); // items, a, value, b

    offSibling();
    expect(countNodes(trie)).toBe(3);

    offLeaf();
    expect(countNodes(trie)).toBe(0);
  });

  it('still wakes a path subscribed to again after it was forgotten', () => {
    const trie = new PathTrie();
    const listener = vi.fn();
    trie.add('a.b', listener)();
    trie.add('a.b', listener);

    trie.forEachAffected('a.b.c', wake => wake());

    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('PathTrie — what is below a path', () => {
  it('names every path below, in the order they were added, and none for a leaf or an unknown path', () => {
    const trie = new PathTrie();
    for (const path of ['a.c', 'a.b.d', 'a', 'a.b']) {
      trie.add(path, () => {});
    }

    expect([...(trie.getDescendants('a') ?? [])]).toEqual(['a.c', 'a.b.d', 'a.b']);
    expect(trie.getDescendants('a.c')).toBeUndefined();
    expect(trie.getDescendants('nope.at.all')).toBeUndefined();
  });

  it('wakes everyone when the change names no path, and calls nobody once cleared', () => {
    const trie = new PathTrie();
    const woken: string[] = [];
    for (const path of ['b.c', 'a']) {
      trie.add(path, () => woken.push(path));
    }

    trie.forEachAffected(undefined, listener => listener());
    expect(woken).toEqual(['b.c', 'a']);

    trie.clear();
    trie.forEachAffected(undefined, listener => listener());
    expect(woken).toHaveLength(2);
    expect(trie.size).toBe(0);
  });
});
