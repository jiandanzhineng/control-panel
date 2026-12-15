"""Prepare a clean release checkout. Shared by desktop and Flutter builds."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from urllib.request import HTTPRedirectHandler, build_opener
from zipfile import ZipFile

ORIGIN = "https://game.undersilicon.cn/"
MAX_PACKAGE = 128 * 1024 * 1024
MAX_UNPACKED = 256 * 1024 * 1024
MAX_FILES = 4096
ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,95}")
VERSION = re.compile(r"v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?")
SEMVER = re.compile(r"v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?")
MANIFEST = re.compile(r"""<script[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>(.*?)</script>""", re.I | re.S)
RESERVED = {"cores", "cache", "proxy", "node_modules", "manifest_index"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Unexpected redirect from game origin")


def fetch(path, limit):
    with build_opener(NoRedirect).open(ORIGIN + path, timeout=45) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"Oversized asset: {path}")
    return data


def version(raw):
    match = SEMVER.fullmatch(raw)
    if not match:
        raise ValueError(f"Invalid version: {raw!r}")
    pre = match.group(4)
    labels = tuple((0, int(v)) if v.isdigit() else (1, v) for v in pre.split(".")) if pre else ()
    return (*map(int, match.groups()[:3]), pre is None, labels)


def manifest(html):
    match = MANIFEST.search(html.decode("utf-8"))
    if not match:
        raise ValueError("Missing game manifest")
    return json.loads(match.group(1))


def test_game(row):
    return (row.get("test") is True or row.get("category") == "test"
            or "test" in (row.get("tags") or [])
            or row["id"] == "device-control" or row["id"].startswith(("qa-", "zz-"))
            or re.search(r"联调|[（(]测试[)）]|测试版|\bQA\b", row.get("title", ""), re.I))


def safe_name(name):
    for part in name.split("/"):
        if (not part or part.startswith(".") or part.endswith((" ", "."))
                or part.lower() == "node_modules"
                or re.search(r'[\\:*?"<>|\x00-\x1f]', part)
                or re.match(r"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", part, re.I)):
            raise ValueError(f"Unsafe package member: {name!r}")
    return name


def unpack(row, read):
    digest = row["packageSha256"]
    path = row["packageUrl"]
    if (not re.fullmatch("[0-9a-f]{64}", digest)
            or not re.fullmatch(r"packages/[a-zA-Z0-9_.+-]+\.zip", path)
            or not 0 < row["packageSize"] <= MAX_PACKAGE):
        raise ValueError("Invalid official package metadata")
    data = read(path, row["packageSize"])
    if len(data) != row["packageSize"] or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Package digest mismatch")
    files = row["files"]
    inventory = {safe_name(f["path"]): f for f in files}
    if (not 0 < len(files) <= MAX_FILES or len({p.casefold() for p in inventory}) != len(files)
            or sum(f["size"] for f in files) > MAX_UNPACKED):
        raise ValueError("Invalid file inventory")
    content = {}
    with ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            name = safe_name(info.filename)
            expected = inventory.pop(name, None)
            mode = stat.S_IFMT(info.external_attr >> 16)
            if (not expected or mode not in (0, stat.S_IFREG)
                    or info.file_size != expected["size"] or info.file_size > MAX_UNPACKED):
                raise ValueError(f"Unexpected file: {name}")
            value = archive.read(info)
            if hashlib.sha256(value).hexdigest() != expected["sha256"]:
                raise ValueError(f"File digest mismatch: {name}")
            content[name] = value
    if inventory:
        raise ValueError("Incomplete game package")
    actual = manifest(content["index.html"])
    if actual.get("id") != row["id"] or actual.get("version") != row["version"] or test_game(actual):
        raise ValueError("Game identity or test status mismatch")
    if actual.get("runtime") == "host":
        core = actual.get("core", "game-core.js")
        if "/" in core or core not in content or b"game-runtime-bridge.js" not in content["index.html"]:
            raise ValueError("Missing hosted game core or renderer bridge")
    return content


def prepare(root, client_version, apply=False, read=fetch, *, lock=False):
    mobile = (root / "pubspec.yaml").is_file()
    games = root / ("assets/games" if mobile else "backend/games")
    if not games.is_dir() or games.resolve() != games:
        raise ValueError("Missing or linked games directory")
    raw = read("registry.json", 16 * 1024 * 1024)
    registry = json.loads(raw)
    entries = registry["games"]
    if registry["schemaVersion"] != 2 or not entries or not all(
            type(g.get("official")) is bool and type(g.get("test")) is bool for g in entries):
        raise ValueError("Missing authoritative game classifications")
    current = version(client_version)
    lock_path = root / "scripts/official-games.lock.json"
    pins = json.loads(lock_path.read_text(encoding="utf-8")) if lock_path.exists() else {}
    candidates = {}
    selected = {}
    seen = set()
    for row in entries:
        if not row["official"] or test_game(row) or not row.get("cacheable"):
            continue
        gid = safe_name(row["id"])
        if not ID.fullmatch(gid) or gid in RESERVED or gid in seen:
            raise ValueError(f"Invalid or duplicate official ID: {gid}")
        seen.add(gid)
        if not VERSION.fullmatch(row["version"]) or version(row.get("minClientVersion") or "0.0.0") > current:
            continue
        directory = games / gid
        if not mobile and gid == "surge-edging" and not directory.exists():
            directory = root / "play-registry/games/surge-edging"
        if directory.resolve() != directory:
            raise ValueError("Linked game folder")
        if (directory / "index.html").exists():
            local = manifest((directory / "index.html").read_bytes())
            if local["id"] != gid:
                raise ValueError("Bundled game id mismatch")
            if version(local["version"]) >= version(row["version"]):
                continue
        if gid in ("pressure-edging-v2", "surge-edging") and row["manifest"].get("runtime") != "host":
            print(f"{gid}: renderer requires a matching client core; keeping bundled version")
            continue
        pin = {"version": row["version"], "sha256": row["packageSha256"]}
        candidates[gid] = pin
        if apply and pins.get(gid) != pin:
            raise ValueError(f"{gid}: release changed, run --lock and review the new game set")
        selected[gid] = (directory, unpack(row, read))
        print(f"Verified {gid} {row['version']} {row['packageSha256']}")
    print(f"Registry {hashlib.sha256(raw).hexdigest()}: {len(seen)} official, {len(selected)} new/upgraded")
    if lock:
        lock_path.write_text(json.dumps(candidates, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if apply and candidates != pins:
        raise ValueError("Official game selection changed since release validation")
    if not apply or not selected:
        return list(selected)
    # Only mutate a disposable CI checkout, never an installed application.
    with tempfile.TemporaryDirectory(dir=root) as temporary:
        staging = Path(temporary)
        for gid, (_, files) in selected.items():
            for name, data in files.items():
                dest = staging / gid / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
        for gid, (directory, _) in selected.items():
            if directory.exists():
                directory.rename(staging / (".old-" + gid))
            (staging / gid).rename(directory)
        if mobile:
            update_flutter_assets(root, games, selected)
    return list(selected)


def update_flutter_assets(root, games, selected):
    index = games / "manifest_index.json"
    doc = json.loads(index.read_text(encoding="utf-8"))
    doc["games"] = list(dict.fromkeys([*doc["games"], *selected]))
    index.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    spec = root / "pubspec.yaml"
    lines = spec.read_text(encoding="utf-8").splitlines()
    prefixes = tuple(f"    - assets/games/{gid}/" for gid in selected)
    lines = [line for line in lines if not line.startswith(prefixes)]
    insert = lines.index("    - assets/games/") + 1
    # List exact files as JSON-quoted YAML scalars. No game filename becomes YAML.
    lines[insert:insert] = [
        "    - " + json.dumps(f"assets/games/{gid}/{name}")
        for gid, (_, files) in selected.items() for name in sorted(files)
    ]
    spec.write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", action="store_true")
    action.add_argument("--lock", action="store_true", help="Verify candidate packages and pin them for CI")
    parser.add_argument("--version")
    args = parser.parse_args()
    if args.apply and os.environ.get("GITHUB_ACTIONS") != "true":
        parser.error("--apply is reserved for disposable GitHub Actions checkouts")
    root = Path(__file__).resolve().parents[1]
    client = args.version or json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    prepare(root, client, args.apply, lock=args.lock)
