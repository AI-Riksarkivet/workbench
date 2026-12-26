"""Fails when a file holds a name the repository must not: the organisation it was made at, or the lakehouse's old one.

    uv run python scripts/forbidden_names.py [--root <repository>]

The repository is org-neutral: no file names that organisation or institution, nor links to it, in its contents or in
its path. The name is matched in any case, its two parts joined or split by any run of whitespace (a line break
included), hyphens or underscores.

The lakehouse is Sjöbod (`sjobod` where a machine reads it), and nothing answers to the name it had before, so a header,
a key or an address that still holds it is a fault no type checker sees. It is matched as a word of its own, or as a
part of an identifier (`old_url`, `OLD_URL`, `OldSource`), and not inside another word (`renewOrAsk`).

What is read, for both:

- every file git tracks and every untracked file `.gitignore` does not exclude, as the working tree holds it (so a new
  file fails before it is added, and the pre-commit hook judges the working tree, not the index);
- each file's bytes decoded as UTF-8 with every undecodable byte replaced, so a binary file whose bytes spell the name
  fails too;
- a symbolic link's target, as text, never the file it points at;
- each path.

What it cannot see: git's history and commit messages, the files `.gitignore` excludes (`node_modules/`, `.venv/`,
build output), and encoded content (a name inside base64, UTF-16 text or a compressed file passes).

A file that must still name it is listed in `scripts/forbidden-names.allow`, one entry per line, `<path><TAB><regex>`:
in that file a match inside a text the regex matches is exempt, and any other match fails. A path may have several
entries; blank lines and lines starting with `#` are ignored, and each entry carries its reason in a comment above it.
An entry naming a path git does not list, a regex that does not compile, or a missing list fails the run (exit 2). The
run says how many matches the list exempted. `make lint` (so `make check`), `dagger call lint` and the pre-commit hook
(`prek.toml`) run this.

The patterns are assembled from their parts so that this file does not match itself.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Final

from pydantic import BaseModel, ConfigDict


ALLOW_FILE: Final = "scripts/forbidden-names.allow"
HEAD, TAIL = "riks", "arkiv"
OLD = "ra" + "sk"
PATTERNS: Final = (
    re.compile(rf"{HEAD}[\s_-]*{TAIL}", re.IGNORECASE),
    re.compile(rf"(?<![A-Za-z0-9])(?:{OLD}|{OLD.upper()})(?![a-z0-9])|{OLD.capitalize()}(?![a-z])"),
)


class ListError(RuntimeError):
    """The files or the allow-list could not be read, so nothing was judged."""


class Allowed(BaseModel):
    """One entry of the allow-list: a match inside a text ``pattern`` matches, in the file at ``path``, is exempt."""

    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    path: str
    pattern: re.Pattern[str]


class Verdict(BaseModel):
    files: int
    findings: list[str]
    exempted: int


def allow_list(root: Path) -> list[Allowed]:
    listing = root / ALLOW_FILE
    if not listing.is_file():
        raise ListError(f"{ALLOW_FILE} is missing: the check runs only against its allow-list, even an empty one")
    entries: list[Allowed] = []
    for number, raw in enumerate(listing.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        path, tab, regex = line.partition("\t")
        if not tab or not regex.strip():
            raise ListError(f"{ALLOW_FILE}:{number}: an entry is `<path><TAB><regex>`, the text the file may hold")
        try:
            entries.append(Allowed(path=path.strip(), pattern=re.compile(regex.strip(), re.IGNORECASE)))
        except re.error as exc:
            raise ListError(f"{ALLOW_FILE}:{number}: the regex does not compile: {exc}") from exc
    return entries


def listed_paths(root: Path) -> list[str]:
    binary = shutil.which("git")
    if binary is None:
        raise ListError("git is not installed, and the files are listed through it")
    run = subprocess.run([binary, "ls-files", "-z", "-co", "--exclude-standard"], cwd=root, capture_output=True, check=False)  # noqa: S603 - a fixed binary, fixed arguments
    if run.returncode != 0:
        raise ListError(f"git ls-files failed: {run.stderr.decode(errors='replace').strip()}")
    return sorted({p for p in run.stdout.decode("utf-8", errors="replace").split("\0") if p})


def text_of(root: Path, path: str) -> str | None:
    """What is matched of the file at ``path``: its bytes as text, a link's target, or None where nothing stands."""
    full = root / path
    if full.is_symlink():
        return os.readlink(full)
    if not full.is_file():
        return None
    return full.read_bytes().decode("utf-8", errors="replace")


def judge(root: Path) -> Verdict:
    allow = allow_list(root)
    paths = listed_paths(root)
    unknown = sorted({entry.path for entry in allow} - set(paths))
    if unknown:
        raise ListError(f"{ALLOW_FILE} names paths git does not list: {', '.join(unknown)}")
    findings: list[str] = []
    exempted = 0
    for path in paths:
        if any(pattern.search(path) for pattern in PATTERNS):
            findings.append(f"{path}: in the file's path")
        text = text_of(root, path)
        if text is None:
            continue
        spans = [m.span() for entry in allow if entry.path == path for m in entry.pattern.finditer(text)]
        for match in sorted((m for pattern in PATTERNS for m in pattern.finditer(text)), key=lambda m: m.start()):
            if any(start <= match.start() and match.end() <= end for start, end in spans):
                exempted += 1
            else:
                line = text.count("\n", 0, match.start()) + 1
                findings.append(f"{path}:{line}: {match.group(0)!r}")
    return Verdict(files=len(paths), findings=findings, exempted=exempted)


def main() -> None:
    parser = argparse.ArgumentParser(description="No file holds a forbidden name, outside the allow-list.")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent, help="the repository to read")
    args = parser.parse_args()
    try:
        verdict = judge(args.root)
    except ListError as exc:
        print(f"forbidden-names: FAILED: {exc}", file=sys.stderr)
        raise SystemExit(2) from exc
    shown = " or ".join(f"/{pattern.pattern}/" for pattern in PATTERNS)
    if verdict.findings:
        print(f"forbidden-names: FAILED: no file may name {shown}; remove it, or allow the text in {ALLOW_FILE} with the reason:", file=sys.stderr)
        for finding in verdict.findings:
            print(f"  {finding}", file=sys.stderr)
        raise SystemExit(1)
    print(f"forbidden-names: no file names {shown} ({verdict.files} files, {verdict.exempted} matches exempted by {ALLOW_FILE})")


if __name__ == "__main__":
    main()
