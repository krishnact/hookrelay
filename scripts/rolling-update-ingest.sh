#!/bin/sh
# Rolling near zero-downtime update for the dual ingest services (ingest:9092, ingest2:9093).
# Builds the new image while both stay live, restarts one at a time, waits for
# /readyz to return 200, and pauses so Caddy detects health before swapping the next.
#
# Usage:
#   ./scripts/rolling-update-ingest.sh [--no-build] [--settle SECONDS] [--ready-timeout SECONDS] [--drain-timeout SECONDS]
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

DO_BUILD=1
SETTLE_SECONDS=6
READY_TIMEOUT=90
DRAIN_TIMEOUT=30

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-build)
      DO_BUILD=0
      shift
      ;;
    --settle)
      SETTLE_SECONDS="${2:?--settle requires a number}"
      shift 2
      ;;
    --ready-timeout)
      READY_TIMEOUT="${2:?--ready-timeout requires a number}"
      shift 2
      ;;
    --drain-timeout)
      DRAIN_TIMEOUT="${2:?--drain-timeout requires a number}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,7p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

INGEST_INTERNAL_PORT=9092
INGEST2_INTERNAL_PORT=9093

is_running() {
  svc="$1"
  docker compose ps --status running --services 2>/dev/null | grep -qx "$svc"
}

wait_ready() {
  svc="$1"
  port="$2"
  elapsed=0
  printf "Waiting for %s (:%s/readyz) to become ready..." "$svc" "$port"
  while [ "$elapsed" -lt "$READY_TIMEOUT" ]; do
    if docker compose exec -T "$svc" curl -fsS "http://127.0.0.1:${port}/readyz" >/dev/null 2>&1; then
      printf " ready (%ss)\n" "$elapsed"
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
    printf "."
  done
  printf " TIMED OUT after %ss\n" "$READY_TIMEOUT" >&2
  return 1
}

wait_wal_drain() {
  svc="$1"
  port="$2"
  elapsed=0
  if [ "$DRAIN_TIMEOUT" -le 0 ]; then
    return 0
  fi
  printf "Checking %s WAL backlog before restart..." "$svc"
  while [ "$elapsed" -lt "$DRAIN_TIMEOUT" ]; do
    status="$(docker compose exec -T "$svc" curl -fsS "http://127.0.0.1:${port}/status" 2>/dev/null || true)"
    case "$status" in
      *'"pending_bytes":0'*|*'"pending_bytes": 0'*)
        printf " drained\n"
        return 0
        ;;
    esac
    sleep 1
    elapsed=$((elapsed + 1))
  done
  printf " still draining after %ss (continuing; SIGTERM will flush/drain)\n" "$DRAIN_TIMEOUT"
  return 0
}

if [ "$DO_BUILD" -eq 1 ]; then
  echo "[1/4] Building ingest and ingest2 while current services stay online..."
  docker compose build ingest ingest2
else
  echo "[1/4] Skipping build (--no-build)."
fi

# Bootstrap case: if ingest2 isn't running yet, start it FIRST so ingest stays live.
if ! is_running ingest2; then
  echo "[2/4] ingest2 is not running yet; starting ingest2 first..."
  docker compose up -d --no-deps ingest2
  wait_ready ingest2 "$INGEST2_INTERNAL_PORT"
  echo "Waiting ${SETTLE_SECONDS}s for load balancer health checks to pick up ingest2..."
  sleep "$SETTLE_SECONDS"
else
  echo "[2/4] Verifying ingest2 is healthy before restarting ingest..."
  wait_ready ingest2 "$INGEST2_INTERNAL_PORT"
fi

echo "[3/4] Rolling restart: ingest..."
if is_running ingest; then
  wait_wal_drain ingest "$INGEST_INTERNAL_PORT"
fi
docker compose up -d --no-deps --force-recreate ingest
wait_ready ingest "$INGEST_INTERNAL_PORT"

echo "Waiting ${SETTLE_SECONDS}s for load balancer health checks to confirm ingest is healthy..."
sleep "$SETTLE_SECONDS"

echo "[4/4] Rolling restart: ingest2..."
wait_wal_drain ingest2 "$INGEST2_INTERNAL_PORT"
docker compose up -d --no-deps --force-recreate ingest2
wait_ready ingest2 "$INGEST2_INTERNAL_PORT"

echo "Done: both ingest (:${INGEST_INTERNAL_PORT}) and ingest2 (:${INGEST2_INTERNAL_PORT}) are updated and ready."
