// EMBERLY VAPE — Vercel + Neon Postgres version.
// Built from ~/workspace/emberly/ (React + Node/Express + MongoDB).
// MongoDB does NOT run on Vercel, so this variant is Node + Postgres
// (Neon) with the same API shape, same React frontend and same
// cream/black/burnt-orange design. The Mongo version stays intact
// in ~/workspace/emberly/ — this folder is the Vercel variant only.
//
// Honest limits (also in README.md):
//  - Checkout is DEMO / Cash on Delivery only. No payment gateway
//    is connected; no online payment is taken. Do not take real
//    money until Stripe/PayPal is connected.
//  - 18+ only. The frontend shows an age gate before the shop.
//  - Product photos are VapeMall.pk Shopify CDN URLs (same as the
//    original catalogue); they are hotlinked, not copied.
//  - No email verification / password reset in v1.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const path = require('path');
const { q, dbReady, ensureDb, getLastDbError } = require('./lib/db');

const app = express();
app.use(express.json({ limit: '3mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- Mapping: Postgres snake_case rows -> the shape the React
// frontend expects (it was written against the Mongo backend, so
// it reads p._id, p.originalPrice, o._id and o.createdAt).
function toProduct(r) {
  return {
    _id: r.id, id: r.id, name: r.name, brand: r.brand || '',
    category: r.category, price: Number(r.price),
    originalPrice: Number(r.original_price || 0),
    image: r.image || '', stock: Number(r.stock || 0),
    featured: !!r.featured, description: r.description || '',
    createdAt: r.created_at,
  };
}
function toOrder(r) {
  return {
    _id: String(r.id), id: r.id, user: r.user_id,
    items: r.items, total: Number(r.total), status: r.status,
    delivery: r.delivery || null,
    customerName: r.customer_name || '',
    customerEmail: r.customer_email || '',
    createdAt: r.created_at,
  };
}

// --- New-order email to the store owner (Gmail SMTP via nodemailer).
// Configured ONLY by env vars (see .env.example): SMTP_USER,
// SMTP_PASS (a Gmail *app password*, not the account password) and
// ADMIN_EMAIL (defaults to ubaidworkzone26@gmail.com).
// Email must NEVER break an order: any failure is logged and the
// order still returns 201. The send is awaited (with short timeouts)
// so a Vercel serverless function does not freeze before sending.
async function sendOrderEmail(order, customer) {
  const smtpUser = process.env.SMTP_USER || '';
  const smtpPass = process.env.SMTP_PASS || '';
  if (!smtpUser || !smtpPass) {
    console.warn('[email] SMTP not configured (SMTP_USER/SMTP_PASS missing) — order email skipped for order #' + order.id);
    return false;
  }
  try {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 587, secure: false,
      auth: { user: smtpUser, pass: smtpPass },
      connectionTimeout: 8000, greetingTimeout: 5000, socketTimeout: 10000,
    });
    const adminEmail = process.env.ADMIN_EMAIL || 'ubaidworkzone26@gmail.com';
    const d = order.delivery || {};
    const items = (order.items || []).map(i => `- ${i.name || i.productId} x ${i.quantity} — PKR ${Number(i.price || 0) * Number(i.quantity || 0)}`).join('\n');
    const text = [
      'New order on Emberly Vape!',
      '',
      `Order #${order.id} — ${new Date(order.createdAt || Date.now()).toLocaleString('en-PK')}`,
      `Status: ${order.status}`,
      `Customer: ${customer.name || ''} (${customer.email || ''})`,
      '',
      'Items:',
      items,
      '',
      `Total: PKR ${Number(order.total).toLocaleString('en-PK')} — Cash on Delivery`,
      '',
      'Delivery:',
      `Name: ${d.name || ''}`,
      `Phone: ${d.phone || ''}`,
      `Address: ${d.address || ''}`,
      `City: ${d.city || ''}, Province: ${d.province || ''}`,
    ].join('\n');
    await transporter.sendMail({
      from: `"Emberly Vape" <${smtpUser}>`,
      to: adminEmail,
      subject: `New order #${order.id} — PKR ${Number(order.total).toLocaleString('en-PK')} (COD)`,
      text,
    });
    console.log('[email] New-order email sent to ' + adminEmail + ' for order #' + order.id);
    return true;
  } catch (e) {
    console.warn('[email] Failed to send new-order email for order #' + order.id + ': ' + String((e && e.message) || e).slice(0, 200));
    return false;
  }
}
function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role };
}
function makeToken(user) {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not set');
  return jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
}
function dbUnavailable(res, e) {
  return res.status(503).json({ message: 'Database unavailable: ' + (getLastDbError() || String((e && e.message) || e)).slice(0, 300) });
}

// --- Auth (JWT Bearer, exactly like the original backend) ---
async function protect(req, res, next) {
  try {
    const token = (req.headers.authorization || '').startsWith('Bearer ')
      ? req.headers.authorization.slice(7) : null;
    if (!token) return res.status(401).json({ message: 'Please sign in first.' });
    if (!process.env.JWT_SECRET) return res.status(503).json({ message: 'JWT_SECRET is not set.' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const r = await q('SELECT id, name, email, role FROM users WHERE id=$1', [payload.id]);
    if (!r.rows[0]) return res.status(401).json({ message: 'Account not found.' });
    req.user = r.rows[0];
    next();
  } catch (e) {
    if (e && e.name === 'JsonWebTokenError') return res.status(401).json({ message: 'Invalid or expired session.' });
    return dbUnavailable(res, e);
  }
}
function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Admin access required.' });
  next();
}

app.post('/api/auth/register', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!name || !email || password.length < 8)
      return res.status(400).json({ message: 'Name, email and password (8+ characters) are required.' });
    const existing = await q('SELECT id FROM users WHERE email=$1', [email]);
    if (existing.rows[0]) return res.status(409).json({ message: 'Email is already registered.' });
    const count = await q('SELECT COUNT(*)::int AS c FROM users');
    const role = count.rows[0].c === 0 ? 'admin' : 'customer'; // first account = admin
    const hash = await bcrypt.hash(password, 12);
    const r = await q(
      'INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,name,email,role',
      [name, email, hash, role]
    );
    const user = r.rows[0];
    res.status(201).json({ token: makeToken(user), user: publicUser(user) });
  } catch (e) {
    if (e && e.message === 'JWT_SECRET is not set') return res.status(503).json({ message: 'JWT_SECRET is not set.' });
    if (String(e.code) === '23505') return res.status(409).json({ message: 'Email is already registered.' });
    return dbUnavailable(res, e);
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const r = await q('SELECT * FROM users WHERE email=$1', [email]);
    const user = r.rows[0];
    const valid = user && await bcrypt.compare(String(req.body.password || ''), user.password_hash);
    if (!valid) return res.status(401).json({ message: 'Email or password is incorrect.' });
    res.json({ token: makeToken(user), user: publicUser(user) });
  } catch (e) {
    if (e && e.message === 'JWT_SECRET is not set') return res.status(503).json({ message: 'JWT_SECRET is not set.' });
    return dbUnavailable(res, e);
  }
});

app.get('/api/auth/me', protect, (req, res) => res.json({ user: publicUser(req.user) }));

// --- Products ---
app.get('/api/products', async (req, res) => {
  try {
    const search = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();
    const where = [];
    const params = [];
    if (search) { params.push(`%${search}%`); where.push(`name ILIKE $${params.length}`); }
    if (category) { params.push(category); where.push(`category = $${params.length}`); }
    const sql = 'SELECT * FROM products' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY featured DESC, created_at DESC, id';
    const r = await q(sql, params);
    res.json(r.rows.map(toProduct));
  } catch (e) { return dbUnavailable(res, e); }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const r = await q('SELECT * FROM products WHERE id=$1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ message: 'Product not found.' });
    res.json(toProduct(r.rows[0]));
  } catch (e) { return dbUnavailable(res, e); }
});

app.post('/api/products', protect, adminOnly, async (req, res) => {
  try {
    const { name, description, price, image, category, stock, featured, brand, originalPrice } = req.body;
    if (!name || !Number.isFinite(Number(price)) || Number(price) < 0)
      return res.status(400).json({ message: 'A name and valid price are required.' });
    const id = crypto.randomUUID();
    const r = await q(
      'INSERT INTO products(id,name,brand,category,price,original_price,image,stock,featured,description) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [id, String(name).slice(0, 200), String(brand || '').slice(0, 80), String(category || 'Accessories').slice(0, 80),
       Math.round(Number(price)), Math.round(Number(originalPrice) || Number(price)),
       String(image || ''), parseInt(stock, 10) || 0, !!featured, String(description || '')]
    );
    res.status(201).json(toProduct(r.rows[0]));
  } catch (e) { return dbUnavailable(res, e); }
});

app.delete('/api/products/:id', protect, adminOnly, async (req, res) => {
  try {
    const r = await q('DELETE FROM products WHERE id=$1 RETURNING id', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ message: 'Product not found.' });
    res.json({ message: 'Product deleted.' });
  } catch (e) { return dbUnavailable(res, e); }
});

// --- Orders (demo / COD only — no payment is collected) ---
app.post('/api/orders', protect, async (req, res) => {
  try {
    const requested = req.body.items;
    if (!Array.isArray(requested) || requested.length === 0)
      return res.status(400).json({ message: 'Your cart is empty.' });
    const items = [];
    for (const row of requested) {
      const quantity = Math.floor(Number(row.quantity));
      if (!row.productId || quantity < 1 || quantity > 20)
        return res.status(400).json({ message: 'Invalid cart item.' });
      const p = await q('SELECT * FROM products WHERE id=$1', [String(row.productId)]);
      if (!p.rows[0] || Number(p.rows[0].stock) < quantity)
        return res.status(400).json({ message: `Insufficient stock for ${p.rows[0]?.name || 'an item'}.` });
      items.push({ product: p.rows[0].id, productId: p.rows[0].id, name: p.rows[0].name, price: Number(p.rows[0].price), quantity });
    }
    const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    // Delivery details (Pakistan only) — required by the checkout form.
    const d = req.body.delivery || {};
    const delivery = {
      name: String(d.name || '').trim().slice(0, 100),
      phone: String(d.phone || '').trim().slice(0, 30),
      address: String(d.address || '').trim().slice(0, 300),
      city: String(d.city || '').trim().slice(0, 80),
      province: String(d.province || '').trim().slice(0, 80),
    };
    if (!delivery.name || !delivery.phone || !delivery.address || !delivery.city || !delivery.province)
      return res.status(400).json({ message: 'Full name, phone, address, city and province are required for delivery.' });
    const r = await q(
      "INSERT INTO orders(user_id,items,total,status,delivery) VALUES($1,$2,$3,'placed',$4) RETURNING *",
      [req.user.id, JSON.stringify(items), total, JSON.stringify(delivery)]
    );
    const order = toOrder(r.rows[0]);
    // Email the owner about the new order — never breaks the order.
    await sendOrderEmail(order, { name: req.user.name, email: req.user.email });
    res.status(201).json(order);
  } catch (e) { return dbUnavailable(res, e); }
});

app.get('/api/orders/mine', protect, async (req, res) => {
  try {
    const r = await q('SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC', [req.user.id]);
    res.json(r.rows.map(toOrder));
  } catch (e) { return dbUnavailable(res, e); }
});

app.get('/api/orders', protect, adminOnly, async (req, res) => {
  try {
    const r = await q('SELECT o.*, u.name AS customer_name, u.email AS customer_email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.created_at DESC LIMIT 100');
    res.json(r.rows.map(toOrder));
  } catch (e) { return dbUnavailable(res, e); }
});

// --- Health: 503 (never a silent fallback) when Postgres is down ---
app.get('/api/health', async (req, res) => {
  try {
    await ensureDb();
    await q('SELECT 1');
    const c = await q('SELECT COUNT(*)::int AS c FROM products');
    res.json({ ok: true, db: 'postgres', products: c.rows[0].c });
  } catch (e) {
    res.status(503).json({ ok: false, db: 'unavailable', detail: getLastDbError() || String(e.message || e).slice(0, 300) });
  }
});

// SPA fallback: every non-API route serves the app.
// On Vercel, public/ files are served statically by Vercel itself,
// but they are NOT included in the serverless function bundle, so
// sendFile() inside the function fails with 500 for "/". Redirect
// to /index.html instead — that URL is served statically (200).
// Locally, express.static already serves /index.html, so this
// redirect is only reached on Vercel for the root route.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ message: 'Not found.' });
  res.redirect('/index.html');
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ message: err.message || 'Server error' });
});

if (process.argv.includes('--create-user')) {
  (async () => {
    await ensureDb();
    const email = process.argv[process.argv.indexOf('--create-user') + 1];
    const pw = process.argv[process.argv.indexOf('--create-user') + 2];
    const name = process.argv[process.argv.indexOf('--create-user') + 3] || 'Admin';
    if (!email || !pw || pw.length < 8) { console.error('Usage: node server.js --create-user <email> <password 8+ chars> [name]'); process.exit(1); }
    const count = await q('SELECT COUNT(*)::int AS c FROM users');
    const hash = await bcrypt.hash(pw, 12);
    await q('INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING',
      [name, email.toLowerCase(), hash, count.rows[0].c === 0 ? 'admin' : 'customer']);
    console.log('User created (or already existed):', email); process.exit(0);
  })().catch(e => { console.error(e.message); process.exit(1); });
} else if (require.main === module) {
  const port = process.env.PORT || 3000;
  ensureDb().then(() => app.listen(port, () => console.log('EMBERLY VAPE (Vercel version) on http://localhost:' + port)))
    .catch(e => { console.error('Database not ready:', e.message); process.exit(1); });
}
// Vercel Express preset treats server.js itself as a function
// entry: it requires the default export to BE a function/server.
// Export the Express app itself (it IS a function), with helpers
// attached so api/index.js keeps working.
module.exports = app;
module.exports.app = app;
module.exports.dbReady = dbReady;
module.exports.ensureDb = ensureDb;
module.exports.getLastDbError = getLastDbError;
module.exports.default = app;
