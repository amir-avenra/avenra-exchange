// Test harness: drives src/routes.js without a network server.
const crypto = require('crypto');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_ADMIN_IDS = '999';

function initData(id, first = 'T') {
  const params = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: first }) };
  const pairs = Object.entries(params).map(([k, v]) => `${k}=${v}`).sort();
  const secret = crypto.createHmac('sha256', 'WebAppData').update('test-token').digest();
  const hash = crypto.createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
  return new URLSearchParams({ ...params, hash }).toString();
}

function fakePrices(initial = {}) {
  const p = { BTCUSDT: '100000', ETHUSDT: '4000', BNBUSDT: '600', SOLUSDT: '200', XRPUSDT: '2', ...initial };
  return {
    p, getPrice: (s) => p[s] || null, getAll: () => ({ ...p }),
    fetchOnce: async (s) => p[s] || null, SYMBOLS: Object.keys(p), HOSTS: [], isFresh: () => true,
    status: () => Object.fromEntries(Object.keys(p).map((k) => [k, { price: p[k], age_ms: 10, fresh: true }])),
  };
}

async function call(router, method, path, { id, body = {}, query = {}, ip = '1.1.1.1', headers: extraHeaders = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [String(k).toLowerCase(), v]));
  const headers = { ...(id ? { 'x-telegram-init-data': initData(id) } : {}), ...lower };
  const req = { method, path, body, query, ip, get: (h) => headers[h.toLowerCase()] };
  const out = { status: 200, headers: {}, body: undefined };
  const res = {
    status(c) { out.status = c; return res; }, set(k, v) { out.headers[k] = v; return res; },
    json(b) { out.body = b; return res; },
  };
  // Flatten the router into an ordered list of { match, fn }.
  // Real Express 4 layers look nothing like the shim's: a route layer is
  // { route: { path, methods, stack: [{ handle }] } } and a middleware
  // layer is { handle, regexp }. The old code filtered on l.method/l.path/
  // l.prefix, a shape that exists only in the bundled shim Express — so
  // with real dependencies no handler ever matched and every test failed.
  // Both shapes are supported here so the suite passes with real deps and
  // still works in shim mode.
  const flat = [];
  const walk = (stack, prefixTests) => {
    for (const l of stack || []) {
      if (l.route) {
        const methods = Object.keys(l.route.methods || {}).filter((m) => l.route.methods[m]).map((m) => m.toUpperCase());
        const routePath = typeof l.route.path === 'string' ? l.route.path : null;
        for (const h of l.route.stack || []) {
          flat.push({ methods, path: routePath, prefixTests, fn: h.handle });
        }
      } else if (l.method && l.path && l.fn) {
        flat.push({ methods: [String(l.method).toUpperCase()], path: l.path, prefixTests, fn: l.fn });
      } else if (l.handle && l.handle.stack && l.name === 'router') {
        walk(l.handle.stack, prefixTests.concat([{ regexp: l.regexp, prefix: l.prefix }]));
      } else if (l.handle || l.fn) {
        flat.push({ middleware: true, regexp: l.regexp, prefix: l.prefix, prefixTests, fn: l.handle || l.fn });
      }
    }
  };
  walk(router.stack, []);
  const prefixOk = (tests, p) => tests.every((t) => {
    if (t.regexp) { t.regexp.lastIndex = 0; return t.regexp.test(p); }
    if (t.prefix != null) return t.prefix === '' || p === t.prefix || p.startsWith(t.prefix + '/');
    return true;
  });
  const chain = flat.filter((e) => {
    if (!prefixOk(e.prefixTests || [], path)) return false;
    if (e.middleware) {
      if (e.regexp) { e.regexp.lastIndex = 0; return e.regexp.test(path); }
      if (e.prefix != null) return e.prefix === '' || path === e.prefix || path.startsWith(e.prefix + '/');
      return true;
    }
    return e.methods.includes(method) && e.path === path;
  });
  let finished = false;
  for (const l of chain) {
    let nexted = false;
    await new Promise((resolve, reject) => {
      const next = (e) => { nexted = true; e ? reject(e) : resolve(); };
      Promise.resolve(l.fn(req, res, next)).then(() => { if (!nexted) resolve(); }, reject);
    });
    if (!nexted) { finished = true; break; }
  }
  return out;
}

module.exports = { initData, fakePrices, call };
