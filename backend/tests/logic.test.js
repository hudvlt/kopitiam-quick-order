const { calculateTotal, validateOrderInput, isSoldOut, parseId } = require("../src/logic");

describe("calculateTotal", () => {
  test("sums price x quantity over every line", () => {
    expect(
      calculateTotal([
        { price_cents: 450, quantity: 2 },
        { price_cents: 250, quantity: 1 },
      ])
    ).toBe(1150);
  });
  test("an empty order costs nothing", () => {
    expect(calculateTotal([])).toBe(0);
  });
});

describe("isSoldOut", () => {
  test("rejects an item marked unavailable", () => {
    expect(isSoldOut({ available: false, stock: 10 }, 1)).toBe(true);
  });
  test("rejects an item with no stock left", () => {
    expect(isSoldOut({ available: true, stock: 0 }, 1)).toBe(true);
  });
  test("rejects a quantity larger than the remaining stock", () => {
    expect(isSoldOut({ available: true, stock: 2 }, 3)).toBe(true);
  });
  test("accepts an available item with enough stock", () => {
    expect(isSoldOut({ available: true, stock: 5 }, 2)).toBe(false);
  });
  test("accepts ordering exactly the last portions", () => {
    expect(isSoldOut({ available: true, stock: 1 }, 1)).toBe(false);
  });
});

describe("validateOrderInput", () => {
  const ok = { items: [{ menu_id: 1, quantity: 2 }], pickup_time: "10:45" };

  test("accepts a valid order", () => {
    expect(validateOrderInput(ok)).toEqual([]);
  });
  test.each([0, -1, 21, 1.5, "2", null])("rejects quantity %p", (quantity) => {
    expect(validateOrderInput({ ...ok, items: [{ menu_id: 1, quantity }] })).toContainEqual(
      expect.stringMatching(/quantity/)
    );
  });
  test("rejects a non-integer menu_id", () => {
    expect(validateOrderInput({ ...ok, items: [{ menu_id: "1", quantity: 1 }] })).toContainEqual(
      expect.stringMatching(/menu_id/)
    );
  });
  test.each(["25:99", "24:00", "9:30", "10h45", "", 1045])("rejects pickup_time %p", (pickup_time) => {
    expect(validateOrderInput({ ...ok, pickup_time })).toContainEqual(
      expect.stringMatching(/pickup_time/)
    );
  });
  test.each(["00:00", "07:05", "23:59"])("accepts pickup_time %p", (pickup_time) => {
    expect(validateOrderInput({ ...ok, pickup_time })).toEqual([]);
  });
  test("rejects an empty item list", () => {
    expect(validateOrderInput({ ...ok, items: [] })).toContainEqual(
      expect.stringMatching(/items/)
    );
  });
  test("rejects a missing body", () => {
    expect(validateOrderInput(undefined).length).toBeGreaterThan(0);
  });
});

describe("parseId", () => {
  test.each([
    ["1", 1],
    ["42", 42],
  ])("parses %p", (raw, expected) => {
    expect(parseId(raw)).toBe(expected);
  });
  test.each(["0", "-1", "1.5", "abc", "1e3", "", "01", "9999999999"])("rejects %p", (raw) => {
    expect(parseId(raw)).toBeNull();
  });
});
