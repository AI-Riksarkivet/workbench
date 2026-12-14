"""Sets up the Claude Code plugins `.claude/settings.json` enables, for `make claude-bootstrap`.

    uv run python scripts/claude_bootstrap.py

The marketplaces the file declares are added where they are missing. A marketplace an enabled plugin comes from that
the file does not declare (the skills' own, whose address is not this repository's to give) must already be configured
on the host, in the person's own settings: the run stops, naming it, when it is not. Each enabled plugin not yet
installed for this checkout is installed at project scope, and a failed install fails the run with the CLI's answer.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Final


ROOT: Final = Path(__file__).resolve().parent.parent
SETTINGS: Final = ROOT / ".claude/settings.json"


class BootstrapError(RuntimeError):
    """A step could not be done; the message says which and why."""


def claude(*args: str) -> str:
    binary = shutil.which("claude")
    if binary is None:
        raise BootstrapError("the claude CLI is not installed: install Claude Code first")
    run = subprocess.run([binary, *args], cwd=ROOT, capture_output=True, text=True, check=False)  # noqa: S603 - a fixed binary, arguments from the settings file
    if run.returncode != 0:
        raise BootstrapError(f"claude {' '.join(args)} failed: {(run.stderr or run.stdout).strip()}")
    return run.stdout


def listed(*args: str) -> list[dict[str, Any]]:
    answer = json.loads(claude(*args, "--json"))
    if not isinstance(answer, list):
        raise BootstrapError(f"claude {' '.join(args)} --json answered no list")
    return [entry for entry in answer if isinstance(entry, dict)]


def main() -> None:
    settings = json.loads(SETTINGS.read_text(encoding="utf-8"))
    declared: dict[str, Any] = settings.get("extraKnownMarketplaces", {})
    enabled = [plugin for plugin, on in settings.get("enabledPlugins", {}).items() if on]
    try:
        configured = {entry.get("name") for entry in listed("plugin", "marketplace", "list")}
        for name, entry in declared.items():
            if name not in configured:
                print(f"    + marketplace {name}")
                claude("plugin", "marketplace", "add", entry["source"]["repo"])
                configured.add(name)
        absent = sorted({plugin.partition("@")[2] for plugin in enabled} - configured)
        if absent:
            raise BootstrapError(
                f"the marketplace(s) {', '.join(absent)} that enabled plugins come from are not configured on this host:"
                " add the marketplace first (`claude plugin marketplace add <address>`, or your own ~/.claude/settings.json);"
                " its address is the owner's to give"
            )
        here = str(ROOT)
        installed = {entry.get("id") for entry in listed("plugin", "list") if entry.get("scope") == "project" and entry.get("projectPath") == here}
        for plugin in enabled:
            if plugin not in installed:
                print(f"    + {plugin}")
                claude("plugin", "install", plugin, "-s", "project")
    except BootstrapError as exc:
        print(f"  !! {exc}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
