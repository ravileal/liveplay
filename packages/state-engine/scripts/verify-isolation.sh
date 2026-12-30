#!/usr/bin/env bash
# Isolation check for the state-engine module:
#   1. scans js/src and python/state_engine for forbidden imports/references,
#      global clock/random and timers;
#   2. copies the module to a temporary directory and runs test-all.sh there,
#      proving the module does not depend on the liveplay repository layout.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if ! python3 - "$MODULE_DIR" <<'PY'
import re
import sys
from pathlib import Path

module_dir = Path(sys.argv[1]).resolve()
roots = [
    module_dir / "js" / "src",
    module_dir / "python" / "state_engine",
]

missing = [str(root.relative_to(module_dir)) for root in roots if not root.is_dir()]
if missing:
    print(f"verify-isolation: FAIL missing core directories: {', '.join(missing)}")
    sys.exit(1)

target_re = re.compile(
    r"(?<![A-Za-z0-9_])(?:app\.|packages/player-ui|test/|/home/|liveplay)",
    re.IGNORECASE,
)
import_re = re.compile(r"\b(?:import|from|require)\b")
clock_random_res = [
    re.compile(r"\bMath\.random\b"),
    re.compile(r"\bDate\.now\b"),
    re.compile(r"\bnew\s+Date\b"),
    re.compile(r"\bperformance\.now\b"),
    re.compile(r"\bprocess\.hrtime\b"),
    re.compile(r"^\s*(?:import|from)\s+(?:time|random|datetime)\b"),
    re.compile(r"\btime\.(?:time|monotonic|perf_counter|perf_counter_ns|sleep)\b"),
    re.compile(r"\brandom\.(?:random|randint|choice|shuffle|seed)\b"),
    re.compile(r"\bdatetime\.(?:now|utcnow|today)\b"),
    re.compile(r"\buuid\.(?:uuid1|uuid4)\b"),
    re.compile(r"\bsecrets\.\w+"),
]
timer_res = [
    re.compile(r"\bsetTimeout\b"),
    re.compile(r"\bsetInterval\b"),
    re.compile(r"\bsetImmediate\b"),
    re.compile(r"\bthreading\.Timer\b"),
    re.compile(r"\bthread\.Timer\b"),
    re.compile(r"\basyncio\.sleep\b"),
]

violations = []
for root in roots:
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        if "__pycache__" in path.parts or path.suffix == ".pyc":
            continue
        rel = path.relative_to(module_dir).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if target_re.search(line):
                category = "forbidden import" if import_re.search(line) else "forbidden reference"
                violations.append((category, rel, lineno, stripped))
            elif any(pattern.search(line) for pattern in clock_random_res):
                violations.append(("forbidden clock/random", rel, lineno, stripped))
            elif any(pattern.search(line) for pattern in timer_res):
                violations.append(("forbidden timer", rel, lineno, stripped))

if violations:
    for category, rel, lineno, text in violations:
        print(f"  {category}: {rel}:{lineno}: {text}", file=sys.stderr)
    category, rel, lineno, text = violations[0]
    print(f"verify-isolation: FAIL {category}: {rel}:{lineno}: {text}")
    sys.exit(1)
PY
then
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/state-engine-isolation.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

cp -R "$MODULE_DIR" "$TMP_DIR/state-engine"

if ! (cd "$TMP_DIR" && bash "$TMP_DIR/state-engine/scripts/test-all.sh") >"$TMP_DIR/test-all.log" 2>&1; then
  cat "$TMP_DIR/test-all.log" >&2
  printf 'verify-isolation: FAIL extracted test-all\n'
  exit 1
fi
cat "$TMP_DIR/test-all.log" >&2
printf 'verify-isolation: PASS extracted test-all\n'
