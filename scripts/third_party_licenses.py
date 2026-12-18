#!/usr/bin/env python3
# makes src/third-party-licenses.txt: every Rust crate and JavaScript package that ends up inside
# Lecture (and Lecture Pro, and its brain helper), with the license text each one ships with.
# only what's built into the app counts, not the tools used to build it (dev and build-only
# dependencies are left out). run it again after adding or updating a dependency:
#
#   python3 scripts/third_party_licenses.py src-tauri ../lecture-pro/src-tauri ../lecture-pro/brain
#
# each argument is a folder with a Cargo.toml. the JavaScript packages come from this folder's
# node_modules (run npm install first)

import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
OUT = HERE / "src" / "third-party-licenses.txt"
# the Macs Lecture runs on
TARGET = "aarch64-apple-darwin"
LICENSE_NAMES = ("license", "licence", "copying", "notice", "unlicense")
# the standard texts (from spdx.org's license list), for libraries that don't ship their own
STANDARD = HERE / "scripts" / "license-texts"
# pdf.js lists a canvas package for running in Node. the app runs pdf.js in its window, where
# that package is never used or bundled
NOT_BUNDLED = ("@napi-rs/",)


def license_files(folder):
    found = []
    try:
        names = sorted(os.listdir(folder))
    except OSError:
        return found
    for name in names:
        lower = name.lower()
        path = Path(folder) / name
        if path.is_file() and lower.startswith(LICENSE_NAMES) and not lower.endswith((".rs", ".js", ".ts", ".json", ".py")):
            try:
                found.append(path.read_text(encoding="utf-8", errors="replace").strip())
            except OSError:
                pass
    return found


# every crate a Cargo.toml folder builds into its program: follows the normal dependencies only
def rust_crates(folder):
    metadata = json.loads(
        subprocess.run(
            ["cargo", "metadata", "--format-version", "1", "--filter-platform", TARGET, "--manifest-path", str(Path(folder) / "Cargo.toml")],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    )
    packages = {package["id"]: package for package in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    waiting = list(metadata["workspace_members"])
    seen = set()
    while waiting:
        current = waiting.pop()
        if current in seen:
            continue
        seen.add(current)
        for dep in nodes[current]["deps"]:
            if any(kind["kind"] is None for kind in dep["dep_kinds"]):
                waiting.append(dep["pkg"])
    crates = []
    for package_id in seen:
        package = packages[package_id]
        # our own code (path dependencies) isn't third party
        if package["source"] is None:
            continue
        crates.append(
            {
                "name": package["name"],
                "version": package["version"],
                "license": package.get("license") or "see its license file",
                "where": package.get("repository") or "",
                "texts": license_files(Path(package["manifest_path"]).parent),
            }
        )
    return crates


# the JavaScript packages the app's pages are built from (not the build tools)
def js_packages():
    listed = subprocess.run(["npm", "ls", "--omit=dev", "--all", "--parseable"], cwd=HERE, capture_output=True, text=True).stdout
    packages = []
    for line in listed.splitlines():
        folder = Path(line.strip())
        if folder == HERE or "node_modules" not in folder.parts:
            continue
        try:
            manifest = json.loads((folder / "package.json").read_text())
        except (OSError, ValueError):
            continue
        if manifest.get("name", "").startswith(NOT_BUNDLED):
            continue
        license_name = manifest.get("license")
        if isinstance(license_name, dict):
            license_name = license_name.get("type")
        where = manifest.get("repository") or ""
        if isinstance(where, dict):
            where = where.get("url", "")
        packages.append(
            {
                "name": manifest.get("name", folder.name),
                "version": manifest.get("version", ""),
                "license": license_name or "see its license file",
                "where": where,
                "texts": license_files(folder),
            }
        )
    return packages


def main():
    folders = sys.argv[1:] or ["src-tauri"]
    crates = {}
    for folder in folders:
        for crate in rust_crates(HERE / folder if not Path(folder).is_absolute() else folder):
            crates[(crate["name"], crate["version"])] = crate
    packages = {(package["name"], package["version"]): package for package in js_packages()}

    lines = [
        "Every library inside Lecture and Lecture Pro, with its license",
        "",
        "Made by scripts/third_party_licenses.py from the Rust crates and JavaScript packages the",
        "app, Lecture Pro and its helper are built from. Thank you to everyone who made them.",
        "",
    ]
    # each license text once, with every library that ships it
    texts = {}
    no_text = {}

    def section(title, items):
        lines.append(f"{title} ({len(items)})")
        lines.append("")
        for item in sorted(items, key=lambda item: (item["name"].lower(), item["version"])):
            where = f"  {item['where']}" if item["where"] else ""
            lines.append(f"  {item['name']} {item['version']}: {item['license']}{where}")
            label = f"{item['name']} {item['version']}"
            if item["texts"]:
                for text in item["texts"]:
                    texts.setdefault(text, []).append(label)
            else:
                no_text.setdefault(item["license"], []).append(label)
        lines.append("")

    section("Rust crates", list(crates.values()))
    section("JavaScript packages", list(packages.values()))

    # a library without its own license file gets its license's standard text. for "A OR B" the
    # first one there's a text for
    for license_name, names in sorted(no_text.items()):
        options = [part.strip("() ") for part in license_name.replace("/", " OR ").split(" OR ")]
        standard = next((STANDARD / f"{option}.txt" for option in options if (STANDARD / f"{option}.txt").is_file()), None)
        if standard is None:
            sys.exit(f"no standard text for {license_name} ({', '.join(names)}): add it to scripts/license-texts")
        text = f"{standard.stem} (the standard text, as these don't ship their own)\n\n" + standard.read_text(encoding="utf-8").strip()
        texts.setdefault(text, []).extend(names)

    for text, names in sorted(texts.items(), key=lambda item: sorted(item[1])[0].lower()):
        lines.append("=" * 80)
        lines.append(", ".join(sorted(names)))
        lines.append("=" * 80)
        lines.append(text)
        lines.append("")

    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"{len(crates)} crates, {len(packages)} packages, {len(texts)} license texts -> {OUT.relative_to(HERE)}")


if __name__ == "__main__":
    main()
