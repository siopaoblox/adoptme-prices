// Adopt Me price checker: tiny proxy + static server. Needs Node 18+. No packages.
// Run:  node server.js   then open http://localhost:3000
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const BASE = 'https://www.eldorado.gg/api/v1/item-management/offers';
const cache = new Map(); // query -> {t, offers}

const slim = x => {
  const o = x.offer || {}, u = x.user || {}, i = x.userOrderInfo || {};
  const tr = (o.attributes || []).find(a => a.id === 'adopt-me-traits');
  return {
    id: o.id, title: o.offerTitle, state: o.offerState, qty: o.quantity,
    price: (o.pricePerUnitInUSD || o.pricePerUnit || {}).amount,
    traits: ((tr && tr.values && tr.values[0] && tr.values[0].id) || '').toUpperCase(),
    seller: u.username, verified: !!u.isVerifiedSeller,
    score: i.reviewScore, ratings: i.ratingCount, delivery: o.guaranteedDeliveryTime
  };
};

async function load(q) {
  const hit = cache.get(q);
  if (hit && Date.now() - hit.t < 60000) return hit.offers;
  let offers = [], page = 1, total = 1;
  while (page <= total && page <= 20) {
    const url = new URL(BASE);
    url.search = new URLSearchParams({
      gameId: '201', category: 'CustomItem', searchQuery: q, pageIndex: page, pageSize: 10,
      offerSortingCriterion: 'Price', isAscending: 'true', includeProduct: 'true'
    });
    const r = await fetch(url, { headers: { accept: 'application/json', swagger: 'true', 'user-agent': 'Mozilla/5.0 adoptme-price-checker' } });
    if (!r.ok) throw new Error('Eldorado answered HTTP ' + r.status + ' ' + (await r.text()).slice(0, 300));
    const j = await r.json();
    total = j.totalPages || 1;
    offers = offers.concat((j.results || []).map(slim));
    page++;
  }
  offers = offers.filter(o => o.state === 'Active' && o.qty > 0 && o.price > 0);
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
  fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
    if (err) { res.statusCode = 500; return res.end('index.html missing'); }
    res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(buf);
  });
}).listen(PORT, '0.0.0.0', () => console.log('Open http://localhost:' + PORT));
