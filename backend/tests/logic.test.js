const { calculateTotal, validateOrderInput, isSoldOut } = require("../src/logic");

describe("calculateTotal", () => {
  test("somme prix x quantité", () => {
    expect(calculateTotal([
      { price_cents: 450, quantity: 2 },
      { price_cents: 250, quantity: 1 },
    ])).toBe(1150);
  });
});

describe("isSoldOut", () => {
  test("rejette un article indisponible", () => {
    expect(isSoldOut({ available: false, stock: 10 }, 1)).toBe(true);
  });
  test("rejette un stock insuffisant", () => {
    expect(isSoldOut({ available: true, stock: 0 }, 1)).toBe(true);
  });
  test("accepte un article disponible", () => {
    expect(isSoldOut({ available: true, stock: 5 }, 2)).toBe(false);
  });
});

describe("validateOrderInput", () => {
  const ok = { items: [{ menu_id: 1, quantity: 2 }], pickup_time: "10:45" };
  test("commande valide", () => {
    expect(validateOrderInput(ok)).toEqual([]);
  });
  test("quantité invalide", () => {
    expect(validateOrderInput({ ...ok, items: [{ menu_id: 1, quantity: 0 }] }).length).toBeGreaterThan(0);
  });
  test("heure de retrait invalide", () => {
    expect(validateOrderInput({ ...ok, pickup_time: "25:99" }).length).toBeGreaterThan(0);
  });
  test("liste d'articles vide", () => {
    expect(validateOrderInput({ ...ok, items: [] }).length).toBeGreaterThan(0);
  });
});
