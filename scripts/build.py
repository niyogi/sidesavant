#!/usr/bin/env python3
"""Package the extension and point the website at the new ZIP.

    python3 scripts/build.py

Reads the version from extension/manifest.json, writes
www/downloads/sidesavant-v<version>.zip with the extension contents at the
archive root, then rewrites every `data-download` link and `data-version`
label in www/index.html. No dependencies beyond the Python standard library.
"""

from __future__ import annotations

import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "extension"
SITE = ROOT / "www"
INDEX = SITE / "index.html"
DOWNLOADS = SITE / "downloads"


def read_version() -> str:
    manifest = EXTENSION / "manifest.json"
    if not manifest.exists():
        sys.exit(f"manifest not found: {manifest}")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    version = str(data.get("version") or "").strip()
    if not version:
        sys.exit("extension/manifest.json has no version")
    return version


def build_zip(version: str) -> Path:
    DOWNLOADS.mkdir(parents=True, exist_ok=True)
    out = DOWNLOADS / f"sidesavant-v{version}.zip"
    files = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(EXTENSION.rglob("*")):
            if path.is_dir() or path.is_symlink():
                continue
            rel = path.relative_to(EXTENSION)
            if any(part.startswith(".") for part in rel.parts):
                continue
            if "__MACOSX" in rel.parts:
                continue
            archive.write(path, rel.as_posix())
            files += 1
    print(f"  {files} files -> {out.relative_to(ROOT)} ({out.stat().st_size / 1024:.0f} KB)")
    return out


def relink(version: str) -> None:
    if not INDEX.exists():
        sys.exit(f"site page not found: {INDEX}")
    html = INDEX.read_text(encoding="utf-8")
    download = f"downloads/sidesavant-v{version}.zip"

    def fix_anchor(match: re.Match[str]) -> str:
        tag = match.group(0)
        if re.search(r'href="[^"]*"', tag):
            return re.sub(r'href="[^"]*"', f'href="{download}"', tag)
        return tag[:-1] + f' href="{download}">'

    html, anchors = re.subn(r"<a\b[^>]*\bdata-download\b[^>]*>", fix_anchor, html)
    html, labels = re.subn(
        r"(<span\b[^>]*\bdata-version\b[^>]*>)[^<]*(</span>)",
        lambda m: f"{m.group(1)}v{version}{m.group(2)}",
        html,
    )
    INDEX.write_text(html, encoding="utf-8")
    print(f"  {anchors} download link(s), {labels} version label(s) -> {download}")


def main() -> None:
    version = read_version()
    print(f"Building SideSavant v{version}")
    build_zip(version)
    relink(version)
    print("Done. Open www/index.html to preview.")


if __name__ == "__main__":
    main()
