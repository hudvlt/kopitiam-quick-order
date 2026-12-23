#!/usr/bin/env bash
# Re-runs the verification scenarios on a real Docker Compose stack and saves
# every output in evidence/. Run it on your own machine (Docker Desktop running,
# .env present), then commit the evidence/ folder in a Pull Request.
#
# WARNING: starts from a clean database (docker compose down -v), so local
# orders are deleted. Pass --yes to skip the confirmation.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" != "--yes" ]; then
  read -r -p "This deletes your local Kopitiam data (docker compose down -v). Continue? [y/N] " answer
  [ "$answer" = "y" ] || [ "$answer" = "Y" ] || exit 1
fi
[ -f .env ] || { echo ".env is missing: cp .env.example .env, then set POSTGRES_PASSWORD"; exit 1; }
mkdir -p evidence

header() {
  echo "# $1"
  echo "# Recorded $(date '+%Y-%m-%d %H:%M:%S %z') | $(uname -sm) | $(docker --version) | Compose $(docker compose version --short)"
  echo "# Commit $(git rev-parse --short HEAD 2> /dev/null || echo unknown)"
  echo
}

echo "== Fresh stack from seed data"
docker compose down -v --remove-orphans
docker compose up -d --build --wait --wait-timeout 180
docker compose ps

echo "== Scenario 1: sold-out race (plus every other API check)"
{ header "Scenario 1 - sold-out race condition (scripts/e2e.sh)"; ./scripts/e2e.sh; } 2>&1 \
  | tee evidence/scenario1-race.txt

echo "== Scenario 4: persistence across docker compose down / up -d"
{ header "Scenario 4 - container restart persistence (scripts/persistence-check.sh)"; \
  EVIDENCE_DIR=evidence ./scripts/persistence-check.sh; } 2>&1 \
  | tee evidence/scenario4-persistence.txt

echo "== Live fault: database stopped while the API runs"
{ header "Live fault - database container stopped (scripts/db-outage-check.sh)"; \
  ./scripts/db-outage-check.sh; } 2>&1 \
  | tee evidence/db-outage.txt

echo "== Scenario 3 (local part): the same config check CI runs, with a missing variable"
{ header "Scenario 3 - local run of scripts/check-config.sh with POSTGRES_PASSWORD removed"; \
  env -u POSTGRES_PASSWORD POSTGRES_USER=kopitiam POSTGRES_DB=kopitiam ./scripts/check-config.sh \
  && echo "UNEXPECTED: check passed" || echo "(exit code $?: pipeline would stop here)"; } 2>&1 \
  | tee evidence/scenario3-local-check.txt

echo "== Scenario 2: slow database startup"
{ header "Scenario 2 - database startup delay (scripts/scenario2.sh)"; ./scripts/scenario2.sh; } 2>&1 \
  | tee evidence/scenario2-startup.txt

echo "== Back to the normal stack"
docker compose up -d --wait --wait-timeout 120 > /dev/null
echo
echo "Done. Review evidence/, then commit it in a PR. For scenario 3, also paste the"
echo "failed GitHub Actions run link and log into evidence/scenario3-ci-failure.txt."
