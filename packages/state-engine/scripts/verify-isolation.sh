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
python_import_re = re.compile(r"^\s*import\s+([^#;\n]+)")
python_from_re = re.compile(r"^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b")
js_specifier_re = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]"""
)
clock_modules = {"time", "random", "datetime", "uuid", "secrets"}
forbidden_modules = {"app", "test"}
clock_random_res = [
    re.compile(r"\bMath\.random\b"),
    re.compile(r"\bDate\.now\b"),
    re.compile(r"\bnew\s+Date\b"),
    re.compile(r"\bperformance\.now\b"),
    re.compile(r"\bprocess\.hrtime\b"),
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


def top_level_module(name):
    return name.strip().split(".")[0].lower()


def is_forbidden_module(name):
    cleaned = name.strip()
    if not cleaned or cleaned.startswith("."):
        return False
    return re.split(r"[./:]", cleaned, maxsplit=1)[0].lower() in forbidden_modules


def python_import_modules(line):
    match = python_import_re.match(line)
    if not match:
        return []
    modules = []
    for raw in match.group(1).split(","):
        tokens = raw.strip().split()
        if tokens:
            modules.append(tokens[0])
    return modules


def forbidden_import_category(line):
    if target_re.search(line):
        return "forbidden import" if import_re.search(line) else "forbidden reference"
    if any(is_forbidden_module(module) for module in python_import_modules(line)):
        return "forbidden import"
    from_match = python_from_re.match(line)
    if from_match and top_level_module(from_match.group(1)) in forbidden_modules:
        return "forbidden import"
    if any(is_forbidden_module(spec) for spec in js_specifier_re.findall(line)):
        return "forbidden import"
    return None


def imports_clock_or_random(line):
    if any(top_level_module(module) in clock_modules for module in python_import_modules(line)):
        return True
    from_match = python_from_re.match(line)
    if from_match and top_level_module(from_match.group(1)) in clock_modules:
        return True
    return any(pattern.search(line) for pattern in clock_random_res)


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
            category = forbidden_import_category(line)
            if category:
                violations.append((category, rel, lineno, stripped))
            elif imports_clock_or_random(line):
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
