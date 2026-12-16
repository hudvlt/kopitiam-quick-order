const { Pool } = require("pg");

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDb(retries = 30, delayMs = 2000) {
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query("SELECT 1");
      console.log("Database is ready");
      return;
    } catch (err) {
      console.log(`Waiting for database (${i}/${retries}): ${err.message}`);
      await sleep(delayMs);
    }
  }
  throw new Error("Database not reachable");
}

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menu_items (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
      available BOOLEAN NOT NULL DEFAULT TRUE
    );
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      pickup_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      total_cents INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      menu_id INTEGER NOT NULL REFERENCES menu_items(id),
      quantity INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );
  `);
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM menu_items");
  if (rows[0].n === 0) {
    await pool.query(`
      INSERT INTO menu_items (name, price_cents, stock) VALUES
        ('Nasi Lemak', 450, 20),
        ('Teh Tarik', 250, 50),
        ('Roti Canai', 200, 30),
        ('Kopi O', 180, 50)
    `);
  }
}

module.exports = { pool, waitForDb, initSchema };
