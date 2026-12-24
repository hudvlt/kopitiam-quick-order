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
