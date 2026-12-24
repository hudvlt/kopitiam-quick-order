# Verification & Troubleshooting Log

Kopitiam & Warung Quick-Order · DevOps Essentials team project
Team: Hugo Devalet, Estelle Coudon

This log covers the four failure scenarios required by the assessment brief, one extra runtime fault (database stopped while the API runs, the most likely live-demo injection), and the problems we hit while building the project.

## How the proofs are produced

| Source | What it proves | Where |
|---|---|---|
| CI run on `main` (job `integration`) | Scenarios 1 and 4, database outage, on a fresh Ubuntu runner with Docker Compose | Actions tab → latest green run → `integration` job log, and the `compose-logs-<sha>` artifact |
| Manual CI run with `simulate_config_fault` | Scenario 3 | Actions tab → the failed run |
| `./scripts/collect-evidence.sh` on a team laptop | Scenarios 1, 2, 3 (local part), 4 and database outage | `evidence/*.txt`, `evidence/*.json` |

Every file in `evidence/` starts with the date, Docker version and commit it was recorded on. Nothing in this folder is written by hand.

## Summary

| # | Scenario | Status | Proof |
|---|---|---|---|
| 1 | Sold-out race condition | [ ] Verified | `evidence/scenario1-race.txt` · CI run: _link_ |
| 2 | Database startup delay | [ ] Verified | `evidence/scenario2-startup.txt` |
| 3 | Bad environment variable in CI | [ ] Verified | `evidence/scenario3-ci-failure.txt` · failed CI run: _link_ · `evidence/scenario3-local-check.txt` |
| 4 | Container restart persistence | [ ] Verified | `evidence/scenario4-persistence.txt`, `evidence/before-*.json`, `evidence/after-*.json` · CI run: _link_ |
| + | Database stopped at runtime | [ ] Verified | `evidence/db-outage.txt` · CI run: _link_ |

> Scenarios 1, 2 and 4 were first verified on 2026-12-16 (commit `0852ac3`). Tick each box once the proof has been regenerated on the final version of `main`.

---

## Scenario 1: Sold-out race condition

**Requirement.** Two mobile orders arrive at the same time for the last nasi lemak. The API must accept one and reject the other cleanly, without overselling or corrupting the stock count.

**How the system handles it.**

- `POST /orders` takes stock with one atomic statement inside a transaction (`backend/src/app.js`):
  `UPDATE menu_items SET stock = stock - $qty WHERE id = $id AND available = TRUE AND stock >= $qty`.
  PostgreSQL locks the row; the second transaction waits, re-checks `stock >= $qty` on the updated row, matches nothing, and the API answers `409` with `reason: "sold_out"`. The whole order is rolled back.
- Lines are merged and sorted by menu id, so concurrent multi-item orders lock rows in the same order and cannot deadlock.
- The `CHECK (stock >= 0)` constraint is a last line of defence: the stock can never be negative.
- Related duplicate risk: the mobile app sends an `Idempotency-Key`; the same checkout sent several times creates one order only.

**How to reproduce.**

```bash
docker compose up -d --build --wait
./scripts/e2e.sh        # step 3: 2 simultaneous orders, step 4: 20 orders for 5 portions, step 6: duplicates
```

Manual version for the live demo:

```bash
curl -s -X PATCH localhost:3000/menu/1/stock -H 'Content-Type: application/json' -d '{"stock":1}'
for i in 1 2; do
  curl -s -w "  -> HTTP %{http_code}\n" -X POST localhost:3000/orders \
    -H 'Content-Type: application/json' \
    -d '{"items":[{"menu_id":1,"quantity":1}],"pickup_time":"10:45"}' &
done; wait
curl -s localhost:3000/menu    # Nasi Lemak stock: 0
```

**Expected result.** Exactly one `201` and one `409 {"error":"Nasi Lemak is sold out","reason":"sold_out",...}`; Nasi Lemak stock `0`. With 20 simultaneous orders for 5 portions: exactly 5 accepted, 15 rejected, stock `0`.

**Proof.** `evidence/scenario1-race.txt` (section 3 and 4 of the e2e output) and the `integration` job log of the CI run: _paste link_.

**Status:** [ ] Verified on: ____

---

## Scenario 2: Database startup delay

**Requirement.** The backend starts before the database accepts connections. Healthchecks and `depends_on` must prevent crash loops until the database is ready.

**How the system handles it.**

- `db` has a healthcheck (`pg_isready`, every 5 s, 10 retries, 10 s start period).
- `backend` has `depends_on: db: condition: service_healthy`: Compose does not even start the API container before the database is healthy.
- Defence in depth: the API itself retries `SELECT 1` up to 30 times (2 s apart) before giving up (`waitForDb` in `backend/src/db.js`), and stops immediately with a clear message on errors retrying cannot fix (wrong password, unknown database).
- The backend has its own healthcheck on `/health`; CI uses `docker compose up --wait`, which only returns once both services are healthy.

**How to reproduce.** `scripts/docker-compose.slowdb.yml` delays PostgreSQL by 25 s:

```bash
./scripts/scenario2.sh
```

**Expected result.** At T+10 s, `db` is `health: starting` and `backend` is only `Created` (not running). At T+40 s both are `healthy`, the backend log shows `database is ready` then `listening on port 3000`, its restart count is `0`, and `/health` answers `{"status":"ok"}`.

**Proof.** `evidence/scenario2-startup.txt`.

**Status:** [ ] Verified on: ____

---

## Scenario 3: Bad environment variable in CI

**Requirement.** A missing or malformed configuration value must fail the GitHub Actions pipeline early, with clear diagnostic logs, instead of passing or deploying a broken build.

**How the system handles it.**

- `validate-config` is the first job of `.github/workflows/ci.yml`. It runs `scripts/check-config.sh`, which checks that `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` are set and well formed and prints a GitHub error annotation naming the variable.
- Every other job depends on it (`needs:`), so nothing is built, tested, published or bundled when it fails.
- Two more safety nets: `docker-compose.yml` uses `${VAR:?VAR is required}`, and the API validates its own configuration at startup (`backend/src/config.js`).

**How to reproduce, without touching the real secrets.** GitHub → Actions → CI → *Run workflow* → choose `simulate_config_fault`:

- `missing-password`: the job removes `POSTGRES_PASSWORD` before the check
- `malformed-db-name`: the job sets `POSTGRES_DB` to `kopitiam-db!`

Alternative (real missing secret): rename the `POSTGRES_PASSWORD` repository secret, re-run the workflow, then restore it.

Local part (same script):

```bash
env -u POSTGRES_PASSWORD POSTGRES_USER=kopitiam POSTGRES_DB=kopitiam ./scripts/check-config.sh
```

**Expected result.** The run fails in `validate-config` after a few seconds. The log shows a red “Missing configuration” annotation and:

```
POSTGRES_PASSWORD is not set. Locally: add it to .env. In CI: Settings > Secrets and variables > Actions.
Configuration check failed with 1 error(s): stopping here, nothing was built or deployed.
```

and `lint-and-test`, `integration`, `mobile-build` and `publish-image` are all skipped.

**Proof.** Link to the failed run: _paste link_. Copy the `validate-config` log into `evidence/scenario3-ci-failure.txt` and add a screenshot of the run graph showing the skipped jobs. Local run: `evidence/scenario3-local-check.txt`.

**Status:** [ ] Verified on: ____

---

## Scenario 4: Container restart persistence

**Requirement.** `docker compose down` followed by `docker compose up -d` keeps every menu item and order, thanks to a Docker volume.

**How the system handles it.** PostgreSQL stores its data in the named volume `pgdata` (`/var/lib/postgresql/data`). `docker compose down` removes containers and networks but not named volumes; only `docker compose down -v` deletes it. At startup the API creates tables with `CREATE TABLE IF NOT EXISTS` and seeds the menu only if it is empty, so a restart never overwrites data. On `down`, the API receives `SIGTERM`, finishes in-flight requests and closes its connections cleanly.

**How to reproduce.**

```bash
./scripts/persistence-check.sh
```

It snapshots `/menu` and `/orders`, runs `docker compose down`, shows the volume still exists, runs `docker compose up -d --wait`, snapshots again and compares.

**Expected result.** `menu: identical`, `orders: identical`, `Persistence check passed`.

**Proof.** `evidence/scenario4-persistence.txt`, `evidence/before-menu.json`, `evidence/after-menu.json`, `evidence/before-orders.json`, `evidence/after-orders.json`, and the `integration` job log: _paste link_.

**Status:** [ ] Verified on: ____

---

## Extra: database stopped while the API runs

**Why.** This is the most likely fault injected during the live demo (“stop the database container”).

**How the system handles it.** The connection pool listens for connection errors (`pool.on("error")` in `backend/src/db.js`). Before this fix, stopping the database killed the API process with an unhandled error event, and Docker restarted it in a loop. Now:

- the API process keeps running (no restart),
- `/health` answers `503 {"status":"degraded","database":"down"}` and the backend container turns `unhealthy`,
- every request answers a JSON `503` that the app shows as “temporarily unavailable, retrying”,
- when the database is back, the next request opens a new connection: no manual action needed.

**How to reproduce.**

```bash
./scripts/db-outage-check.sh
```

**Expected result.** `GET /health -> 503`, `POST /orders -> 503`, backend `running, restarts=0`, then after `docker compose start db`: `GET /health -> 200` and `POST /orders -> 201`. The backend log shows `[db] lost an idle connection to the database`.

**Proof.** `evidence/db-outage.txt` and the `integration` job log: _paste link_.

**Status:** [ ] Verified on: ____

---

## Troubleshooting log

Problems found while building and testing the project, and how they were fixed.

| Problem | Cause | Fix |
|---|---|---|
| Stopping the database crashed the API, which then restarted in a loop | `pg` emits an `error` event when an idle connection is dropped; with no listener Node.js exits | `pool.on("error")` handler, JSON `503` responses, `/health` reports the database state (PR `fix/api-resilience`) |
| Wrong database password made the API retry for 60 s before failing with a vague message | Every connection error was retried the same way | Authentication and unknown-database errors now stop the API at once with a hint naming the variable to check |
| A retried or double-tapped checkout could create two orders and take the stock twice | No way for the server to recognise the same checkout | `Idempotency-Key` header, unique column and advisory lock (PR `feat/order-rules`) |
| Cancelling an order left its portions out of stock | Status update did not touch the menu | Cancel (only from `pending`) returns the portions in the same transaction |
| Corrupted `labels:` line in the `publish-image` job | Bad edit of the workflow file | Fixed in PR #4 before merging |
| Expo could not start on its default port 8081 | Docker Desktop can already use 8081 | Start Expo with `--port 8082` (documented in the README) |
| Changing `POSTGRES_PASSWORD` in `.env` after the first start breaks the login | PostgreSQL only reads `POSTGRES_PASSWORD` when it initialises an empty volume | Documented in the README troubleshooting table: restore the old value, or `docker compose down -v` to start over (deletes data) |
