/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */

import parsePath from './parsePath';

type AnyObject = Record<string | number, any>;

// Clones one container, preserving arrays as arrays. `{ ...obj }`/`slice()` + assignment clones ~2x faster than
// `{ ...obj, [key]: value }` (a computed key drops V8's fast path).
const cloneContainer = (obj: AnyObject): AnyObject => (Array.isArray(obj) ? obj.slice() : { ...obj });

// Walks pre-split keys by index (not `[first, ...rest]`, which allocates a rest array per level). Each level clones
// only its own container — the structural-sharing copy.
const setByKeys = (obj: AnyObject, keys: ReadonlyArray<string | number>, index: number, value: any): any => {
  // As it was given: `'1'` addresses an array's slot as `1` does, and an id that reads as a number (`'007'`, `'1e3'`)
  // is the key `getByPath` looks up.
  const key = keys[index];
  const next = cloneContainer(obj);
  next[key] = index === keys.length - 1 ? value : setByKeys(obj[key] ?? {}, keys, index + 1, value);

  return next;
};

const setByPath = <T extends AnyObject>(obj: T, path: string | (string | number)[], value: any): T => {
  if (typeof path === 'string') {
    if (!path) {
      return value;
    }

    const keys = parsePath(path);
    if (keys.length === 1) {
      const next: AnyObject = cloneContainer(obj);
      next[keys[0]] = value;

      return next as T;
    }

    return setByKeys(obj, keys, 0, value) as T;
  }

  if (!Array.isArray(path) || !path.length) {
    return value;
  }

  return setByKeys(obj, path, 0, value) as T;
};

export default setByPath;
