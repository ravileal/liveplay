#!/usr/bin/env bash
# Isolation check for the state-engine module:
#   1. scans js/src and python/state_engine for forbidden imports/references,
#      global clock/random and timers, and validates package metadata has no
#      external dependencies;
#   2. copies the module to a temporary directory and runs test-all.sh there
#      with cwd/PYTHONPATH/NODE_PATH outside liveplay, proving the module does
#      not depend on the repository layout and does not write to the repo.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if ! python3 - "$MODULE_DIR" <<'PY'
import json
import re
import sys
import tomllib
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
    r"(?<![A-Za-z0-9_])(?:app\.|packages/player-ui|test/|/home/|liveplay|(?:\.\./){2,})",
    re.IGNORECASE,
)
import_syntax_re = re.compile(
    r"""(?<![A-Za-z0-9_])(?:import\b|require\s*\(|from\s+[A-Za-z_.][A-Za-z0-9_.]*\s+import\b|from\s*['"])"""
)
python_import_re = re.compile(r"^\s*import\s+([^#;\n]+)")
python_from_re = re.compile(r"^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b")
js_specifier_re = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]"""
)
clock_modules = {"time", "random", "datetime", "uuid", "secrets", "timeit"}
forbidden_modules = {"app", "test"}
clock_random_res = [
    re.compile(r"\bMath\.random\b"),
    re.compile(r"\bDate\.now\b"),
    re.compile(r"(?<![A-Za-z0-9_])new\s+Date\b"),
    re.compile(r"(?<![A-Za-z0-9_])Date\s*\("),
    re.compile(r"\bperformance\.now\b"),
    re.compile(r"\bprocess\.hrtime\b"),
    re.compile(r"\bcrypto\.(?:randomUUID|getRandomValues)\b"),
    re.compile(r"\btime\.(?:time|time_ns|monotonic|monotonic_ns|perf_counter|perf_counter_ns|sleep)\b"),
    re.compile(r"\brandom\.(?:random|randint|randrange|choice|choices|shuffle|sample|uniform|seed)\b"),
    re.compile(r"\bdatetime\.(?:now|utcnow|today)\b"),
    re.compile(r"\buuid\.(?:uuid1|uuid4)\b"),
    re.compile(r"\bsecrets\.\w+"),
    re.compile(r"\bos\.urandom\b"),
]
timer_res = [
    re.compile(r"\bsetTimeout\b"),
    re.compile(r"\bsetInterval\b"),
    re.compile(r"\bsetImmediate\b"),
    re.compile(r"\bthreading\.Timer\b"),
    re.compile(r"\bthread\.Timer\b"),
    re.compile(r"\basyncio\.sleep\b"),
    re.compile(r"^\s*from\s+(?:threading|thread)\s+import\s+[^\n]*\bTimer\b"),
    re.compile(r"^\s*from\s+asyncio\s+import\s+[^\n]*\bsleep\b"),
    re.compile(r"(?<![A-Za-z0-9_])Timer\s*\("),
    re.compile(r"(?<![A-Za-z0-9_])sleep\s*\("),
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
        return "forbidden import" if import_syntax_re.search(line) else "forbidden reference"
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


def find_line(text, needle):
    for lineno, line in enumerate(text.splitlines(), start=1):
        if needle in line:
            return lineno
    return 1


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

js_package = module_dir / "js" / "package.json"
if not js_package.is_file():
    violations.append(("invalid metadata", "js/package.json", 1, "missing package.json"))
else:
    rel = "js/package.json"
    text = js_package.read_text(encoding="utf-8", errors="replace")
    try:
        package = json.loads(text)
    except json.JSONDecodeError as exc:
        violations.append(("invalid metadata", rel, 1, f"invalid JSON: {exc}"))
    else:
        if not isinstance(package, dict):
            violations.append(("invalid metadata", rel, 1, "package.json must be an object"))
        else:
            for key in (
                "dependencies",
                "devDependencies",
                "peerDependencies",
                "optionalDependencies",
                "bundledDependencies",
                "bundleDependencies",
            ):
                if key in package and package[key] not in ({}, []):
                    violations.append(
                        (
                            "forbidden dependency",
                            rel,
                            find_line(text, f'"{key}"'),
                            f"{key} must be empty or absent",
                        )
                    )

pyproject = module_dir / "python" / "pyproject.toml"
if not pyproject.is_file():
    violations.append(("invalid metadata", "python/pyproject.toml", 1, "missing pyproject.toml"))
else:
    rel = "python/pyproject.toml"
    text = pyproject.read_text(encoding="utf-8", errors="replace")
    try:
        metadata = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        violations.append(("invalid metadata", rel, 1, f"invalid TOML: {exc}"))
    else:
        project = metadata.get("project") if isinstance(metadata.get("project"), dict) else {}
        deps = project.get("dependencies")
        if deps not in (None, []):
            violations.append(
                (
                    "forbidden dependency",
                    rel,
                    find_line(text, "dependencies"),
                    "project.dependencies must be empty or absent",
                )
            )
        optional = project.get("optional-dependencies")
        if optional not in (None, {}):
            if isinstance(optional, dict):
                for group, items in optional.items():
                    if items not in (None, []):
                        violations.append(
                            (
                                "forbidden dependency",
                                rel,
                                find_line(text, group),
                                f"optional dependency group {group} must be empty",
                            )
                        )
            else:
                violations.append(
                    (
                        "invalid metadata",
                        rel,
                        find_line(text, "optional-dependencies"),
                        "project.optional-dependencies must be a table",
                    )
                )
        dependency_groups = metadata.get("dependency-groups")
        if dependency_groups not in (None, {}):
            if isinstance(dependency_groups, dict):
                for group, items in dependency_groups.items():
                    if items not in (None, []):
                        violations.append(
                            (
                                "forbidden dependency",
                                rel,
                                find_line(text, group),
                                f"dependency group {group} must be empty",
                            )
                        )
            else:
                violations.append(
                    (
                        "invalid metadata",
                        rel,
                        find_line(text, "dependency-groups"),
                        "dependency-groups must be a table",
                    )
                )
        build = metadata.get("build-system") if isinstance(metadata.get("build-system"), dict) else {}
        requires = build.get("requires")
        if requires is not None:
            if not isinstance(requires, list):
                violations.append(
                    (
                        "invalid metadata",
                        rel,
                        find_line(text, "requires"),
                        "build-system.requires must be a list",
                    )
                )
            else:
                for requirement in requires:
                    if not isinstance(requirement, str) or not requirement.strip():
                        violations.append(
                            (
                                "invalid metadata",
                                rel,
                                find_line(text, "requires"),
                                "build-system.requires entries must be non-empty strings",
                            )
                        )
                        continue
                    name = re.split(r"[<>=!~;\[\s]", requirement.strip(), maxsplit=1)[0]
                    name = name.lower().replace("_", "-")
                    if name != "setuptools":
                        violations.append(
                            (
                                "forbidden dependency",
                                rel,
                                find_line(text, requirement),
                                f"build-system.requires allows only build-only setuptools: {requirement}",
                            )
                        )
        backend = build.get("build-backend")
        if backend is not None and backend != "setuptools.build_meta":
            violations.append(
                (
                    "forbidden dependency",
                    rel,
                    find_line(text, "build-backend"),
                    "build-backend must remain setuptools.build_meta (build-only)",
                )
            )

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
mkdir -p "$TMP_DIR/tmp"

run_fingerprint() {
  python3 - "$MODULE_DIR" "$@" <<'PY'
import json
import os
import stat
import sys
from pathlib import Path

module_dir = Path(sys.argv[1]).resolve()
mode = sys.argv[2]


def find_target():
    for parent in [module_dir, *module_dir.parents]:
        if (parent / ".git").exists():
            return parent
    return module_dir


def snapshot(target):
    entries = {}
    for dirpath, dirnames, filenames in os.walk(target):
        dirnames[:] = sorted(
            name for name in dirnames if name not in {".git", "node_modules"}
        )
        for dirname in dirnames:
            path = Path(dirpath) / dirname
            entries[path.relative_to(target).as_posix() + "/"] = ["dir"]
        for name in sorted(filenames):
            path = Path(dirpath) / name
            rel = path.relative_to(target).as_posix()
            stats = path.lstat()
            if stat.S_ISLNK(stats.st_mode):
                entries[rel] = ["symlink", os.readlink(path)]
            else:
                entries[rel] = [stats.st_size, stats.st_mtime_ns]
    return entries


if mode == "snapshot":
    target = find_target()
    Path(sys.argv[3]).write_text(
        json.dumps({"target": str(target), "entries": snapshot(target)}, sort_keys=True),
        encoding="utf-8",
    )
elif mode == "compare":
    before = json.loads(Path(sys.argv[3]).read_text(encoding="utf-8"))
    target = Path(before["target"])
    previous = before["entries"]
    current = snapshot(target)
    added = sorted(key for key in current if key not in previous)
    removed = sorted(key for key in previous if key not in current)
    modified = sorted(
        key for key in previous if key in current and previous[key] != current[key]
    )
    if added or removed or modified:
        for rel in added:
            print(f"  forbidden repo write: {rel} (added)", file=sys.stderr)
        for rel in removed:
            print(f"  forbidden repo write: {rel} (removed)", file=sys.stderr)
        for rel in modified:
            print(f"  forbidden repo write: {rel} (modified)", file=sys.stderr)
        first = (added + removed + modified)[0]
        print(f"verify-isolation: FAIL forbidden repo write: {first}")
        sys.exit(1)
PY
}

run_fingerprint snapshot "$TMP_DIR/repo-before.json"

cp -R "$MODULE_DIR" "$TMP_DIR/state-engine"

TEST_STATUS=0
(
  cd "$TMP_DIR" || exit 1
  env -u PYTHONPATH -u PYTHONHOME -u NODE_PATH -u NODE_OPTIONS \
    PYTHONDONTWRITEBYTECODE=1 \
    TMPDIR="$TMP_DIR/tmp" \
    bash "$TMP_DIR/state-engine/scripts/test-all.sh"
) >"$TMP_DIR/test-all.log" 2>&1 || TEST_STATUS=$?

if ! run_fingerprint compare "$TMP_DIR/repo-before.json"; then
  cat "$TMP_DIR/test-all.log" >&2
  exit 1
fi

if [ "$TEST_STATUS" -ne 0 ]; then
  cat "$TMP_DIR/test-all.log" >&2
  printf 'verify-isolation: FAIL extracted test-all\n'
  exit 1
fi
cat "$TMP_DIR/test-all.log" >&2
printf 'verify-isolation: PASS extracted test-all\n'
