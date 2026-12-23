const { Pool } = require("pg");

// Postgres errors that retrying will never fix: stop at once with a clear hint.
const FATAL_CODES = {
  "28P01": "password authentication failed, check POSTGRES_USER and POSTGRES_PASSWORD",
  "28000": "the database rejected the connection, check POSTGRES_USER",
  "3D000": "the database does not exist, check POSTGRES_DB",
};

// Errors meaning "the database is down or unreachable right now".
const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "57P01", // admin_shutdown (database stopped)
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now (database starting up)
  "53300", // too_many_connections
]);

function isDatabaseUnavailable(err) {
  if (!err) return false;
  if (UNAVAILABLE_CODES.has(err.code)) return true;
  if (typeof err.code === "string" && err.code.startsWith("08")) return true; // connection_exception class
  return /Connection terminated|timeout exceeded when trying to connect|connection error/i.test(
    err.message || ""
  );
}

function createPool(dbConfig) {
  const pool = new Pool({
    ...dbConfig,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
  });
  // Without this listener, an idle connection dropped by the database (container
  // stopped, network cut) raises an unhandled 'error' event that kills the API.
  // With it, the API stays up, /health reports 503 and it reconnects by itself.
  pool.on("error", (err) => {
    console.error(`[db] lost an idle connection to the database: ${err.message}`);
  });
  return pool;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForDb(pool, { retries = 30, delayMs = 2000 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await pool.query("SELECT 1");
      console.log("[db] database is ready");
      return;
    } catch (err) {
      if (FATAL_CODES[err.code]) {
        throw new Error(`[db] cannot start: ${FATAL_CODES[err.code]} (${err.message})`, {
          cause: err,
        });
      }
      console.log(`[db] waiting for database (${attempt}/${retries}): ${err.message}`);
      await sleep(delayMs);
    }
  }
  throw new Error(`[db] database still unreachable after ${retries} attempts`);
}

// Runs fn(client) inside BEGIN/COMMIT. Any thrown error rolls the whole
// transaction back, so a rejected order never leaves stock half-decremented.
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  let connectionError;
  // A checked-out client that loses its connection between two queries emits
  // 'error'; listen for it so it cannot crash the process.
  const onError = (err) => {
    connectionError = err;
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (isDatabaseUnavailable(err)) connectionError = connectionError || err;
    throw err;
  } finally {
    client.removeListener("error", onError);
    // Passing an error tells the pool to discard this connection instead of reusing it.
    client.release(connectionError);
  }
}

async function initSchema(pool) {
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
    -- Added after the first release: safe to run on an existing volume.
    -- UNIQUE guarantees one order per checkout attempt, even under concurrency.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT UNIQUE;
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
    console.log("[db] seeded the default menu");
  }
}

module.exports = { createPool, waitForDb, withTransaction, initSchema, isDatabaseUnavailable };
