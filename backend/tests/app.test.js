// HTTP-level tests with a fake database pool: they check validation and error
// handling without a running PostgreSQL. The real database paths are covered by
// scripts/e2e.sh against the Docker Compose stack in CI.
const request = require("supertest");
const { createApp } = require("../src/app");

function dbDown() {
  const err = new Error("connect ECONNREFUSED 172.18.0.2:5432");
  err.code = "ECONNREFUSED";
  return err;
}

function makeApp(pool = {}) {
  const fakePool = {
    query: jest.fn(),
    connect: jest.fn(),
    ...pool,
  };
  return { app: createApp({ pool: fakePool }), pool: fakePool };
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("GET /health", () => {
  test("200 when the database answers", async () => {
    const { app } = makeApp({ query: jest.fn().mockResolvedValue({ rows: [] }) });
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", database: "up" });
  });

  test("503 with the cause when the database is down", async () => {
    const { app } = makeApp({ query: jest.fn().mockRejectedValue(dbDown()) });
    const res = await request(app).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.database).toBe("down");
    expect(res.body.error).toMatch(/ECONNREFUSED/);
  });
});

describe("database outage", () => {
  test("GET /menu returns a JSON 503 instead of crashing", async () => {
    const { app } = makeApp({ query: jest.fn().mockRejectedValue(dbDown()) });
    const res = await request(app).get("/menu");
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/Database unavailable/);
  });

  test("POST /orders returns 503 when no connection can be opened", async () => {
    const { app } = makeApp({ connect: jest.fn().mockRejectedValue(dbDown()) });
    const res = await request(app)
      .post("/orders")
      .send({ items: [{ menu_id: 1, quantity: 1 }], pickup_time: "10:45" });
    expect(res.status).toBe(503);
  });
});

describe("POST /orders input validation", () => {
  test("rejects an invalid quantity and pickup time before touching the database", async () => {
    const { app, pool } = makeApp();
    const res = await request(app)
      .post("/orders")
      .send({ items: [{ menu_id: 1, quantity: 0 }], pickup_time: "99:99" });
    expect(res.status).toBe(400);
    expect(res.body.errors).toHaveLength(2);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test("rejects malformed JSON with a clear message", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/orders")
      .set("Content-Type", "application/json")
      .send('{"items": [');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Malformed JSON body");
  });
});

// Fake checked-out client: answers each SQL statement with the first matching rule.
function fakeClient(rules) {
  const query = jest.fn(async (sql) => {
    for (const [pattern, result] of rules) if (pattern.test(sql)) return result;
    return { rowCount: 0, rows: [] };
  });
  return { query, on: jest.fn(), removeListener: jest.fn(), release: jest.fn() };
}

describe("order rules with a fake transaction", () => {
  test("refuses to move a collected order back to pending (409) and rolls back", async () => {
    const client = fakeClient([[/SELECT status FROM orders/, { rowCount: 1, rows: [{ status: "collected" }] }]]);
    const { app } = makeApp({ connect: jest.fn().mockResolvedValue(client) });
    const res = await request(app).patch("/orders/7/status").send({ status: "pending" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: "collected", allowed: [] });
    expect(client.query).toHaveBeenCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalled();
  });

  test("a repeated Idempotency-Key returns the existing order instead of a duplicate", async () => {
    const existing = { id: 12, status: "pending", total_cents: 450, items: [] };
    const client = fakeClient([
      [/idempotency_key = \$1/, { rowCount: 1, rows: [{ id: 12 }] }],
      [/FROM orders o/, { rowCount: 1, rows: [existing] }],
    ]);
    const { app } = makeApp({ connect: jest.fn().mockResolvedValue(client) });
    const res = await request(app)
      .post("/orders")
      .set("Idempotency-Key", "checkout-123456")
      .send({ items: [{ menu_id: 1, quantity: 1 }], pickup_time: "10:45" });
    expect(res.status).toBe(200);
    expect(res.headers["idempotent-replayed"]).toBe("true");
    expect(res.body.id).toBe(12);
    const sql = client.query.mock.calls.map(([q]) => q).join("\n");
    expect(sql).not.toMatch(/UPDATE menu_items/);
    expect(sql).not.toMatch(/INSERT INTO orders/);
  });

  test("a sold-out item is rejected with 409 and a clear reason", async () => {
    const client = fakeClient([
      [/UPDATE menu_items SET stock = stock -/, { rowCount: 0, rows: [] }],
      [/SELECT id, name, stock, available/, { rowCount: 1, rows: [{ id: 1, name: "Nasi Lemak", stock: 0, available: true }] }],
    ]);
    const { app } = makeApp({ connect: jest.fn().mockResolvedValue(client) });
    const res = await request(app)
      .post("/orders")
      .send({ items: [{ menu_id: 1, quantity: 1 }], pickup_time: "10:45" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: "sold_out", error: "Nasi Lemak is sold out", available_stock: 0 });
    expect(client.query).toHaveBeenCalledWith("ROLLBACK");
  });

  test("rejects a malformed Idempotency-Key", async () => {
    const { app, pool } = makeApp();
    const res = await request(app)
      .post("/orders")
      .set("Idempotency-Key", "bad key!")
      .send({ items: [{ menu_id: 1, quantity: 1 }], pickup_time: "10:45" });
    expect(res.status).toBe(400);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe("route parameters and payloads", () => {
  test.each([
    ["patch", "/menu/abc/availability", { available: false }],
    ["patch", "/menu/1.5/stock", { stock: 3 }],
    ["get", "/orders/-1", undefined],
    ["patch", "/orders/x/status", { status: "ready" }],
  ])("%s %s with a bad id returns 400", async (method, path, body) => {
    const { app, pool } = makeApp();
    const res = await request(app)[method](path).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/positive integer/);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test("availability must be a boolean", async () => {
    const { app } = makeApp();
    const res = await request(app).patch("/menu/1/availability").send({ available: "no" });
    expect(res.status).toBe(400);
  });

  test("stock cannot be negative", async () => {
    const { app } = makeApp();
    const res = await request(app).patch("/menu/1/stock").send({ stock: -2 });
    expect(res.status).toBe(400);
  });

  test("unknown status values are rejected", async () => {
    const { app } = makeApp();
    const res = await request(app).patch("/orders/1/status").send({ status: "eaten" });
    expect(res.status).toBe(400);
  });

  test("unknown routes return a JSON 404", async () => {
    const { app } = makeApp();
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/Route not found/);
  });
});
