# Live Demo Runbook

About 10 minutes, then Q&A. Commands assume the repository root and the default `API_PORT=3000`.

## 0. Before the demo (do this 15 minutes early)

- [ ] Docker Desktop running, `git pull` on `main`, `.env` present (`./scripts/check-config.sh --env-file .env` says OK)
- [ ] Clean start: `docker compose down -v && docker compose up -d --build --wait`
- [ ] Phone with Expo Go on the same Wi-Fi (or Android emulator), `mobile/.env` points at the laptop's LAN IP, app open on the menu
- [ ] Browser tabs: repository · Pull requests (closed) · Actions (latest green run on `main`) · Packages (GHCR image) · Settings → Branches (protection rule)
- [ ] Two terminals: one for commands, one with `docker compose logs -f backend`

## 1. Architecture (1 min)

Show the diagram in the README and say, in this order:

1. Mobile app → REST API → PostgreSQL, all of the backend in Docker Compose.
2. The database sits on an `internal` network with no published port: only the API can reach it.
3. Data lives in the named volume `pgdata`.
4. No secret in the repo: `.env` locally (ignored by Git), GitHub Actions Secrets in CI.

## 2. Bring the stack up (1 min)

```bash
docker compose up -d --build --wait
docker compose ps                 # db and backend both "healthy"
curl -s localhost:3000/health     # {"status":"ok","database":"up"}
```

Point out: the backend only starts once the database healthcheck passes (`depends_on: condition: service_healthy`).

## 3. Mobile ordering flow (2 min)

1. Customer: add 2 Teh Tarik and 1 Nasi Lemak, tap **+15 min**, **Place order** → green confirmation with the total.
2. Operator mode on → Orders tab → the order shows its lines → **Preparing** → **Ready for pickup** → **Collected**.
3. “It is 10:30, nasi lemak is finished”: Menu tab, switch Nasi Lemak **off menu** → it shows NOT AVAILABLE, the + button disappears; an order including it gets a clear refusal.

## 4. Sold-out race (1 min)

```bash
curl -s -X PATCH localhost:3000/menu/1/availability -H 'Content-Type: application/json' -d '{"available":true}'
curl -s -X PATCH localhost:3000/menu/1/stock -H 'Content-Type: application/json' -d '{"stock":1}'
for i in 1 2; do
  curl -s -w "  -> HTTP %{http_code}\n" -X POST localhost:3000/orders \
    -H 'Content-Type: application/json' \
    -d '{"items":[{"menu_id":1,"quantity":1}],"pickup_time":"10:45"}' &
done; wait
```

One `201`, one `409 ... "reason":"sold_out"`. Explain the atomic `UPDATE ... WHERE stock >= qty` and that the stock can never go negative. The app now shows SOLD OUT.

## 5. Pipeline (2 min)

1. Pull requests → a merged PR: review approval + green checks were required before merging.
2. Settings → Branches: `main` protected, required checks `validate-config`, `lint-and-test`, `integration`, `mobile-build`.
3. Actions → latest run on `main`: the job graph (`validate-config` first, `publish-image` last).
4. Open `integration`: e2e checks (race, duplicates), persistence check, database outage check.
5. Run summary: GHCR tags (`sha-…`, `build-N`, `latest`); artifacts: Android bundle and container logs.
6. Explain least privilege: `contents: read` everywhere, `packages: write` only in `publish-image`.

## Fault-injection playbook

For every fault: **look before you fix**. Say out loud what you check and why.

The three commands that diagnose almost everything:

```bash
docker compose ps -a                     # which container is down, unhealthy or restarting?
docker compose logs --tail=30 backend    # the API names the cause in plain words
curl -s localhost:3000/health            # is the API up? can it reach the database?
```

### A. Database container stopped

Injected with `docker compose stop db`, `docker stop kopitiam-quick-order-db-1` or Docker Desktop.

| Look | What you see |
|---|---|
| App | Red banner: “Ordering is temporarily unavailable. Retrying automatically...” |
| `docker compose ps -a` | `db` exited; `backend` still `Up` (it turns `unhealthy` after about 50 s of failed checks) |
| `curl -s localhost:3000/health` | `503 {"status":"degraded","database":"down","error":"..."}` |
| `docker compose logs --tail=30 backend` | `[db] lost an idle connection to the database ...` then `GET /menu -> 503` lines |

**Explain:** the API stays up on purpose (no crash loop) and reports the outage; data is safe in the volume.
**Fix:** `docker compose start db` (or `docker compose up -d`).
**Verify:** `/health` back to 200 within seconds, app banner disappears, place an order. No API restart needed.

### B. Missing environment variable

Injected by deleting `POSTGRES_PASSWORD` from `.env` (or renaming `.env`).

| Look | What you see |
|---|---|
| `docker compose up -d` | `required variable POSTGRES_PASSWORD is missing a value: POSTGRES_PASSWORD is required`, nothing starts |
| `./scripts/check-config.sh --env-file .env` | `ERROR [Missing configuration] POSTGRES_PASSWORD is not set ...` |

If the API is started without Compose, it refuses to start and lists every missing variable (`[config] Invalid configuration: ...`).
**Fix:** restore the line (`cp .env.example .env` and set the password), `docker compose up -d`.

### C. Wrong password or database name in `.env`

Injected by changing `POSTGRES_PASSWORD` or `POSTGRES_DB` in `.env` after the volume already exists.

| Look | What you see |
|---|---|
| `docker compose ps -a` | `backend` restarting |
| `docker compose logs backend` | `[db] cannot start: password authentication failed, check POSTGRES_USER and POSTGRES_PASSWORD` (or `the database does not exist, check POSTGRES_DB`) |
| `docker compose logs db` | `password authentication failed for user "kopitiam"` |

**Explain:** PostgreSQL only reads `POSTGRES_PASSWORD` when it creates an empty volume; the existing volume still has the old one.
**Fix:** put the previous value back, then `docker compose up -d`. (`docker compose down -v` also works but deletes all data: say so before doing it.)

### D. Backend container stopped or crashed

| Look | What you see |
|---|---|
| App | “Cannot reach the server” |
| `docker compose ps -a` | `backend` exited |
| `docker compose logs --tail=30 backend` | last lines before the stop (`SIGTERM received ... shutdown complete` for a clean stop) |

**Fix:** `docker compose up -d backend`. Data is untouched (it is in the database volume).

### E. Port 3000 already in use

`docker compose up` fails with `Bind for 0.0.0.0:3000 failed: port is already allocated`.
**Find it:** `lsof -i :3000` (macOS/Linux). **Fix:** stop that process, or set `API_PORT=3001` in `.env` and update `mobile/.env`.

### F. App cannot reach the API

The app shows “Cannot reach the server” but `curl localhost:3000/health` works on the laptop.
**Check:** `mobile/.env` (`EXPO_PUBLIC_API_URL`): emulator `http://10.0.2.2:3000`, phone `http://<laptop LAN IP>:3000`. Open that URL + `/health` in the phone's browser. Restart Expo with `--clear` after changing it.

### G. Bad configuration in CI

Actions → CI → **Run workflow** → `simulate_config_fault` = `missing-password`.
The run fails in `validate-config` within seconds with a “Missing configuration” error; all later jobs are skipped, so nothing is built or published. Then run it again with `none` to show it green.

## Likely questions

**Why a multi-stage Dockerfile?** The first stage installs production dependencies only; the final image copies `node_modules` and `src`, with no npm cache, dev dependencies or tests. Smaller image, smaller attack surface, and the dependency layer stays cached until `package*.json` changes.

**Why run as non-root?** If the API were compromised, the attacker would not be root in the container. The app files are owned by root and read-only for the `node` user.

**How do you stop overselling?** One conditional atomic `UPDATE` per item inside a transaction, rows locked in a fixed order. The database decides, not the app, so it holds with any number of API instances. Proven by the concurrent tests in CI.

**What does the Idempotency-Key do?** One key per checkout. If the phone loses the response and the customer taps again, the server returns the order it already created instead of creating a second one.

**Healthcheck and `depends_on` and a retry loop: isn't that redundant?** `depends_on` covers startup in Compose; the retry loop covers running the image elsewhere and short blips; the runtime error handling covers the database dying later. Each covers a different moment.

**Why not only `:latest` on GHCR?** `latest` moves. `sha-<commit>` points at exactly one build, so you can deploy or roll back a known version and trace it to its commit.

**What is in the repo that is secret?** Nothing. `.env` is in `.gitignore`, CI uses repository secrets, and `.env.example` only holds placeholders.

**What does `docker compose down -v` do?** It also deletes the named volume, so all menu and order data. `down` alone keeps it.
