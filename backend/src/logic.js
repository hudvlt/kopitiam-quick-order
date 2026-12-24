function calculateTotal(items) {
  return items.reduce((sum, i) => sum + i.price_cents * i.quantity, 0);
}

function validateOrderInput(body) {
  const errors = [];
  if (!body || !Array.isArray(body.items) || body.items.length === 0) {
    errors.push("items must be a non-empty array");
  } else {
    body.items.forEach((it, idx) => {
      if (!Number.isInteger(it.menu_id)) {
        errors.push(`items[${idx}].menu_id must be an integer`);
      }
      if (!Number.isInteger(it.quantity) || it.quantity < 1 || it.quantity > 20) {
        errors.push(`items[${idx}].quantity must be an integer between 1 and 20`);
      }
    });
  }
  const t = body && body.pickup_time;
  if (typeof t !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) {
    errors.push("pickup_time must be HH:MM (24h)");
  }
  return errors;
}

function isSoldOut(item, quantity) {
  return !item.available || item.stock < quantity;
}

// Route ids arrive as strings ("12", "abc", "1.5"). Returns a positive integer or null.
function parseId(raw) {
  if (typeof raw !== "string" || !/^[1-9]\d{0,8}$/.test(raw)) return null;
  return Number(raw);
}

module.exports = { calculateTotal, validateOrderInput, isSoldOut, parseId };
