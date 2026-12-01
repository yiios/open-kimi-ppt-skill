#!/usr/bin/env python3
"""Compatibility entry point for PPTX -> PPTD conversion.

Core logic lives in the Node implementation. This wrapper only keeps the
historical script name working for existing agent instructions.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


def find_cli() -> Path:
    here = Path(__file__).resolve()
    candidates = [
        here.parents[1] / "bin" / "open-kimi-ppt-skill.js",
        here.parents[3] / "bin" / "open-kimi-ppt-skill.js",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise SystemExit("open-kimi-ppt-skill Node CLI not found")


def main() -> int:
    node = shutil.which("node")
    if not node:
        raise SystemExit("Node.js 18+ is required")
    command = [node, str(find_cli()), "convert", *sys.argv[1:]]
    return subprocess.call(command)


if __name__ == "__main__":
    raise SystemExit(main())
