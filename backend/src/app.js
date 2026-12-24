const express = require("express");
const {
  STATUSES,
  calculateTotal,
  validateOrderInput,
  normalizeItems,
  stockRejectionReason,
  allowedNextStatuses,
  canTransition,
  isValidIdempotencyKey,
  parseId,
} = require("./logic");
const { withTransaction, isDatabaseUnavailable } = require("./db");

// One query returns orders with their lines and item names, for the app and the kitchen.
const ORDER_QUERY = `
  SELECT o.id, o.pickup_time, o.status, o.total_cents, o.created_at,
         COALESCE(
           json_agg(
             json_build_object(
               'menu_id', oi.menu_id, 'name', m.name,
               'quantity', oi.quantity, 'unit_price_cents', oi.unit_price_cents
             ) ORDER BY oi.id
           ) FILTER (WHERE oi.id IS NOT NULL),
           '[]'
         ) AS items
  FROM orders o
  LEFT JOIN order_items oi ON oi.order_id = o.id
  LEFT JOIN menu_items m ON m.id = oi.menu_id`;

async function fetchOrder(db, id) {
  const { rows } = await db.query(`${ORDER_QUERY} WHERE o.id = $1 GROUP BY o.id`, [id]);
  return rows[0] || null;
}

// Thrown inside a route or transaction to send a specific HTTP error.
class HttpError extends Error {
  constructor(status, body) {
    super(body.error || "HTTP error");
    this.status = status;
    this.body = body;
  }
}

// Explains why the atomic stock update matched no row.
async function stockError(client, line) {
  const { rows } = await client.query(
    "SELECT id, name, stock, available FROM menu_items WHERE id = $1",
    [line.menu_id]
  );
  if (rows.length === 0) {
    return new HttpError(404, { error: `Menu item ${line.menu_id} does not exist`, menu_id: line.menu_id });
  }
  const item = rows[0];
  const reason = stockRejectionReason(item, line.quantity) || "stock_changed";
  const messages = {
    unavailable: `${item.name} is not available right now`,
    sold_out: `${item.name} is sold out`,
    insufficient_stock: `Only ${item.stock} ${item.name} left`,
    stock_changed: `Stock for ${item.name} just changed, please retry`,
  };
  return new HttpError(409, {
    error: messages[reason],
    reason,
    menu_id: item.id,
    name: item.name,
    available_stock: item.available ? item.stock : 0,
  });
}

// Logs every write and every error. Successful GETs (menu polling, health
// checks) are skipped so the log stays readable during a live demo.
function requestLogger(req, res, next) {
  const start = Date.now();
  res.on("finish", () => {
    if (req.method === "GET" && res.statusCode < 400) return;
    console.log(
      `${new Date().toISOString()} ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start} ms)`
    );
  });
  next();
}

function createApp({ pool }) {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger);
  app.use(express.json({ limit: "20kb" }));

  // Every :id in a route must be a positive integer, checked before any SQL runs.
  app.param("id", (req, res, next, raw) => {
    const id = parseId(raw);
    if (id === null) return res.status(400).json({ error: "id must be a positive integer" });
    req.resourceId = id;
    next();
  });

  app.get("/health", async (req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", database: "up" });
    } catch (err) {
      res.status(503).json({ status: "degraded", database: "down", error: err.message });
    }
  });

  app.get("/menu", async (req, res) => {
    const { rows } = await pool.query("SELECT * FROM menu_items ORDER BY id");
    res.json(rows);
  });

  app.patch("/menu/:id/availability", async (req, res) => {
    if (typeof req.body?.available !== "boolean") {
      return res.status(400).json({ error: "available must be a boolean" });
    }
    const { rows } = await pool.query(
      "UPDATE menu_items SET available = $1 WHERE id = $2 RETURNING *",
      [req.body.available, req.resourceId]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Item not found" });
    res.json(rows[0]);
  });

  app.patch("/menu/:id/stock", async (req, res) => {
    if (!Number.isInteger(req.body?.stock) || req.body.stock < 0) {
      return res.status(400).json({ error: "stock must be an integer >= 0" });
    }
    const { rows } = await pool.query(
      "UPDATE menu_items SET stock = $1 WHERE id = $2 RETURNING *",
      [req.body.stock, req.resourceId]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Item not found" });
    res.json(rows[0]);
  });

  app.post("/orders", async (req, res) => {
    const idempotencyKey = req.get("Idempotency-Key");
    if (idempotencyKey !== undefined && !isValidIdempotencyKey(idempotencyKey)) {
      return res.status(400).json({
        error: "Idempotency-Key must be 8 to 100 characters: letters, digits, '-' or '_'",
      });
    }
    const errors = validateOrderInput(req.body);
    if (errors.length > 0) return res.status(400).json({ errors });

    // Repeated lines are merged and sorted by menu id, so concurrent orders always
    // lock rows in the same order and cannot deadlock.
    const items = normalizeItems(req.body.items);

    const result = await withTransaction(pool, async (client) => {
      if (idempotencyKey) {
        // A double tap or a retry after a network error sends the same key twice.
        // The advisory lock makes the second request wait for the first one, then
        // it gets the order that was already created instead of a duplicate.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [idempotencyKey]);
        const existing = await client.query(
          "SELECT id FROM orders WHERE idempotency_key = $1",
          [idempotencyKey]
        );
        if (existing.rowCount > 0) {
          return { order: await fetchOrder(client, existing.rows[0].id), replayed: true };
        }
      }

      const lines = [];
      for (const it of items) {
        // Atomic decrement: matches no row if the item is unavailable or the stock is
        // too low, so two orders racing for the last portion can never both succeed.
        const r = await client.query(
          `UPDATE menu_items SET stock = stock - $1
           WHERE id = $2 AND available = TRUE AND stock >= $1
           RETURNING id, name, price_cents`,
          [it.quantity, it.menu_id]
        );
        if (r.rowCount === 0) throw await stockError(client, it);
        lines.push({ ...r.rows[0], quantity: it.quantity });
      }

      const o = await client.query(
        `INSERT INTO orders (pickup_time, total_cents, idempotency_key)
         VALUES ($1, $2, $3)
         RETURNING id, pickup_time, status, total_cents, created_at`,
        [req.body.pickup_time, calculateTotal(lines), idempotencyKey || null]
      );
      for (const l of lines) {
        await client.query(
          `INSERT INTO order_items (order_id, menu_id, quantity, unit_price_cents)
           VALUES ($1, $2, $3, $4)`,
          [o.rows[0].id, l.id, l.quantity, l.price_cents]
        );
      }
      const order = {
        ...o.rows[0],
        items: lines.map((l) => ({
          menu_id: l.id,
          name: l.name,
          quantity: l.quantity,
          unit_price_cents: l.price_cents,
        })),
      };
      return { order, replayed: false };
    });

    if (result.replayed) {
      res.set("Idempotent-Replayed", "true");
      return res.status(200).json(result.order);
    }
    res.status(201).json(result.order);
  });

  app.get("/orders", async (req, res) => {
    const { rows } = await pool.query(`${ORDER_QUERY} GROUP BY o.id ORDER BY o.id`);
    res.json(rows);
  });

  app.get("/orders/:id", async (req, res) => {
    const order = await fetchOrder(pool, req.resourceId);
    if (!order) return res.status(404).json({ error: "Order not found" });
    res.json(order);
  });

  app.patch("/orders/:id/status", async (req, res) => {
    const target = req.body?.status;
    if (!STATUSES.includes(target)) {
      return res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
    }
    const id = req.resourceId;

    await withTransaction(pool, async (client) => {
      const current = await client.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [id]);
      if (current.rowCount === 0) throw new HttpError(404, { error: "Order not found" });
      const from = current.rows[0].status;
      if (from === target) return; // same status twice (double tap): nothing to do

      if (!canTransition(from, target)) {
        throw new HttpError(409, {
          error: `Cannot change an order from ${from} to ${target}`,
          status: from,
          allowed: allowedNextStatuses(from),
        });
      }
      await client.query("UPDATE orders SET status = $1 WHERE id = $2", [target, id]);

      if (target === "cancelled") {
        // Give the portions back so other customers can order them. Rows are
        // locked in menu id order, like new orders do, to avoid deadlocks.
        await client.query(
          `SELECT id FROM menu_items
           WHERE id IN (SELECT menu_id FROM order_items WHERE order_id = $1)
           ORDER BY id FOR UPDATE`,
          [id]
        );
        await client.query(
          `UPDATE menu_items m SET stock = m.stock + s.quantity
           FROM (SELECT menu_id, SUM(quantity)::int AS quantity
                 FROM order_items WHERE order_id = $1 GROUP BY menu_id) s
           WHERE m.id = s.menu_id`,
          [id]
        );
      }
    });
    res.json(await fetchOrder(pool, id));
  });

  app.use((req, res) => {
    res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
  });

  // Central error handler: every failure becomes a JSON response the mobile app can show.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Malformed JSON body" });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body too large" });
    }
    if (isDatabaseUnavailable(err)) {
      console.error(`[db] ${req.method} ${req.originalUrl} failed, database unavailable: ${err.message}`);
      return res.status(503).json({ error: "Database unavailable, please retry in a few seconds" });
    }
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  });

  return app;
}

module.exports = { createApp, HttpError };
