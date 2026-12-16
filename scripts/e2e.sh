#!/usr/bin/env bash
set -euo pipefail

BASE="${API_URL:-http://localhost:3000}"

status() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
expect() {
  if [ "$1" != "$2" ]; then
    echo "FAIL: $3 (expected HTTP $2, got $1)"
    exit 1
  fi
  echo "OK: $3 (HTTP $1)"
}

echo "== 1. Health"
expect "$(status "$BASE/health")" 200 "GET /health"

echo "== 2. Menu"
expect "$(status "$BASE/menu")" 200 "GET /menu"

echo "== 3. Mise à 1 portion de stock (Nasi Lemak)"
expect "$(status -X PATCH "$BASE/menu/1/stock" -H 'Content-Type: application/json' -d '{"stock": 1}')" 200 "PATCH stock=1"

echo "== 4. Première commande acceptée"
expect "$(status -X POST "$BASE/orders" -H 'Content-Type: application/json' \
  -d '{"items":[{"menu_id":1,"quantity":1}],"pickup_time":"10:45"}')" 201 "POST /orders (dernière portion)"

echo "== 5. Seconde commande rejetée (épuisé)"
expect "$(status -X POST "$BASE/orders" -H 'Content-Type: application/json' \
  -d '{"items":[{"menu_id":1,"quantity":1}],"pickup_time":"10:50"}')" 409 "POST /orders (article épuisé)"

echo "== 6. Entrée invalide rejetée"
expect "$(status -X POST "$BASE/orders" -H 'Content-Type: application/json' \
  -d '{"items":[{"menu_id":1,"quantity":0}],"pickup_time":"99:99"}')" 400 "POST /orders (entrée invalide)"

echo "== 7. Stock intact (0, jamais négatif)"
STOCK=$(curl -fsS "$BASE/menu" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{console.log(JSON.parse(d).find(i=>i.id===1).stock)})')
if [ "$STOCK" != "0" ]; then
  echo "FAIL: stock attendu 0, obtenu $STOCK"
  exit 1
fi
echo "OK: stock = $STOCK"

echo "All end-to-end checks passed"
