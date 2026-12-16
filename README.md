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

## Architecture

```
┌──────────────────┐    HTTP / JSON     ┌──────────────────────────────┐
│  Mobile client   │ ─────────────────► │  Docker Compose stack        │
│  (Expo / React   │                    │                              │
│   Native)        │                    │  ┌────────────┐  ┌─────────┐ │
└──────────────────┘                    │  │  backend   │─►│   db    │ │
                                        │  │ Node.js    │  │ Postgres│ │
                                        │  │ Express    │  │   16    │ │
                                        │  └────────────┘  └────┬────┘ │
                                        │   internal network    │      │
                                        └───────────────────────┼──────┘
                                                                ▼
                                                      named volume: pgdata
```

- **Mobile client**: Expo (React Native) app talking to the REST API.
- **Backend**: Node.js 20 + Express. Stock is decremented with a single atomic SQL `UPDATE ... WHERE stock >= quantity` inside a transaction, so two simultaneous orders for the last portion can never oversell.
- **Database**: PostgreSQL 16, data stored in the named volume `pgdata`. The database port is **not** published to the host: only the backend can reach it, over the internal Compose network.
- **Startup ordering**: the database has a healthcheck (`pg_isready`) and the backend waits for it with `depends_on: condition: service_healthy`. The backend also retries its connection on startup.
- **Secrets**: no credential is stored in the repository. Configuration comes from environment variables (`.env` locally, GitHub Actions Secrets in CI).

## Repository layout

```
.
├── backend/                 # REST API (Node.js)
│   ├── src/                 #   index.js (routes), db.js, logic.js
│   ├── tests/               #   Jest unit tests
│   ├── Dockerfile           #   multi-stage, Alpine, non-root
│   └── .dockerignore
├── mobile/                  # Expo mobile app
│   ├── App.js
│   └── .env.example
├── scripts/
│   ├── e2e.sh               # end-to-end API checks (used by CI)
│   ├── scenario2.sh         # slow database startup test
│   └── docker-compose.slowdb.yml
├── evidence/                # proofs for the 4 verification scenarios
├── .github/workflows/ci.yml # CI/CD pipeline
├── docker-compose.yml
├── .env.example             # documented configuration template
└── README.md
```

## Prerequisites

| Tool | Used for |
|---|---|
| Git and GitHub CLI (`gh`) | source control, Pull Requests |
| Docker Desktop (Compose v2) | running the stack |
| Node.js 20+ | running tests locally and the mobile app |
| Expo Go on a phone, or Android Studio emulator | running the mobile app |

## Quick start

```bash
# 1. Clone
git clone https://github.com/hudvlt/kopitiam-quick-order.git
cd kopitiam-quick-order

# 2. Create your local configuration (never committed)
cp .env.example .env
# Edit .env and set a real value for POSTGRES_PASSWORD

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
| `DB_HOST` | Database host (service name inside Compose) | `db` |
| `DB_PORT` | Database port | `5432` |
| `API_PORT` | Port the API listens on | `3000` |

`docker-compose.yml` fails immediately with a clear message if `POSTGRES_USER`, `POSTGRES_PASSWORD` or `POSTGRES_DB` is missing.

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

> Data lives in the named volume `pgdata`. `docker compose down` followed by `docker compose up -d` keeps every menu item and order. Only `docker compose down -v` removes the volume.

## API reference

Base URL: `http://localhost:3000`. Prices are in cents (`450` = RM 4.50).

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness and database connectivity (`200` or `503`) |
| GET | `/menu` | List menu items with price, stock and availability |
| PATCH | `/menu/:id/availability` | Body `{"available": true\|false}`, marks an item sold out or back |
| PATCH | `/menu/:id/stock` | Body `{"stock": 10}`, sets the remaining portions |
| POST | `/orders` | Create an order |
| GET | `/orders` | List all orders |
| GET | `/orders/:id` | One order with its lines |
| PATCH | `/orders/:id/status` | Body `{"status": "preparing"}` |

Order statuses: `pending`, `preparing`, `ready`, `collected`, `cancelled`.

Create an order:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"items":[{"menu_id":1,"quantity":2}],"pickup_time":"10:45"}'
```

Business rules and error responses:

| Case | Response |
|---|---|
| Valid order | `201` with the order and its computed total |
| Item sold out, unavailable, or not enough stock | `409` (nothing is deducted, the whole order is rolled back) |
| Quantity not an integer between 1 and 20, empty item list, or pickup time not `HH:MM` | `400` with a list of errors |
| Unknown item, order or status value | `404` or `400` |

## Mobile app

The app lets customers browse the menu, order with a pickup time and track orders. A **operator mode** switch lets staff toggle item availability and advance order statuses. It shows clear error states: sold-out items, invalid input and an unreachable server. Data refreshes automatically every 5 seconds.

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

Unit tests cover the food-and-beverage business logic: order total calculation, sold-out item rejection, and invalid quantity or pickup time handling.

```bash
cd backend
npm ci
npm run lint
npm test
```

End-to-end API checks run against a live stack (health, menu, last-portion order accepted, second order rejected with `409`, invalid input rejected with `400`, stock never negative):

```bash
docker compose up -d --build
./scripts/e2e.sh
```

> `e2e.sh` sets the stock of item 1 to one portion and consumes it, so it modifies your local data. Use `docker compose down -v` to reset to the seed data.

## CI/CD pipeline

Defined in `.github/workflows/ci.yml`, triggered on every Pull Request and every push to `main`. Workflow permissions default to `contents: read`; only the publish job gets `packages: write`.

| Job | Runs on | What it does |
|---|---|---|
| `validate-config` | PR and `main` | Fails fast with a clear error if a required secret is missing or malformed |
| `lint-and-test` | PR and `main` | ESLint and Jest unit tests |
| `integration` | PR and `main` | Builds the image, starts the Compose stack, waits for healthy, runs `scripts/e2e.sh` against the live database, prints logs on failure, tears down |
| `mobile-build` | PR and `main` | Bundles the Android app with `expo export` and uploads it as the artifact `mobile-android-bundle-<sha>` |
| `publish-image` | `main` only | Pushes the backend image to GitHub Container Registry |

Published image: `ghcr.io/hudvlt/kopitiam-quick-order/backend`

Tags: `sha-<commit>` (immutable reference), `build-<run number>` and `latest`.

```bash
docker pull ghcr.io/hudvlt/kopitiam-quick-order/backend:sha-<commit>
```

## Git workflow

- `main` is protected: changes go through feature branches and Pull Requests.
- Each PR needs at least one approving review and passing CI checks (`validate-config`, `lint-and-test`, `integration`, `mobile-build`) before merging.
- Branch names: `feature/...`, `fix/...`, `docs/...`, `ci/...`.
- Commit messages follow Conventional Commits, for example `feat(api): reject orders for sold-out items`.
- PRs are merged with squash to keep `main` readable.

## Verification scenarios

The four required failure scenarios, with proofs stored in `evidence/`.

| # | Scenario | Expected behavior | Proof |
|---|---|---|---|
| 1 | Sold-out race condition | Two orders for the last nasi lemak: first accepted, second rejected with `409`, stock stays at 0 | `evidence/scenario1-race.txt` |
| 2 | Database startup delay | Backend waits for the database healthcheck, no crash loop | `evidence/scenario2-startup.txt` |
| 3 | Bad environment variable in CI | Pipeline fails at `validate-config` within seconds with a clear message, later jobs do not start | `evidence/scenario3-ci-failure.txt` and the failed CI run link |
| 4 | Container restart persistence | Menu and orders identical after `docker compose down` then `up -d` | `evidence/before-*.json`, `evidence/after-*.json`, `evidence/scenario4-persistence.txt` |

Reproduce scenario 2 locally:

```bash
./scripts/scenario2.sh
```

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `required variable POSTGRES_PASSWORD is missing` | `.env` is missing or incomplete: `cp .env.example .env` and fill it in |
| Backend keeps restarting | Check `docker compose logs backend`; usually wrong database variables |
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
```

## Known limitations

- No authentication: operator mode is a simple switch in the app and the API endpoints are open. A real deployment needs user accounts and role checks.
- Cancelling an order does not return the portions to stock.
- Payment is not implemented: orders are paid at pickup.
- Order status updates are fetched by polling every 5 seconds, not pushed in real time.
- The CI mobile job produces a JavaScript bundle (`expo export`), not an installable APK or store build.
- The image is published to GHCR but there is no automatic deployment to a server.
- The API has no rate limiting and no HTTPS (TLS would be added by a reverse proxy in production).

## Team

| Member | Role | Main contributions |
|---|---|---|
| _Name 1_ | _e.g. Backend_ | _API, business logic, unit tests_ |
| _Name 2_ | _e.g. DevOps_ | _Dockerfile, Compose, CI pipeline_ |
| _Name 3_ | _e.g. Mobile_ | _Expo app, mobile build job_ |
| _Name 4_ | _e.g. Documentation and QA_ | _README, verification scenarios, demo_ |
