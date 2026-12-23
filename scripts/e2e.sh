#!/usr/bin/env bash
# End-to-end API checks against a running stack (docker compose up -d --wait).
# Used by the CI "integration" job. Safe to run locally, but it changes stock
# levels and adds orders: run `docker compose down -v` to go back to the seed data.
set -euo pipefail

BASE="${API_URL:-http://localhost:3000}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASSED=0

fail() { echo "FAIL: $*"; exit 1; }
pass() { PASSED=$((PASSED + 1)); echo "  ok  $*"; }

# call METHOD PATH BODY [extra curl args...]: prints the HTTP status, keeps the body in $TMP/body
call() {
  local method="$1" path="$2" body="$3"
  shift 3
  local args=(-s -o "$TMP/body" -w "%{http_code}" -X "$method" "$BASE$path" -H "Content-Type: application/json")
  if [ -n "$body" ]; then args+=(-d "$body"); fi
  curl "${args[@]}" "$@"
}

# js EXPR: evaluates EXPR on the last response body, parsed as `d`
js() {
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(eval(process.argv[2]))' "$TMP/body" "$1"
}

expect_status() {
  if [ "$1" != "$2" ]; then
    echo "  response body: $(cat "$TMP/body")"
    fail "$3 (expected HTTP $2, got $1)"
  fi
  pass "$3 -> HTTP $1"
}

expect_eq() {
  if [ "$1" != "$2" ]; then fail "$3 (expected '$2', got '$1')"; fi
  pass "$3: $1"
}

order_body() { printf '{"items":[{"menu_id":%s,"quantity":%s}],"pickup_time":"%s"}' "$1" "$2" "$3"; }

stock_of() {
  call GET /menu "" > /dev/null
  js "d.find(i => i.id === $1).stock"
}

set_item() { # id stock available
  call PATCH "/menu/$1/stock" "{\"stock\": $2}" > /dev/null
  call PATCH "/menu/$1/availability" "{\"available\": $3}" > /dev/null
}

# burst N BODY [extra curl args...]: sends N identical orders at the same time,
# then counts the status codes in $TMP/burst/*.code
burst() {
  local n="$1" body="$2"
  shift 2
  rm -rf "$TMP/burst" && mkdir "$TMP/burst"
  for i in $(seq 1 "$n"); do
    curl -s -o "$TMP/burst/$i.body" -w "%{http_code}" -X POST "$BASE/orders" \
      -H "Content-Type: application/json" -d "$body" "$@" > "$TMP/burst/$i.code" &
  done
  wait
}
count_code() { grep -lx "$1" "$TMP"/burst/*.code 2> /dev/null | wc -l | tr -d ' '; }

echo "== 1. Health and menu"
expect_status "$(call GET /health "")" 200 "GET /health"
expect_eq "$(js d.database)" "up" "database status"
expect_status "$(call GET /menu "")" 200 "GET /menu"
expect_eq "$(js 'd.some(i => i.name === "Nasi Lemak")')" "true" "menu contains Nasi Lemak"

echo "== 2. Invalid input is rejected"
expect_status "$(call POST /orders "$(order_body 1 0 99:99)")" 400 "quantity 0 and pickup 99:99"
expect_eq "$(js d.errors.length)" "2" "number of validation errors"
expect_status "$(call POST /orders '{"items": [')" 400 "malformed JSON"
expect_status "$(call POST /orders "$(order_body 1 21 10:45)")" 400 "quantity above 20"
expect_status "$(call PATCH /menu/abc/stock '{"stock": 1}')" 400 "non-numeric id"
expect_status "$(call POST /orders "$(order_body 9999 1 10:45)")" 404 "unknown menu item"

echo "== 3. Sold-out race: two simultaneous orders for the last Nasi Lemak"
set_item 1 1 true
expect_eq "$(stock_of 1)" "1" "Nasi Lemak stock before"
burst 2 "$(order_body 1 1 10:45)"
expect_eq "$(count_code 201)" "1" "orders accepted (201)"
expect_eq "$(count_code 409)" "1" "orders rejected (409)"
rejected="$(grep -lx 409 "$TMP"/burst/*.code)"
cp "${rejected%.code}.body" "$TMP/body"
echo "  rejected order response: $(cat "$TMP/body")"
expect_eq "$(js d.reason)" "sold_out" "rejection reason"
expect_eq "$(stock_of 1)" "0" "Nasi Lemak stock after (never negative)"
expect_status "$(call POST /orders "$(order_body 1 1 10:50)")" 409 "late order for a sold-out item"

echo "== 4. Peak-hour burst: 20 simultaneous orders for 5 Roti Canai"
set_item 3 5 true
burst 20 "$(order_body 3 1 12:15)"
expect_eq "$(count_code 201)" "5" "orders accepted (201)"
expect_eq "$(count_code 409)" "15" "orders rejected (409)"
expect_eq "$(stock_of 3)" "0" "Roti Canai stock after"

echo "== 5. Operator marks an item unavailable"
set_item 2 50 true
expect_status "$(call PATCH /menu/2/availability '{"available": false}')" 200 "mark Teh Tarik unavailable"
expect_status "$(call POST /orders "$(order_body 2 1 11:00)")" 409 "order an unavailable item"
expect_eq "$(js d.reason)" "unavailable" "rejection reason"
expect_status "$(call PATCH /menu/2/availability '{"available": true}')" 200 "mark Teh Tarik available again"
expect_status "$(call POST /orders "$(order_body 2 1 11:00)")" 201 "order it again"

echo "== 6. Duplicate protection: the same checkout sent 5 times at once"
set_item 4 50 true
key="e2e-$(date +%s)-$RANDOM"
burst 5 "$(order_body 4 2 11:30)" -H "Idempotency-Key: $key"
expect_eq "$(count_code 201)" "1" "orders created (201)"
expect_eq "$(count_code 200)" "4" "replays of the same order (200)"
ids="$(for f in "$TMP"/burst/*.body; do node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).id)' "$f"; done | sort -u | wc -l | tr -d ' ')"
expect_eq "$ids" "1" "distinct order ids returned"
expect_eq "$(stock_of 4)" "48" "Kopi O stock (decremented once)"

echo "== 7. Order total"
call GET /menu "" > /dev/null
expected_total="$(js 'd.find(i => i.id === 4).price_cents * 2 + d.find(i => i.id === 2).price_cents')"
expect_status "$(call POST /orders '{"items":[{"menu_id":4,"quantity":2},{"menu_id":2,"quantity":1}],"pickup_time":"11:45"}')" 201 "order 2 Kopi O + 1 Teh Tarik"
expect_eq "$(js d.total_cents)" "$expected_total" "total in cents"
expect_eq "$(js d.items.length)" "2" "order lines"

echo "== 8. Status workflow"
order_id="$(js d.id)"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "preparing"}')" 200 "pending -> preparing"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "pending"}')" 409 "preparing -> pending (backwards)"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "ready"}')" 200 "preparing -> ready"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "collected"}')" 200 "ready -> collected"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "cancelled"}')" 409 "collected -> cancelled"
expect_status "$(call GET "/orders/$order_id" "")" 200 "GET /orders/$order_id"
expect_eq "$(js d.status)" "collected" "final status"

echo "== 9. Cancelling a pending order gives the portions back"
before="$(stock_of 4)"
expect_status "$(call POST /orders "$(order_body 4 3 12:00)")" 201 "order 3 Kopi O"
order_id="$(js d.id)"
expect_eq "$(stock_of 4)" "$((before - 3))" "Kopi O stock after ordering"
expect_status "$(call PATCH "/orders/$order_id/status" '{"status": "cancelled"}')" 200 "pending -> cancelled"
expect_eq "$(stock_of 4)" "$before" "Kopi O stock after cancelling"

echo
echo "All $PASSED end-to-end checks passed"
