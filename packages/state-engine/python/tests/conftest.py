from __future__ import annotations

import sys
from pathlib import Path

PYTHON_DIR = Path(__file__).resolve().parents[1]
MODULE_ROOT = Path(__file__).resolve().parents[2]
HARNESS_DIR = MODULE_ROOT / "test-harness" / "python"

for entry in (str(PYTHON_DIR), str(HARNESS_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)
