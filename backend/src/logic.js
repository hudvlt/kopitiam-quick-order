// Pure business rules for the kopitiam ordering flow. No database access here,
// so every rule can be unit tested on its own.

const MAX_QUANTITY_PER_ITEM = 20;
const PICKUP_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;

const STATUSES = ["pending", "preparing", "ready", "collected", "cancelled"];

// Kitchen workflow: an order only moves forward, and can be cancelled only
// while it is still pending (nothing has been cooked yet).
const TRANSITIONS = {
  pending: ["preparing", "cancelled"],
  preparing: ["ready"],
  ready: ["collected"],
  collected: [],
  cancelled: [],
};

function calculateTotal(items) {
  return items.reduce((sum, i) => sum + i.price_cents * i.quantity, 0);
}

function validateOrderInput(body) {
  const errors = [];
  if (!body || !Array.isArray(body.items) || body.items.length === 0) {
    errors.push("items must be a non-empty array");
  } else {
    const totals = new Map();
    body.items.forEach((it, idx) => {
      if (!it || typeof it !== "object") {
        errors.push(`items[${idx}] must be an object with menu_id and quantity`);
        return;
      }
      if (!Number.isInteger(it.menu_id) || it.menu_id < 1) {
        errors.push(`items[${idx}].menu_id must be a positive integer`);
      }
      if (!Number.isInteger(it.quantity) || it.quantity < 1 || it.quantity > MAX_QUANTITY_PER_ITEM) {
        errors.push(`items[${idx}].quantity must be an integer between 1 and ${MAX_QUANTITY_PER_ITEM}`);
      } else {
        totals.set(it.menu_id, (totals.get(it.menu_id) || 0) + it.quantity);
      }
    });
    for (const [menuId, quantity] of totals) {
      if (quantity > MAX_QUANTITY_PER_ITEM) {
        errors.push(`total quantity for menu_id ${menuId} must not exceed ${MAX_QUANTITY_PER_ITEM}`);
      }
    }
  }
  const t = body && body.pickup_time;
  if (typeof t !== "string" || !PICKUP_TIME.test(t)) {
    errors.push("pickup_time must be HH:MM (24h)");
  }
  return errors;
}

// Merges repeated lines for the same item (1 nasi lemak + 1 nasi lemak -> 2) and
// sorts by menu id, so concurrent orders always lock rows in the same order.
function normalizeItems(items) {
  const totals = new Map();
  for (const { menu_id, quantity } of items) {
    totals.set(menu_id, (totals.get(menu_id) || 0) + quantity);
  }
  return [...totals.entries()]
    .sort(([a], [b]) => a - b)
    .map(([menu_id, quantity]) => ({ menu_id, quantity }));
}

// Why an item cannot be ordered in this quantity, or null if it can.
function stockRejectionReason(item, quantity) {
  if (!item.available) return "unavailable";
  if (item.stock <= 0) return "sold_out";
  if (item.stock < quantity) return "insufficient_stock";
  return null;
}

function isSoldOut(item, quantity) {
  return stockRejectionReason(item, quantity) !== null;
}

function allowedNextStatuses(from) {
  return TRANSITIONS[from] || [];
}

function canTransition(from, to) {
  return allowedNextStatuses(from).includes(to);
}

function isValidIdempotencyKey(key) {
  return typeof key === "string" && IDEMPOTENCY_KEY.test(key);
}

// Route ids arrive as strings ("12", "abc", "1.5"). Returns a positive integer or null.
function parseId(raw) {
  if (typeof raw !== "string" || !/^[1-9]\d{0,8}$/.test(raw)) return null;
  return Number(raw);
}

module.exports = {
  STATUSES,
  MAX_QUANTITY_PER_ITEM,
  calculateTotal,
  validateOrderInput,
  normalizeItems,
  stockRejectionReason,
  isSoldOut,
  allowedNextStatuses,
  canTransition,
  isValidIdempotencyKey,
  parseId,
};
