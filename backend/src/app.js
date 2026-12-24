const express = require("express");
const { calculateTotal, validateOrderInput, parseId } = require("./logic");
const { withTransaction, isDatabaseUnavailable } = require("./db");

const STATUSES = ["pending", "preparing", "ready", "collected", "cancelled"];

// Thrown inside a route or transaction to send a specific HTTP error.
class HttpError extends Error {
  constructor(status, body) {
    super(body.error || "HTTP error");
    this.status = status;
    this.body = body;
  }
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
    const errors = validateOrderInput(req.body);
    if (errors.length > 0) return res.status(400).json({ errors });

    // Lock rows in a stable order (by menu id) so two concurrent orders cannot deadlock.
    const items = [...req.body.items].sort((a, b) => a.menu_id - b.menu_id);

    const order = await withTransaction(pool, async (client) => {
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
        if (r.rowCount === 0) {
          throw new HttpError(409, {
            error: "Item sold out or insufficient stock",
            menu_id: it.menu_id,
          });
        }
        lines.push({ ...r.rows[0], quantity: it.quantity });
      }
      const total = calculateTotal(lines);
      const o = await client.query(
        "INSERT INTO orders (pickup_time, total_cents) VALUES ($1, $2) RETURNING *",
        [req.body.pickup_time, total]
      );
      for (const l of lines) {
        await client.query(
          `INSERT INTO order_items (order_id, menu_id, quantity, unit_price_cents)
           VALUES ($1, $2, $3, $4)`,
          [o.rows[0].id, l.id, l.quantity, l.price_cents]
        );
      }
      return o.rows[0];
    });
    res.status(201).json(order);
  });

  app.get("/orders", async (req, res) => {
    const { rows } = await pool.query("SELECT * FROM orders ORDER BY id");
    res.json(rows);
  });

  app.get("/orders/:id", async (req, res) => {
    const o = await pool.query("SELECT * FROM orders WHERE id = $1", [req.resourceId]);
    if (o.rows.length === 0) return res.status(404).json({ error: "Order not found" });
    const items = await pool.query("SELECT * FROM order_items WHERE order_id = $1", [
      req.resourceId,
    ]);
    res.json({ ...o.rows[0], items: items.rows });
  });

  app.patch("/orders/:id/status", async (req, res) => {
    if (!STATUSES.includes(req.body?.status)) {
      return res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
    }
    const { rows } = await pool.query("UPDATE orders SET status = $1 WHERE id = $2 RETURNING *", [
      req.body.status,
      req.resourceId,
    ]);
    if (rows.length === 0) return res.status(404).json({ error: "Order not found" });
    res.json(rows[0]);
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

module.exports = { createApp, HttpError, STATUSES };
