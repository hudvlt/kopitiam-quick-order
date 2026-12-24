#!/usr/bin/env bash
# Scenario 4: menu items and orders survive "docker compose down" followed by
# "docker compose up -d", because PostgreSQL keeps its files in the named volume.
# Set EVIDENCE_DIR=evidence to keep the before/after snapshots.
set -euo pipefail

BASE="${API_URL:-http://localhost:3000}"
DIR="${EVIDENCE_DIR:-$(mktemp -d)}"
mkdir -p "$DIR"

count() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).length)' "$1"; }
snapshot() {
  curl -fsS "$BASE/menu" > "$DIR/$1-menu.json"
  curl -fsS "$BASE/orders" > "$DIR/$1-orders.json"
  echo "  $1: $(count "$DIR/$1-menu.json") menu items, $(count "$DIR/$1-orders.json") orders"
}

if [ "$(curl -fsS "$BASE/orders" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).length))')" = "0" ]; then
  echo "== No orders yet: placing one so there is something to lose"
  curl -fsS -X POST "$BASE/orders" -H "Content-Type: application/json" \
    -d '{"items":[{"menu_id":2,"quantity":1}],"pickup_time":"08:30"}' > /dev/null
fi

echo "== 1. Snapshot before restart"
snapshot before

echo "== 2. docker compose down (containers removed, volume kept)"
docker compose down
docker volume ls --filter name=pgdata --format '  volume still present: {{.Name}}'

echo "== 3. docker compose up -d"
docker compose up -d --wait --wait-timeout 120
docker compose ps

echo "== 4. Snapshot after restart"
snapshot after

echo "== 5. Compare"
diff "$DIR/before-menu.json" "$DIR/after-menu.json" > /dev/null && echo "  menu: identical" \
  || { echo "FAIL: menu changed across restart"; exit 1; }
diff "$DIR/before-orders.json" "$DIR/after-orders.json" > /dev/null && echo "  orders: identical" \
  || { echo "FAIL: orders changed across restart"; exit 1; }
echo "Persistence check passed: no data lost across docker compose down / up -d"
