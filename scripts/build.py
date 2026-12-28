#!/usr/bin/env python3
"""Package the extension and point the website at the new ZIP.

    python3 scripts/build.py

Reads the version from extension/manifest.json, writes
www/downloads/sidesavant-v<version>.zip with the extension contents at the
archive root, then rewrites every `data-download` link and `data-version`
label in www/index.html. No dependencies beyond the Python standard library.
"""

from __future__ import annotations

import html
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
CHANGELOG = ROOT / "CHANGELOG.md"
CHANGELOG_PAGE = SITE / "changelog.html"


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



def read_changelog(version: str) -> str:
    """The changelog is written by hand; the build only refuses to ship
    without a section for this version."""
    if not CHANGELOG.exists():
        sys.exit("CHANGELOG.md is missing")
    text = CHANGELOG.read_text(encoding="utf-8")
    if not re.search(rf"^## {re.escape(version)}(?:\s|$)", text, re.MULTILINE):
        sys.exit(f"CHANGELOG.md has no '## {version}' section - write the release notes first")
    return text


def inline(text: str) -> str:
    out = html.escape(text, quote=False)
    out = re.sub(r"`([^`]+)`", r"<code>\1</code>", out)
    out = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", out)
    return out


def render_changelog(markdown: str) -> str:
    """A tiny Markdown subset: ##, ###, bullets and paragraphs."""
    out: list[str] = []
    para: list[str] = []
    items: list[str] = []

    def flush_para() -> None:
        if para:
            out.append("<p>" + " ".join(inline(line) for line in para) + "</p>")
            para.clear()

    def flush_list() -> None:
        if items:
            out.append("<ul>" + "".join(f"<li>{inline(item)}</li>" for item in items) + "</ul>")
            items.clear()

    for raw in markdown.splitlines():
        line = raw.rstrip()
        if line.startswith("# "):
            continue
        if line.startswith("### "):
            flush_para(); flush_list(); out.append(f"<h3>{inline(line[4:])}</h3>")
        elif line.startswith("## "):
            flush_para(); flush_list(); out.append(f"<h2>{inline(line[3:])}</h2>")
        elif line.startswith("- "):
            flush_para(); items.append(line[2:])
        elif not line.strip():
            flush_para(); flush_list()
        elif items:
            # A wrapped bullet continuation belongs to the open list item.
            items[-1] += " " + line.strip()
        else:
            para.append(line.strip())
    flush_para(); flush_list()
    return "\n".join(out)


PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SideSavant changelog</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<style>
@font-face { font-family: 'Timeless Serif'; src: url('fonts/TimelessSerifVF.woff2') format('woff2'); font-weight: 200 900; font-display: swap; }
@font-face { font-family: 'Timeless Sans'; src: url('fonts/TimelessSansVF.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
:root { --paper: #faf9f6; --cream: #f0ede8; --ink: #141311; --ink-2: #5c574f; --line: #d8d2c9; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font-family: 'Timeless Sans', sans-serif; -webkit-font-smoothing: antialiased; }
.wrap { max-width: 760px; margin: 0 auto; padding: 56px 24px 96px; }
.top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 48px; }
.brand { font-family: 'Timeless Serif', serif; font-size: 22px; }
.brand em { font-style: italic; }
.back { color: var(--ink-2); text-decoration: none; font-size: 15px; }
.back:hover { color: var(--ink); }
h1 { font-family: 'Timeless Serif', serif; font-weight: 300; font-size: 48px; letter-spacing: -0.02em; margin: 0 0 8px; }
.lede { color: var(--ink-2); font-size: 18px; margin: 0 0 40px; }
h2 { font-family: 'Timeless Serif', serif; font-weight: 400; font-size: 30px; margin: 44px 0 12px; padding-top: 20px; border-top: 1px solid var(--line); }
h2:first-of-type { border-top: 0; padding-top: 0; margin-top: 0; }
h3 { font-size: 15px; font-weight: 600; letter-spacing: .02em; margin: 26px 0 8px; }
ul { margin: 0 0 16px; padding-left: 20px; }
li { margin: 0 0 8px; font-size: 16.5px; line-height: 1.6; color: var(--ink-2); }
li strong, p strong { color: var(--ink); font-weight: 600; }
p { font-size: 16.5px; line-height: 1.6; color: var(--ink-2); }
code { font-family: ui-monospace, Menlo, monospace; font-size: 14px; background: var(--cream); padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top"><span class="brand">Side<em>Savant</em></span><a class="back" href="index.html">Back</a></div>
  <h1>Changelog</h1>
  <p class="lede">What changed in each version of the extension.</p>
{content}
</div>
</body>
</html>
"""


def write_changelog_page(markdown: str) -> None:
    content = render_changelog(markdown)
    CHANGELOG_PAGE.write_text(PAGE.replace("{content}", content), encoding="utf-8")
    print(f"  changelog -> {CHANGELOG_PAGE.relative_to(ROOT)}")

def main() -> None:
    version = read_version()
    changelog = read_changelog(version)
    print(f"Building SideSavant v{version}")
    build_zip(version)
    relink(version)
    write_changelog_page(changelog)
    print("Done. Open www/index.html to preview.")


if __name__ == "__main__":
    main()
