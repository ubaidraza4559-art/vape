const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

// Same pool wiring as the proven gegabyte-vercel / BizPilot Neon setup:
// always SSL with rejectUnauthorized:false when a DATABASE_URL is
// present (Neon requires SSL). A local Postgres that does not offer
// SSL answers the SSL request with "no", and pg then continues
// without encryption, so local dev works too.
function poolConfig() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  if (!url) return null;
  return { connectionString: url, ssl: { rejectUnauthorized: false }, max: 5, connectionTimeoutMillis: 8000, idleTimeoutMillis: 30000, keepAlive: true };
}
const cfg = poolConfig();
const pool = cfg ? new Pool(cfg) : null;
async function q(text, params = []) {
  if (!pool) throw new Error('DATABASE_URL is not set');
  return pool.query(text, params);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS products(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'E-Liquid',
  price INT NOT NULL,
  original_price INT NOT NULL DEFAULT 0,
  image TEXT NOT NULL DEFAULT '',
  stock INT NOT NULL DEFAULT 20,
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);
CREATE TABLE IF NOT EXISTS orders(
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  items JSONB NOT NULL,
  total INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'placed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery JSONB;
`;

async function seedProducts() {
  const count = await q('SELECT COUNT(*)::int AS c FROM products');
  if (count.rows[0].c > 0) return 0; // seed ONLY if the table is empty
  const file = path.join(__dirname, '..', 'data', 'products.json');
  const products = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Chunked multi-row inserts: 2,125 single INSERTs would make the
  // first Vercel cold start far too slow.
  const CHUNK = 250;
  let inserted = 0;
  for (let i = 0; i < products.length; i += CHUNK) {
    const chunk = products.slice(i, i + CHUNK);
    const values = [];
    const params = [];
    chunk.forEach((p, n) => {
      const o = n * 9;
      values.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9})`);
      params.push(
        String(p.id), String(p.name).slice(0, 200), String(p.brand || '').slice(0, 80),
        String(p.category || 'E-Liquid').slice(0, 80),
        parseInt(p.price, 10) || 0, parseInt(p.originalPrice, 10) || 0,
        String(p.image || ''), parseInt(p.stock, 10) || 20, !!p.featured
      );
    });
    await q(
      `INSERT INTO products(id,name,brand,category,price,original_price,image,stock,featured) VALUES ${values.join(',')} ON CONFLICT (id) DO NOTHING`,
      params
    );
    inserted += chunk.length;
  }
  return inserted;
}

// Retryable init (BizPilot fix pattern): ensureDb() runs schema+seed
// once on success and resets on failure so the NEXT request retries
// instead of staying broken after one Neon cold-start timeout.
// It records the last error (sanitized: pg errors never contain the
// password, but any URL is stripped just in case) so /api/health
// can show the real cause. There is NO fallback to another store:
// if Postgres is down, callers get a 503.
let dbReadyFlag = false;
let lastDbError = null;
let initPromise = null;
function sanitizeDbError(e) {
  let m = String((e && e.message) || e || 'Database error');
  m = m.replace(/postgres(ql)?:\/\/[^\s]+/gi, 'postgres://[redacted]');
  return m.slice(0, 300);
}
async function ensureDb() {
  if (dbReadyFlag) return;
  // Concurrency guard: lib/db.js runs ensureDb() once at import
  // (dbReady) AND server.js / api/index.js call it again. Without
  // this, two concurrent inits race on CREATE TABLE / CREATE INDEX
  // and fail with "duplicate key ... pg_class_relname_nsp_index".
  // Concurrent callers share the one in-flight init; a failure
  // resets it so the NEXT request retries.
  if (!initPromise) {
    initPromise = (async () => {
      if (!pool) throw new Error('DATABASE_URL is not set');
      await q(SCHEMA);
      await seedProducts();
      dbReadyFlag = true;
      lastDbError = null;
    })().catch(e => {
      lastDbError = sanitizeDbError(e);
      throw new Error(lastDbError);
    }).finally(() => { initPromise = null; });
  }
  return initPromise;
}
// Must NOT be an unhandled rejected promise at import time (that
// alone can crash a serverless function). It swallows its own
// error; the real retry happens via ensureDb().
const dbReady = ensureDb().catch(() => {});
module.exports = { q, pool, dbReady, ensureDb, getLastDbError: () => lastDbError };
