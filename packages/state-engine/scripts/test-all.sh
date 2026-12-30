#!/usr/bin/env bash
# Runs the isolated state-engine test suites (pytest + node --test) and prints
# a single result line on stdout with counts read from the reporters.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/state-engine-test-all.XXXXXX")"
trap 'rm -rf "$LOG_DIR"' EXIT

fail() {
  printf 'STATE-ENGINE: FAIL %s\n' "$1"
  exit 1
}

PYTEST_LOG="$LOG_DIR/pytest.log"
if ! (cd "$MODULE_DIR" && PYTHONDONTWRITEBYTECODE=1 python3 -m pytest python/tests -q -p no:cacheprovider) >"$PYTEST_LOG" 2>&1; then
  cat "$PYTEST_LOG" >&2
  fail pytest
fi
cat "$PYTEST_LOG" >&2
PYTEST_COUNT="$(grep -Eo '[0-9]+ passed' "$PYTEST_LOG" | tail -n 1 | awk '{print $1}')"
if [ -z "${PYTEST_COUNT}" ] || ! [[ "$PYTEST_COUNT" =~ ^[0-9]+$ ]] || [ "$PYTEST_COUNT" -eq 0 ]; then
  fail pytest-count
fi

NODE_LOG="$LOG_DIR/node.log"
if ! (cd "$MODULE_DIR" && node --test js/tests/*.test.mjs) >"$NODE_LOG" 2>&1; then
  cat "$NODE_LOG" >&2
  fail node
fi
cat "$NODE_LOG" >&2
NODE_COUNT="$(grep -Eo '(#|ℹ)[[:space:]]*pass [0-9]+' "$NODE_LOG" | tail -n 1 | grep -Eo '[0-9]+')"
if [ -z "${NODE_COUNT}" ] || ! [[ "$NODE_COUNT" =~ ^[0-9]+$ ]] || [ "$NODE_COUNT" -eq 0 ]; then
  fail node-count
fi

TOTAL=$((PYTEST_COUNT + NODE_COUNT))
printf 'STATE-ENGINE: PASS %d tests (pytest %d, node %d)\n' "$TOTAL" "$PYTEST_COUNT" "$NODE_COUNT"
