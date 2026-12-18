'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('Set ADMIN_PASSWORD before starting.'); process.exit(1); }
const SITE_FILE = process.env.SITE_FILE || path.join(__dirname, 'sweetness-site.html');
const TABLE_COUNT = Number(process.env.TABLE_COUNT) || 30;
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'sweetness.db');
const db = new DatabaseSync(DB_FILE);
db.exec(`CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, client_key TEXT UNIQUE NOT NULL, table_no TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', items TEXT NOT NULL,
  total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL)`);

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const item = k => (Object.hasOwn(CATALOG, k) ? CATALOG[k] : null);
const view = r => ({ id: r.id, number: 'SW-' + String(r.id).padStart(4, '0'), table: r.table_no,
  customer_name: r.customer_name, notes: r.notes, items: JSON.parse(r.items), total: r.total, status: r.status, created_at: r.created_at });

function checkAuth(h) {
  const m = /^Basic (.+)$/.exec(h || '');
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString().split(/:(.*)/s)[1] || '';
  const a = Buffer.from(pass), b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 65536) { req.destroy(); reject(new HttpError(413, 'Request too large')); } });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { reject(new HttpError(400, 'Bad JSON')); } });
  });
}
function createOrder(b) {
  const table = String(b.table ?? '').replace(/\D/g, '').padStart(2, '0');
  const n = Number(table);
  if (!(n >= 1 && n <= TABLE_COUNT)) throw new HttpError(400, 'Unknown table');
  const key = clean(b.client_key, 80);
  if (!key) throw new HttpError(400, 'Missing order key');
  const existing = db.prepare('SELECT * FROM orders WHERE client_key = ?').get(key);
  if (existing) return view(existing); // duplicate submit: return the order already saved
  if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 40) throw new HttpError(400, 'Your cart is empty');
  const qty = new Map();
  for (const it of b.items) {
    const k = String(it?.key ?? ''), q = Number(it?.qty);
    if (!item(k)) throw new HttpError(400, 'Unknown product in cart');
    if (!Number.isInteger(q) || q < 1) throw new HttpError(400, 'Invalid quantity');
    qty.set(k, (qty.get(k) || 0) + q);
    if (qty.get(k) > 20) throw new HttpError(400, 'Maximum 20 per product');
  }
  // Prices always come from the server catalog, never from the browser.
  const items = [...qty].map(([k, q]) => ({ key: k, name: item(k).name, section: item(k).section, price: item(k).price, qty: q, subtotal: item(k).price * q }));
  const total = items.reduce((s, i) => s + i.subtotal, 0);
  const r = db.prepare('INSERT INTO orders (client_key, table_no, customer_name, notes, items, total, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(key, table, clean(b.name, 60), clean(b.notes, 300), JSON.stringify(items), total, 'new', new Date().toISOString());
  return view(db.prepare('SELECT * FROM orders WHERE id = ?').get(r.lastInsertRowid));
}
function qrSheet(req) {
  const base = PUBLIC_URL || `http://${req.headers.host}`;
  const cards = Array.from({ length: TABLE_COUNT }, (_, i) => {
    const t = String(i + 1).padStart(2, '0');
    const data = encodeURIComponent(`${base}/?table=${t}`);
    return `<div class="q"><img alt="QR code table ${t}" src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=10&data=${data}"><b>Table ${t}</b></div>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Table QR codes</title><style>body{font-family:system-ui,sans-serif;margin:16px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}.q{text-align:center;break-inside:avoid;border:1px solid #ddd;border-radius:12px;padding:10px}.q img{width:100%;height:auto}.q b{display:block;font:700 22px Georgia,serif;margin-top:6px}@media print{button{display:none}}</style></head><body><button onclick="print()">Print</button><div class="g">${cards}</div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(SITE_FILE).on('error', () => res.end('Site file missing')).pipe(res);
    }
    if (req.method === 'GET' && p === '/api/catalog') return send(res, 200, CATALOG);
    if (req.method === 'POST' && p === '/api/orders') return send(res, 201, { order: createOrder(await readJson(req)) });
    if (p === '/admin' || p.startsWith('/admin/')) {
      if (!checkAuth(req.headers.authorization))
        return send(res, 401, 'Authentication required', 'text/plain; charset=utf-8', { 'WWW-Authenticate': 'Basic realm="Sweetness admin"' });
      if (req.method === 'GET' && p === '/admin') return send(res, 200, fs.readFileSync(path.join(__dirname, 'admin.html')), 'text/html; charset=utf-8');
      if (req.method === 'GET' && p === '/admin/qr') return send(res, 200, qrSheet(req), 'text/html; charset=utf-8');
      if (req.method === 'GET' && p === '/admin/api/orders')
        return send(res, 200, db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 200').all().map(view));
      const m = /^\/admin\/api\/orders\/(\d+)$/.exec(p);
      if (m && req.method === 'PATCH') {
        const { status } = await readJson(req);
        if (!['new', 'preparing', 'completed'].includes(status)) throw new HttpError(400, 'Invalid status');
        const r = db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, Number(m[1]));
        if (!r.changes) throw new HttpError(404, 'Order not found');
        return send(res, 200, view(db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(m[1]))));
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.code || 500, { error: e instanceof HttpError ? e.message : 'Server error' });
  }
});
server.listen(PORT, () => console.log(`Sweetness running on port ${PORT}`));
