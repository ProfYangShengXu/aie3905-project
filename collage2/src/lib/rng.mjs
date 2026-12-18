/**
 * Seeded RNG — mulberry32 with an xmur3 seed hash.
 *
 * Hard rule for this project: no `Math.random()` anywhere. Every stochastic
 * decision (candidate tie-breaks, palette jitter) goes through this module so
 * that identical JSON + seed produces identical output.
 *
 * mulberry32 itself does `a |= 0`, so seeds that differ only above 32 bits
 * collide and float seeds are silently truncated. We therefore hash the seed
 * value to a uint32 first (xmur3), and derive independent streams per consumer
 * with `fork()` so adding/removing a component does not reshuffle everything.
 */

/** xmur3 string hash -> uint32 generator. */
export function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return function nextHash() {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}

/** Canonical mulberry32. `a` is coerced to uint32. */
export function mulberry32(a) {
  a = a >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Normalise any seed value to a uint32. Numbers are hashed by exact decimal
 * representation (so 1 and 4294967297 do not collide and 1.5 does not silently
 * become 1). Strings hash directly. Missing seed hashes a stable default.
 */
export function normalizeSeed(seed) {
  if (seed === undefined || seed === null) return xmur3('collage2:default')();
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) throw new TypeError(`seed must be finite, got ${seed}`);
    return xmur3('n:' + String(seed))();
  }
  if (typeof seed === 'string') return xmur3('s:' + seed)();
  throw new TypeError(`seed must be number|string|null, got ${typeof seed}`);
}

/** Build a small deterministic RNG facade. */
export function makeRng(seed) {
  const hashed = normalizeSeed(seed);
  const next = mulberry32(hashed);
  const rng = {
    /** resolved uint32 seed, useful for diagnostics */
    seed: hashed,
    /** raw [0,1) */
    next,
    float: next,
    range(lo, hi) {
      return lo + (hi - lo) * next();
    },
    /** integer in [lo, hi] inclusive */
    int(lo, hi) {
      if (hi < lo) [lo, hi] = [hi, lo];
      return lo + Math.floor(next() * (hi - lo + 1));
    },
    pick(arr) {
      if (!arr || arr.length === 0) return undefined;
      return arr[Math.floor(next() * arr.length)];
    },
    /** Fisher-Yates on a copy; the input is not mutated. */
    shuffle(arr) {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    bool(p = 0.5) {
      return next() < p;
    },
    /** Independent, reproducible stream for a named consumer. */
    fork(tag) {
      return makeRng(`${hashed}:${tag}`);
    },
  };
  return rng;
}

/** Convenience: deterministic hash of an arbitrary string to 8 hex chars. */
export function hashString(str) {
  return xmur3(String(str))().toString(16).padStart(8, '0');
}
