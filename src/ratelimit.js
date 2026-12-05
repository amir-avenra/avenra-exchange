// Tiny in-memory sliding-window rate limiter (no dependency).
// Keyed by whatever the caller passes (telegram uid or IP). Old buckets are
// swept so the map cannot grow without bound.
function createLimiter({ windowMs, max }) {
  const hits = new Map(); // key -> number[] (timestamps)
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, arr] of hits) {
      while (arr.length && arr[0] <= cutoff) arr.shift();
      if (!arr.length) hits.delete(k);
    }
  }, Math.max(windowMs, 10000));
  if (sweep.unref) sweep.unref();

  return function take(key) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = hits.get(key) || [];
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (arr.length >= max) {
      hits.set(key, arr);
      return { ok: false, retryAfter: Math.ceil((arr[0] + windowMs - now) / 1000) };
    }
    arr.push(now);
    hits.set(key, arr);
    return { ok: true, remaining: max - arr.length };
  };
}
module.exports = { createLimiter };
