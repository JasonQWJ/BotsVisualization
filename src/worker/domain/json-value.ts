import type { JsonValue } from '../../protocol';

const MAX_JSON_DEPTH = 64;

function sanitize(value: unknown, seen: Set<object>, depth: number): JsonValue {
  if (depth > MAX_JSON_DEPTH) return null;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value as boolean | string;
  if (t === 'number') {
    return Number.isFinite(value as number) ? (Object.is(value, -0) ? 0 : (value as number)) : null;
  }
  if (t !== 'object') return null;

  const obj = value as object;
  if (seen.has(obj)) return null;

  if (Array.isArray(obj)) {
    seen.add(obj);
    const out: JsonValue[] = [];
    for (let i = 0; i < obj.length; i++) {
      out.push(sanitize(obj[i], seen, depth + 1));
    }
    seen.delete(obj);
    return out;
  }

  if (obj instanceof Date) {
    return Number.isFinite(obj.getTime()) ? obj.toISOString() : null;
  }

  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }

  seen.add(obj);
  const out: Record<string, JsonValue> = {};
  for (const key of Object.keys(obj)) {
    const prop = (obj as Record<string, unknown>)[key];
    if (prop === undefined || typeof prop === 'symbol' || typeof prop === 'function') {
      continue;
    }
    const clean = sanitize(prop, seen, depth + 1);
    if (key === '__proto__') {
      Object.defineProperty(out, key, {
        value: clean,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[key] = clean;
    }
  }
  seen.delete(obj);
  return out;
}

/**
 * Recursively converts any value into a strict, plain JsonValue (browser-safe):
 * - Omits own enumerable keys holding undefined, symbol, or function values.
 * - Coerces non-finite numbers (NaN, Infinity, -Infinity), bigint, symbol, function,
 *   circular references, and non-plain objects (Map, Set, Uint8Array, class instances) to null.
 * - Converts valid Date instances to ISO strings and invalid Date instances to null.
 * - Normalizes -0 to 0, eliminates sparse array holes, and returns standard Object.prototype objects.
 */
export function toStrictJsonValue(value: unknown): JsonValue {
  return sanitize(value, new Set<object>(), 0);
}
