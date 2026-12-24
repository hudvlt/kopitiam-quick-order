# Kopitiam & Warung Quick-Order

Mobile ordering system for small food & beverage businesses (kopitiam, warung, kiosks). Customers browse the daily menu, order with a pickup time and follow their order status. Operators mark items sold out and move orders through the kitchen workflow.

The project is built around three DevOps practices: **source control** (GitHub, Pull Requests, protected `main`), **containerization** (Docker, Docker Compose) and **CI/CD** (GitHub Actions, GitHub Container Registry).

[![CI](https://github.com/hudvlt/kopitiam-quick-order/actions/workflows/ci.yml/badge.svg)](https://github.com/hudvlt/kopitiam-quick-order/actions/workflows/ci.yml)

## Table of contents

1. [Architecture](#architecture)
2. [Repository layout](#repository-layout)
3. [Prerequisites](#prerequisites)
4. [Quick start](#quick-start)
5. [Environment variables](#environment-variables)
6. [Docker Compose lifecycle](#docker-compose-lifecycle)
7. [API reference](#api-reference)
8. [Mobile app](#mobile-app)
9. [Tests](#tests)
10. [CI/CD pipeline](#cicd-pipeline)
11. [Git workflow](#git-workflow)
12. [Verification scenarios](#verification-scenarios)
13. [Troubleshooting](#troubleshooting)
14. [Known limitations](#known-limitations)
15. [Team](#team)

See also: [Verification log](docs/VERIFICATION.md) · [Live demo runbook](docs/DEMO.md)

## Architecture

```
┌──────────────────┐   HTTP / JSON    ┌─────────────────── Docker Compose ───────────────────┐
│  Mobile client   │ ───────────────► │  edge network (port 3000 published)                  │
│  Expo / React    │                  │   ┌──────────────┐                                   │
│  Native          │                  │   │   backend    │  Node.js 22, Express, non-root    │
└──────────────────┘                  │   └──────┬───────┘                                   │
                                      │  internal│network (internal: true, no host access)   │
                                      │   ┌──────▼───────┐                                   │
                                      │   │      db      │  PostgreSQL 16, pg_isready check  │
                                      │   └──────┬───────┘                                   │
                                      └──────────┼───────────────────────────────────────────┘
                                                 ▼
                                       named volume: pgdata
```

- **Mobile client**: Expo (React Native) app talking to the REST API. It sends an `Idempotency-Key` with each checkout so a retry can never create a duplicate order.
- **Backend**: Node.js 22 + Express. Stock is decremented with a single atomic SQL `UPDATE ... WHERE stock >= quantity` inside a transaction, so two simultaneous orders for the last portion can never oversell. Rows are always locked in menu-id order, so concurrent orders cannot deadlock.
- **Database**: PostgreSQL 16, data stored in the named volume `pgdata`. The database sits alone on an `internal` network with no published port: only the backend can reach it.
- **Startup ordering**: the database has a healthcheck (`pg_isready`) and the backend waits for it with `depends_on: condition: service_healthy`. The backend also retries its connection on startup, and stops at once with a clear message on wrong credentials.
- **Runtime resilience**: if the database goes down while the API runs, the API stays up, answers `503` with a JSON error (and `/health` turns unhealthy), then reconnects by itself when the database is back. No crash loop.
- **Secrets**: no credential is stored in the repository. Configuration comes from environment variables (`.env` locally, GitHub Actions Secrets in CI) and is validated at startup and at the start of the pipeline.

## Repository layout

```
.
├── backend/                    # REST API (Node.js)
│   ├── src/                    #   index.js (startup), app.js (routes), db.js,
│   │                           #   config.js (env validation), logic.js (business rules)
│   ├── tests/                  #   Jest: business rules, config, HTTP error handling
│   ├── Dockerfile              #   multi-stage, Alpine, non-root, healthcheck
│   └── .dockerignore
├── mobile/                     # Expo mobile app
│   ├── App.js
│   └── .env.example
├── scripts/
│   ├── check-config.sh         # config validation (CI first job, also runs locally)
│   ├── e2e.sh                  # end-to-end API checks incl. concurrent sold-out race
│   ├── persistence-check.sh    # scenario 4: data survives down / up -d
│   ├── db-outage-check.sh      # live fault: database stopped while the API runs
│   ├── scenario2.sh            # scenario 2: slow database startup
│   ├── docker-compose.slowdb.yml
│   └── collect-evidence.sh     # re-runs every scenario and saves the output in evidence/
├── evidence/                   # proofs for the verification scenarios
├── docs/
│   ├── VERIFICATION.md         # verification & troubleshooting log (4 scenarios)
│   └── DEMO.md                 # live demo runbook and fault-injection playbook
├── .github/
│   ├── workflows/ci.yml        # CI/CD pipeline
│   └── pull_request_template.md
├── docker-compose.yml
├── .env.example                # documented configuration template
└── README.md
```

## Prerequisites

| Tool | Used for |
|---|---|
| Git and GitHub CLI (`gh`) | source control, Pull Requests |
| Docker Desktop (Compose v2) | running the stack |
| Node.js 22+ | running tests locally and the mobile app |
| Expo Go on a phone, or Android Studio emulator | running the mobile app |

## Quick start

```bash
# 1. Clone
git clone https://github.com/hudvlt/kopitiam-quick-order.git
cd kopitiam-quick-order

# 2. Create your local configuration (never committed)
cp .env.example .env
# Edit .env and set a real value for POSTGRES_PASSWORD
./scripts/check-config.sh --env-file .env   # same check as the first CI job

# 3. Start the stack (database + API)
docker compose up -d --build

# 4. Check it is healthy
docker compose ps
curl http://localhost:3000/health
curl http://localhost:3000/menu
```

Both services must show `healthy` in `docker compose ps` (about 20 seconds after startup). The API listens on `http://localhost:3000`.

## Environment variables

Copy `.env.example` to `.env`. The `.env` file is listed in `.gitignore` and must never be committed.

| Variable | Description | Example |
|---|---|---|
| `POSTGRES_USER` | Database user | `kopitiam` |
| `POSTGRES_PASSWORD` | Database password (**required**, choose your own) | `change_me` |
| `POSTGRES_DB` | Database name | `kopitiam` |
| `DB_HOST` | Database host. Compose always sets `db`; only used when running the API outside Docker | `db` |
| `DB_PORT` | Database port (same remark) | `5432` |
| `API_PORT` | Port the API listens on | `3000` |

`docker-compose.yml` fails immediately with a clear message if `POSTGRES_USER`, `POSTGRES_PASSWORD` or `POSTGRES_DB` is missing. The API itself also validates its configuration at startup (`backend/src/config.js`) and lists every missing or malformed variable before exiting.

Mobile configuration (`mobile/.env`, also ignored by Git; template in `mobile/.env.example`):

| Variable | Description |
|---|---|
| `EXPO_PUBLIC_API_URL` | URL of the API as seen **from the device** (see [Mobile app](#mobile-app)) |

In CI, the same database values come from the repository secrets `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` (Settings → Secrets and variables → Actions).

## Docker Compose lifecycle

| Goal | Command |
|---|---|
| Build and start | `docker compose up -d --build` |
| Status and health | `docker compose ps` |
| Follow API logs | `docker compose logs -f backend` |
| Database logs | `docker compose logs db` |
| Open a SQL shell | `docker compose exec db psql -U kopitiam -d kopitiam` |
| Stop, **keep data** | `docker compose down` |
| Restart | `docker compose up -d` |
| Stop and **delete all data** | `docker compose down -v` |
| Validate the resolved config | `docker compose config` |
| Check `.env` like CI does | `./scripts/check-config.sh --env-file .env` |
| Simulate a database outage | `docker compose stop db` then `docker compose start db` |

> Data lives in the named volume `pgdata`. `docker compose down` followed by `docker compose up -d` keeps every menu item and order. Only `docker compose down -v` removes the volume.

## API reference

Base URL: `http://localhost:3000`. Prices are in cents (`450` = RM 4.50). Every error is returned as JSON.

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness and database connectivity: `200 {"status":"ok"}` or `503 {"database":"down"}` |
| GET | `/menu` | List menu items with price, stock and availability |
| PATCH | `/menu/:id/availability` | Body `{"available": true\|false}`, marks an item off the menu or back on |
| PATCH | `/menu/:id/stock` | Body `{"stock": 10}`, sets the remaining portions |
| POST | `/orders` | Create an order (optional header `Idempotency-Key`) |
| GET | `/orders` | List all orders with their lines |
| GET | `/orders/:id` | One order with its lines |
| PATCH | `/orders/:id/status` | Body `{"status": "preparing"}` |

Create an order:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: checkout-7f3a9c21" \
  -d '{"items":[{"menu_id":1,"quantity":2}],"pickup_time":"10:45"}'
```

Business rules and responses for `POST /orders`:

| Case | Response |
|---|---|
| Valid order | `201` with the order, its lines and the computed total |
| Same `Idempotency-Key` sent again (double tap, retry after a network error) | `200` with the **existing** order and header `Idempotent-Replayed: true`; no stock is taken twice |
| Item sold out, marked unavailable, or not enough stock | `409` with `reason` (`sold_out`, `unavailable`, `insufficient_stock`) and `available_stock`; nothing is deducted, the whole order is rolled back |
| Unknown menu item | `404` |
| Quantity not an integer between 1 and 20 (per item, also across repeated lines), empty item list, or pickup time not `HH:MM` | `400` with a list of errors |
| Malformed JSON, non-numeric id | `400` |
| Database unavailable | `503`, retry later |

Order status workflow (`PATCH /orders/:id/status`):

```
pending ──► preparing ──► ready ──► collected
   │
   └──► cancelled   (only while pending: the portions go back to stock)
```

Any other move (for example `collected` back to `pending`) returns `409` with the list of `allowed` next statuses. Sending the current status again is a harmless no-op.

## Mobile app

The app lets customers browse the menu, order with a pickup time (with +15 / +30 min shortcuts) and track their orders. An **operator mode** switch lets staff take items off the menu and move orders through the kitchen workflow; order cards show their lines (`2× Kopi O · 1× Teh Tarik`). It shows clear error states: sold out, only N left, not available, invalid input, server unreachable and database temporarily unavailable. When stock runs out while a customer is choosing, the cart shrinks to what is left. Data refreshes automatically every 5 seconds.

Set the API address **as seen from the device** in `mobile/.env`:

| Where the app runs | `EXPO_PUBLIC_API_URL` |
|---|---|
| Android Studio emulator | `http://10.0.2.2:3000` |
| Phone with Expo Go (same Wi-Fi) | `http://<your computer's LAN IP>:3000` (find it with `ipconfig getifaddr en0` on macOS) |
| iOS simulator | `http://localhost:3000` |

```bash
cd mobile
npm install
# create mobile/.env as above, then:
npx expo start --port 8082
# press "a" to open the Android emulator, or scan the QR code with Expo Go
```

Port `8082` is used because Docker Desktop can occupy the default port `8081`. Restart with `--clear` after changing `mobile/.env`.

## Tests

Unit tests (Jest, no database needed):

- `tests/logic.test.js`: order total, sold-out and insufficient-stock rejection, quantity and pickup time validation, repeated lines, status workflow, idempotency keys
- `tests/config.test.js`: missing or malformed environment variables
- `tests/app.test.js`: HTTP behaviour with a fake database (400 on bad input or ids, 409 on sold out or forbidden status change, 503 when the database is down, idempotent replay)

```bash
cd backend
npm ci
npm run lint
npm test
```

Checks against a live stack (all run in CI, in this order):

```bash
docker compose up -d --build --wait
./scripts/e2e.sh                # 42 API checks incl. concurrent sold-out race and duplicate protection
./scripts/persistence-check.sh  # scenario 4: down / up -d keeps every menu item and order
./scripts/db-outage-check.sh    # database stopped: API stays up, answers 503, recovers
```

> These scripts change stock levels and add orders. Use `docker compose down -v` to reset to the seed data. `./scripts/collect-evidence.sh` runs everything from a clean stack and saves the outputs in `evidence/`.

## CI/CD pipeline

Defined in `.github/workflows/ci.yml`, triggered on every Pull Request, every push to `main`, and manually from the Actions tab. Workflow permissions default to `contents: read`; only the publish job gets `packages: write`.

| Job | Runs on | What it does |
|---|---|---|
| `validate-config` | PR and `main` | Runs `scripts/check-config.sh`: fails in seconds with a clear error if a required secret is missing or malformed; nothing else starts |
| `lint-and-test` | PR and `main` | ESLint and Jest unit tests |
| `integration` | PR and `main` | Builds the image, starts the Compose stack, waits for healthy, runs `e2e.sh`, `persistence-check.sh` and `db-outage-check.sh` against the live database, uploads the container logs as an artifact, tears down |
| `mobile-build` | PR and `main` | Bundles the Android app with `expo export`, checks the bundle exists and uploads it as the artifact `mobile-android-bundle-<sha>` |
| `publish-image` | `main` only | Pushes the backend image to GitHub Container Registry and lists the tags in the run summary |

Published image: `ghcr.io/hudvlt/kopitiam-quick-order/backend`

Tags: `sha-<commit>` (immutable reference), `build-<run number>` and `latest`.

```bash
docker pull ghcr.io/hudvlt/kopitiam-quick-order/backend:sha-<commit>
```

**Simulating a bad configuration (scenario 3).** Actions → CI → *Run workflow* → `simulate_config_fault` = `missing-password` or `malformed-db-name`. The run stops at `validate-config` within seconds with an explicit error, and no later job starts. Secrets are not touched.

## Git workflow

- `main` is protected: changes go through feature branches and Pull Requests.
- Each PR needs at least one approving review and passing CI checks (`validate-config`, `lint-and-test`, `integration`, `mobile-build`) before merging.
- Branch names: `feature/...`, `fix/...`, `docs/...`, `ci/...`.
- Commit messages follow Conventional Commits, for example `feat(api): reject orders for sold-out items`.
- PRs are merged with squash to keep `main` readable.

## Verification scenarios

The full log, with commands, expected output and proof for each case, is in **[docs/VERIFICATION.md](docs/VERIFICATION.md)**.

| # | Scenario | Expected behavior | Automated in CI |
|---|---|---|---|
| 1 | Sold-out race condition | Two simultaneous orders for the last nasi lemak: exactly one `201`, one `409`, stock stays at 0 | `integration` → `e2e.sh` step 3 |
| 2 | Database startup delay | Backend waits for the database healthcheck, no crash loop | `--wait` + healthchecks; reproduce with `scripts/scenario2.sh` |
| 3 | Bad environment variable in CI | Pipeline fails at `validate-config` within seconds with a clear message, later jobs do not start | manual run with `simulate_config_fault` |
| 4 | Container restart persistence | Menu and orders identical after `docker compose down` then `up -d` | `integration` → `persistence-check.sh` |

Regenerate the local proofs in one go:

```bash
./scripts/collect-evidence.sh
```

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `required variable POSTGRES_PASSWORD is missing` | `.env` is missing or incomplete: `cp .env.example .env` and fill it in |
| Backend keeps restarting | `docker compose logs backend`. The API prints the exact cause: `[config] ... is missing`, `[db] cannot start: password authentication failed`, `database does not exist` |
| `/health` returns `503`, app shows "temporarily unavailable" | The database is down: `docker compose ps -a` shows `db` exited or unhealthy. `docker compose start db`; the API reconnects by itself within seconds |
| `docker compose ps` shows `db` unhealthy | `docker compose logs db`; if you changed `POSTGRES_PASSWORD` after the first start, the old volume still holds the old password: `docker compose down -v` (deletes data) |
| Mobile app shows "Serveur injoignable" | Wrong `EXPO_PUBLIC_API_URL` for your device, API not running, or firewall blocking port 3000. Restart Expo with `--clear` |
| Port `3000` already in use | Change `API_PORT` in `.env` |
| Port `8081` already in use when starting Expo | Use `npx expo start --port 8082` |
| CI fails in `validate-config` | A repository secret is missing or malformed (Settings → Secrets and variables → Actions) |

Useful diagnostics during a live fault:

```bash
docker compose ps -a
docker compose logs --tail=100
docker compose exec backend env | grep -E "DB_|POSTGRES"
docker compose config
docker compose up -d --force-recreate backend
curl -s localhost:3000/health
```

The step-by-step playbook for the faults an instructor may inject is in [docs/DEMO.md](docs/DEMO.md#fault-injection-playbook).

## Known limitations

- No authentication: operator mode is a simple switch in the app and the API endpoints are open. A real deployment needs user accounts and role checks.
- Orders can only be cancelled while `pending`; there is no refund flow once the kitchen has started.
- Pickup times are validated as `HH:MM` but not checked against the current time or opening hours.
- Payment is not implemented: orders are paid at pickup.
- Order status updates are fetched by polling every 5 seconds, not pushed in real time.
- The CI mobile job produces a JavaScript bundle (`expo export`), not an installable APK or store build.
- The image is published to GHCR but there is no automatic deployment to a server.
- The API has no rate limiting and no HTTPS (TLS would be added by a reverse proxy in production).

## Team

| Member | Role | Main contributions |
|---|---|---|
| Hugo Devalet | Backend & DevOps foundations | Project structure, REST API and first unit tests, multi-stage Dockerfile, Compose stack with healthchecks and volume, CI pipeline with GHCR publishing, first version of the Expo app and mobile build job, README, evidence for scenarios 1, 2 and 4 |
| Estelle Coudon | Reliability, QA & documentation | API resilience (database outage, config validation, graceful shutdown), peak-hour order rules (duplicate protection, status workflow, stock returned on cancel), internal network and Node 22 image, concurrent race / persistence / outage checks in CI, manual fault-injection run, mobile app v2, verification log and demo runbook, PR reviews |

Both members present the live demo: Hugo walks through the architecture, Docker and the pipeline; Estelle runs the mobile ordering flow and the fault-injection diagnosis (see [docs/DEMO.md](docs/DEMO.md)).
