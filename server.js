// Adopt Me price checker: tiny proxy + static server. Needs Node 18+. No packages.
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const BASE = 'https://www.eldorado.gg/api/v1/item-management/offers';
const HEADERS = { accept: 'application/json', swagger: 'true', 'user-agent': 'Mozilla/5.0 adoptme-price-checker' };
const STATS = 'https://www.eldorado.gg/api/v1/orders/users/';
const cache = new Map();
const statsCache = new Map(); // seller id -> {t, v}

// Review count + score for one seller (cached 6 h; a failure is retried after 1 min)
async function sellerStats(id) {
  const hit = statsCache.get(id);
  if (hit && Date.now() - hit.t < 21600000) return hit.v;
  try {
    const r = await fetch(STATS + encodeURIComponent(id), { headers: HEADERS });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const v = typeof j.ratingCount === 'number' ? { ratingCount: j.ratingCount, reviewScore: j.reviewScore } : null;
    statsCache.set(id, { t: Date.now(), v });
    return v;
  } catch (e) {
    statsCache.set(id, { t: Date.now() - 21600000 + 60000, v: null });
    return null;
  }
}
// Run fn over items, a few at a time
async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// Search everything except the offer itself for a review count / review score.
const walk = (obj, test, depth = 0) => {
  if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number' && test(k)) return v;
    if (v && typeof v === 'object') { const r = walk(v, test, depth + 1); if (r !== undefined) return r; }
  }
};
const isCount = k => /(rating|review|feedback)/i.test(k) && /(count|total|number|num)/i.test(k) && !/(score|avg|average|percent)/i.test(k);
const isScore = k => /(score|average|avg|percent|positive)/i.test(k) && /(rating|review|feedback)/i.test(k) || /^reviewScore$/i.test(k);

const slim = x => {
  const o = x.offer || {}, u = x.user || {};
  const rest = { ...x }; delete rest.offer;
  const tr = (o.attributes || []).find(a => a.id === 'adopt-me-traits');
  const t = ((tr && tr.values && tr.values[0] && tr.values[0].id) || '').toUpperCase();
  return {
    id: o.id, title: o.offerTitle, state: o.offerState, qty: o.quantity,
    price: (o.pricePerUnitInUSD || o.pricePerUnit || {}).amount,
    traits: t === 'NONE' ? '' : t,
    uid: u.id, seller: u.username, verified: !!u.isVerifiedSeller,
    score: walk(rest, isScore),
    ratings: walk(rest, isCount) ?? null,
    delivery: o.guaranteedDeliveryTime
  };
};

const params = (q, page, size, sorted) => {
  const p = { gameId: '201', category: 'CustomItem', searchQuery: q, pageIndex: page, pageSize: size, includeProduct: 'true' };
  if (sorted) Object.assign(p, { offerSortingCriterion: 'Price', isAscending: 'true' });
  return new URLSearchParams(p);
};

const sugCache = new Map();
async function suggest(q) { // distinct pet names that match what the person typed
  const hit = sugCache.get(q);
  if (hit && Date.now() - hit.t < 600000) return hit.v;
  const seen = new Map();
  for (let page = 1; page <= 3; page++) {
    const url = new URL(BASE); url.search = params(q, page, 30, false);
    const r = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error('Eldorado answered HTTP ' + r.status);
    const j = await r.json();
    for (const x of j.results || []) { const t = (x.offer || {}).offerTitle; if (t) seen.set(t, (seen.get(t) || 0) + 1); }
    if (page >= (j.totalPages || 1)) break;
  }
  const lq = q.toLowerCase(), starts = t => t.toLowerCase().startsWith(lq) ? 1 : 0;
  const v = [...seen.entries()].filter(e => e[0].toLowerCase().includes(lq))
    .sort((a, b) => starts(b[0]) - starts(a[0]) || b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8).map(e => e[0]);
  sugCache.set(q, { t: Date.now(), v });
  return v;
}

async function load(q) {
  const hit = cache.get(q);
  if (hit && Date.now() - hit.t < 60000) return hit.offers;
  let offers = [], page = 1, total = 1;
  while (page <= total && page <= 20) {
    const url = new URL(BASE); url.search = params(q, page, 10, true);
    const r = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error('Eldorado answered HTTP ' + r.status + ' ' + (await r.text()).slice(0, 300));
    const j = await r.json();
    total = j.totalPages || 1;
    offers = offers.concat((j.results || []).map(slim));
    page++;
  }
  offers = offers.filter(o => o.state === 'Active' && o.qty > 0 && o.price > 0);
  await pool([...new Set(offers.map(o => o.uid).filter(Boolean))], 8, sellerStats);
  for (const o of offers) {
    const st = (statsCache.get(o.uid) || {}).v;
    if (st) { o.ratings = st.ratingCount; if (typeof st.reviewScore === 'number') o.score = st.reviewScore; }
    delete o.uid;
  }
  cache.set(q, { t: Date.now(), offers });
  return offers;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/offers') {
    const q = (u.searchParams.get('q') || '').trim().slice(0, 60);
    res.setHeader('content-type', 'application/json');
    if (!q) { res.statusCode = 400; return res.end('{"error":"Type a pet name"}'); }
    try { res.end(JSON.stringify({ offers: await load(q.toLowerCase()) })); }
    catch (e) { res.statusCode = 502; res.end(JSON.stringify({ error: e.message })); }
    return;
  }
  if (u.pathname === '/api/suggest') {
    res.setHeader('content-type', 'application/json');
    const q = (u.searchParams.get('q') || '').trim().slice(0, 60).toLowerCase();
    if (q.length < 2) return res.end('{"names":[]}');
    try { return res.end(JSON.stringify({ names: await suggest(q) })); }
    catch (e) { res.statusCode = 502; return res.end(JSON.stringify({ error: e.message, names: [] })); }
  }
  if (u.pathname === '/api/seller') { // debug: seller review stats by seller id
    res.setHeader('content-type', 'application/json');
    try {
      const r = await fetch(STATS + encodeURIComponent(u.searchParams.get('id') || ''), { headers: HEADERS });
      return res.end(JSON.stringify({ status: r.status, body: (await r.text()).slice(0, 1000) }, null, 2));
    } catch (e) { res.statusCode = 502; return res.end(JSON.stringify({ error: e.message })); }
  }
  if (u.pathname === '/api/raw') { // debug: finds sellers with review data, exactly as Eldorado sends it
    res.setHeader('content-type', 'application/json');
    try {
      const q = u.searchParams.get('q') || 'dragon';
      const want = (u.searchParams.get('seller') || '').toLowerCase();
      const found = [], seen = new Set(); let withInfo = 0, total = 0;
      for (let page = 1; page <= 8 && found.length < 3; page++) {
        const url = new URL(BASE); url.search = params(q, page, 30, true);
        const j = await (await fetch(url, { headers: HEADERS })).json();
        for (const x of (j.results || [])) {
          total++;
          const name = ((x.user || {}).username || '');
          if (x.userOrderInfo) withInfo++;
          if (seen.has(name)) continue;
          if (want ? name.toLowerCase() === want : x.userOrderInfo) { seen.add(name); const r = { ...x }; delete r.offer; r.offerKeys = Object.keys(x.offer || {}); found.push(r); }
        }
        if (page >= (j.totalPages || 1)) break;
      }
      return res.end(JSON.stringify({ checkedOffers: total, offersWithReviewInfo: withInfo, topLevelKeys: found[0] ? Object.keys(found[0]) : [], sellers: found }, null, 2));
    } catch (e) { res.statusCode = 502; return res.end(JSON.stringify({ error: e.message })); }
  }
  fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
    if (err) { res.statusCode = 500; return res.end('index.html missing'); }
    res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(buf);
  });
}).listen(PORT, '0.0.0.0', () => console.log('Open http://localhost:' + PORT));
