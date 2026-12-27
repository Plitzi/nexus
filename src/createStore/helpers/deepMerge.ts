// A `Date`, a `Map`, a DOM node… holds its value outside its own keys, so spreading or merging one leaves an empty
// object: those are values, handed over whole. An instance of a class without a tag of its own is still merged by its
// keys. The prototype answers for nearly everything; the tag is read only past it (another realm's objects included).
export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    (!Array.isArray(value) && Object.prototype.toString.call(value) === '[object Object]'));

// `deepMerge` of two objects already known to be plain.
export const mergePlain = (
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> => {
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    // An own-enumerable `__proto__` (e.g. from `JSON.parse`) would assign through the prototype setter and poison the
    // merged object's prototype — skip it.
    if (key === '__proto__') {
      continue;
    }

    result[key] = key in base ? deepMerge(base[key], override[key]) : override[key];
  }

  return result;
};

// Overlays `override` onto `base`, recursing into plain objects so the scope chain can combine values at any depth
// without one side clobbering the other. Untouched subtrees keep their reference.
export function deepMerge(base: unknown, override: unknown): unknown {
  return isPlainObject(override) && isPlainObject(base) ? mergePlain(base, override) : override;
}
