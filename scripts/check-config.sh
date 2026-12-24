#!/usr/bin/env bash
# Checks the configuration before anything is built or started.
# CI runs it first (validate-config job) so a missing or malformed secret stops
# the pipeline in seconds with a clear message, instead of a broken build later.
#
# Usage:  ./scripts/check-config.sh               checks the current environment
#         ./scripts/check-config.sh --env-file .env   loads a file first
set -uo pipefail

if [ "${1:-}" = "--env-file" ]; then
  if [ ! -f "${2:-}" ]; then
    echo "Config file '${2:-}' not found. Create it with: cp .env.example .env"
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "$2"
  set +a
fi

errors=0
error() {
  errors=$((errors + 1))
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "::error title=$1::$2"
  else
    echo "ERROR [$1] $2"
  fi
}
warn() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::warning::$1"; else echo "WARNING $1"; fi
}

for name in POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB; do
  if [ -z "${!name:-}" ]; then
    error "Missing configuration" "$name is not set. Locally: add it to .env. In CI: Settings > Secrets and variables > Actions."
  fi
done

identifier='^[a-zA-Z_][a-zA-Z0-9_]*$'
for name in POSTGRES_USER POSTGRES_DB; do
  value="${!name:-}"
  if [ -n "$value" ] && ! [[ "$value" =~ $identifier ]]; then
    error "Malformed configuration" "$name='$value' must match $identifier (letters, digits, underscore)."
  fi
done

for name in API_PORT DB_PORT; do
  value="${!name:-}"
  if [ -n "$value" ] && { ! [[ "$value" =~ ^[0-9]+$ ]] || [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; }; then
    error "Malformed configuration" "$name='$value' must be a port number between 1 and 65535."
  fi
done

if [ "${POSTGRES_PASSWORD:-}" = "change_me" ]; then
  warn "POSTGRES_PASSWORD still has the placeholder value from .env.example."
fi

if [ "$errors" -gt 0 ]; then
  echo "Configuration check failed with $errors error(s): stopping here, nothing was built or deployed."
  exit 1
fi
echo "Configuration OK (POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB set and well-formed)"
