const { loadConfig } = require("../src/config");

const valid = {
  POSTGRES_USER: "kopitiam",
  POSTGRES_PASSWORD: "secret",
  POSTGRES_DB: "kopitiam",
  DB_HOST: "db",
};

describe("loadConfig", () => {
  test("builds the configuration from valid variables", () => {
    const config = loadConfig({ ...valid, DB_PORT: "5432", API_PORT: "3000" });
    expect(config.apiPort).toBe(3000);
    expect(config.db).toEqual({
      host: "db",
      port: 5432,
      user: "kopitiam",
      password: "secret",
      database: "kopitiam",
    });
  });

  test("uses default ports when they are not set", () => {
    const config = loadConfig(valid);
    expect(config.apiPort).toBe(3000);
    expect(config.db.port).toBe(5432);
  });

  test.each(["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "DB_HOST"])(
    "fails with a clear message when %s is missing",
    (name) => {
      const env = { ...valid };
      delete env[name];
      expect(() => loadConfig(env)).toThrow(`${name} is missing or empty`);
    }
  );

  test("treats a blank value as missing", () => {
    expect(() => loadConfig({ ...valid, POSTGRES_PASSWORD: "   " })).toThrow(
      "POSTGRES_PASSWORD is missing or empty"
    );
  });

  test.each(["abc", "0", "70000", "30.5"])("rejects API_PORT=%p", (API_PORT) => {
    expect(() => loadConfig({ ...valid, API_PORT })).toThrow(/API_PORT must be a port number/);
  });

  test("reports every problem at once", () => {
    try {
      loadConfig({ DB_PORT: "nope" });
      throw new Error("loadConfig should have thrown");
    } catch (err) {
      expect(err.name).toBe("ConfigError");
      expect(err.errors).toHaveLength(5);
    }
  });
});
