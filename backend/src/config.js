// Reads and validates the runtime configuration once, at startup.
// A missing or malformed variable stops the API immediately with a message that
// names the variable, instead of failing later with an obscure database error.

const REQUIRED = ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "DB_HOST"];

function parsePort(name, raw, fallback, errors) {
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`${name} must be a port number between 1 and 65535 (got "${raw}")`);
    return fallback;
  }
  return port;
}

function loadConfig(env = process.env) {
  const errors = [];
  for (const name of REQUIRED) {
    if (typeof env[name] !== "string" || env[name].trim() === "") {
      errors.push(`${name} is missing or empty`);
    }
  }
  const dbPort = parsePort("DB_PORT", env.DB_PORT, 5432, errors);
  const apiPort = parsePort("API_PORT", env.API_PORT, 3000, errors);

  if (errors.length > 0) {
    const err = new Error(
      `Invalid configuration:\n  - ${errors.join("\n  - ")}\nSee .env.example for the expected variables.`
    );
    err.name = "ConfigError";
    err.errors = errors;
    throw err;
  }

  return {
    apiPort,
    db: {
      host: env.DB_HOST,
      port: dbPort,
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB,
    },
  };
}

module.exports = { loadConfig };
