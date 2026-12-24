#!/usr/bin/env bash
# Live fault: the database container stops while the API is serving requests.
# Expected: the API stays up (no crash loop), answers 503 with a clear JSON
# error, and recovers on its own as soon as the database is back.
set -euo pipefail

BASE="${API_URL:-http://localhost:3000}"
status() { curl -s -m 10 -o /tmp/outage-body -w "%{http_code}" "$@" || true; }
backend_state() {
  docker inspect -f '{{.State.Status}}, restarts={{.RestartCount}}, health={{.State.Health.Status}}' \
    "$(docker compose ps -q backend)"
}

echo "== 1. Normal operation"
echo "  GET /health -> $(status "$BASE/health") $(cat /tmp/outage-body)"
echo "  backend: $(backend_state)"

echo "== 2. docker compose stop db"
docker compose stop db
sleep 3

echo "== 3. API while the database is down"
code="$(status "$BASE/health")"
echo "  GET /health -> $code $(cat /tmp/outage-body)"
[ "$code" = "503" ] || { echo "FAIL: expected 503 from /health"; exit 1; }
code="$(status -X POST "$BASE/orders" -H "Content-Type: application/json" \
  -d '{"items":[{"menu_id":2,"quantity":1}],"pickup_time":"09:00"}')"
echo "  POST /orders -> $code $(cat /tmp/outage-body)"
[ "$code" = "503" ] || { echo "FAIL: expected 503 from POST /orders"; exit 1; }
state="$(backend_state)"
echo "  backend: $state"
case "$state" in
  "running, restarts=0,"*) echo "  API process still running, no restart" ;;
  *) echo "FAIL: the backend crashed or restarted"; exit 1 ;;
esac

echo "== 4. docker compose start db"
docker compose start db
for i in $(seq 1 30); do
  code="$(status "$BASE/health")"
  [ "$code" = "200" ] && break
  sleep 2
done
echo "  GET /health -> $code $(cat /tmp/outage-body) (after ~$((i * 2)) s)"
[ "$code" = "200" ] || { echo "FAIL: API did not recover"; exit 1; }
code="$(status -X POST "$BASE/orders" -H "Content-Type: application/json" \
  -d '{"items":[{"menu_id":2,"quantity":1}],"pickup_time":"09:00"}')"
echo "  POST /orders -> $code"
[ "$code" = "201" ] || { echo "FAIL: ordering did not recover"; exit 1; }

echo "== 5. Backend log during the outage"
docker compose logs --no-log-prefix --tail 12 backend | sed 's/^/  /'
echo "Outage check passed: API stayed up, reported 503, recovered without a restart"
