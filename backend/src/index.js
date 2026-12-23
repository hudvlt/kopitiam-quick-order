const { loadConfig } = require("./config");
const { createPool, waitForDb, initSchema } = require("./db");
const { createApp } = require("./app");

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`[config] ${err.message}`);
    process.exit(1);
  }

  const pool = createPool(config.db);
  await waitForDb(pool);
  await initSchema(pool);

  const app = createApp({ pool });
  const server = app.listen(config.apiPort, () => {
    console.log(`[api] listening on port ${config.apiPort}`);
  });

  // `docker compose down` sends SIGTERM: stop taking new requests, let in-flight
  // orders commit, close the database pool, then exit cleanly.
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[api] ${signal} received, finishing in-flight requests`);
    setTimeout(() => {
      console.error("[api] forced exit: requests still running after 8 s");
      process.exit(1);
    }, 8000).unref();
    server.close(async () => {
      await pool.end().catch(() => {});
      console.log("[api] shutdown complete");
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
