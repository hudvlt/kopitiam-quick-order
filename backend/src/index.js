const express = require("express");
const { pool, waitForDb, initSchema } = require("./db");
const { calculateTotal, validateOrderInput } = require("./logic");

const app = express();
app.use(express.json());

const STATUSES = ["pending", "preparing", "ready", "collected", "cancelled"];

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch (err) {
    res.status(503).json({ status: "unavailable", error: err.message });
  }
});

app.get("/menu", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM menu_items ORDER BY id");
  res.json(rows);
});

app.patch("/menu/:id/availability", async (req, res) => {
  if (typeof req.body.available !== "boolean") {
    return res.status(400).json({ error: "available must be a boolean" });
  }
  const { rows } = await pool.query(
    "UPDATE menu_items SET available = $1 WHERE id = $2 RETURNING *",
    [req.body.available, req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Item not found" });
  res.json(rows[0]);
});

app.patch("/menu/:id/stock", async (req, res) => {
  if (!Number.isInteger(req.body.stock) || req.body.stock < 0) {
    return res.status(400).json({ error: "stock must be an integer >= 0" });
  }
  const { rows } = await pool.query(
    "UPDATE menu_items SET stock = $1 WHERE id = $2 RETURNING *",
    [req.body.stock, req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Item not found" });
  res.json(rows[0]);
});

app.post("/orders", async (req, res) => {
  const errors = validateOrderInput(req.body);
  if (errors.length > 0) return res.status(400).json({ errors });

  const items = [...req.body.items].sort((a, b) => a.menu_id - b.menu_id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lines = [];
    for (const it of items) {
      // Décrément atomique : échoue si épuisé, indisponible ou stock insuffisant
      const r = await client.query(
        `UPDATE menu_items SET stock = stock - $1
         WHERE id = $2 AND available = TRUE AND stock >= $1
         RETURNING id, name, price_cents`,
        [it.quantity, it.menu_id]
      );
      if (r.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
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
    await client.query("COMMIT");
    res.status(201).json(o.rows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  } finally {
    client.release();
  }
});

app.get("/orders", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM orders ORDER BY id");
  res.json(rows);
});

app.get("/orders/:id", async (req, res) => {
  const o = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  if (o.rows.length === 0) return res.status(404).json({ error: "Order not found" });
  const items = await pool.query(
    "SELECT * FROM order_items WHERE order_id = $1",
    [req.params.id]
  );
  res.json({ ...o.rows[0], items: items.rows });
});

app.patch("/orders/:id/status", async (req, res) => {
  if (!STATUSES.includes(req.body.status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET status = $1 WHERE id = $2 RETURNING *",
    [req.body.status, req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Order not found" });
  res.json(rows[0]);
});

async function main() {
  await waitForDb();
  await initSchema();
  const port = Number(process.env.API_PORT || 3000);
  app.listen(port, () => console.log(`API listening on port ${port}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
