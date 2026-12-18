"""Prepare a clean release checkout. Shared by desktop and Flutter builds."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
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
# Published before package signing. All 37 files matched control-panel@7bfc9ec.
LEGACY_DIGESTS = {
    ("rc-car", "1.0.3"): "3231ed324198a8448adfe94940f6eed30d332dafe9a55108747962e321186dd6",
}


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
        bridge = rb"""<script\b[^>]*\bsrc\s*=\s*["']/bridge-api/game-runtime-bridge\.js(?:\?[^"']*)?["']"""
        if ("/" in core or not content.get(core)
                or not re.search(bridge, content["index.html"], re.I)):
            raise ValueError("Missing hosted game core or renderer bridge")
    return content


def verify_release(files, signers):
    signature = files.get("release.sig")
    if not signature or len(signature) > 4096:
        raise ValueError("Missing or invalid official release signature")
    inventory = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()
                 if name != "release.sig"}
    message = json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode("ascii")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "release.sig"
        path.write_bytes(signature)
        result = subprocess.run(
            ["ssh-keygen", "-Y", "verify", "-f", str(signers), "-I", "release",
             "-n", "undersilicon-game-v1", "-s", str(path)],
            input=message, capture_output=True, timeout=15)
        if result.returncode:
            raise ValueError("Invalid official release signature")


def prepare(root, client_version, apply=False, read=fetch, *, lock=False, snapshot=None):
    mobile = (root / "pubspec.yaml").is_file()
    games = root / ("assets/games" if mobile else "backend/games")
    if not games.is_dir() or games.resolve() != games:
        raise ValueError("Missing or linked games directory")
    raw = read("registry.json", 16 * 1024 * 1024)
    registry = json.loads(raw)
    entries = registry["games"]
    if registry["schemaVersion"] != 2 or not entries or not all(
            type(g.get("official")) is bool and type(g.get("test")) is bool
            and type(g.get("cacheable")) is bool for g in entries):
        raise ValueError("Missing authoritative game classifications")
    if len({row["id"] for row in entries}) != len(entries):
        raise ValueError("Duplicate registry id")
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
        baseline = directory
        if not mobile and gid == "surge-edging" and not directory.exists():
            baseline = root / "play-registry/games/surge-edging"
        if directory.resolve() != directory or baseline.resolve() != baseline:
            raise ValueError("Linked game folder")
        local = {}
        if (baseline / "index.html").exists():
            local = manifest((baseline / "index.html").read_bytes())
            if local["id"] != gid:
                raise ValueError("Bundled game id mismatch")
            if version(local["version"]) >= version(row["version"]):
                continue
        pin = {"version": row["version"], "sha256": row["packageSha256"]}
        candidates[gid] = pin
        if apply and snapshot is None and pins.get(gid) != pin:
            raise ValueError(f"{gid}: release changed, run --lock and review the new game set")
        files = unpack(row, read)
        actual = manifest(files["index.html"])
        if version(actual.get("minClientVersion") or "0.0.0") > current:
            raise ValueError(f"{gid}: incompatible embedded client requirement")
        needs_core = gid in ("pressure-edging-v2", "surge-edging") or local.get("runtime") == "host"
        if needs_core and actual.get("runtime") != "host":
            raise ValueError(f"{gid}: missing matching client core")
        legacy = LEGACY_DIGESTS.get((gid, row["version"]))
        if legacy and legacy != pin["sha256"]:
            raise ValueError(f"{gid}: historical release digest changed")
        if not legacy and (snapshot is not None or not (apply or lock)):
            verify_release(files, root / "scripts/official-game-signers")
        selected[gid] = (directory, files)
        print(f"Verified {gid} {row['version']} {row['packageSha256']}")
    print(f"Registry {hashlib.sha256(raw).hexdigest()}: {len(seen)} official, {len(selected)} new/upgraded")
    if lock:
        lock_path.write_text(json.dumps(candidates, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if apply and snapshot is None and candidates != pins:
        raise ValueError("Official game selection changed since release validation")
    if snapshot is not None:
        if not seen:
            raise ValueError("Empty official catalog")
        for gid, pin in pins.items():
            if gid not in candidates or version(candidates[gid]["version"]) < version(pin["version"]):
                raise ValueError(f"{gid}: missing or downgraded reviewed release")
            if candidates[gid]["version"] == pin["version"] and candidates[gid] != pin:
                raise ValueError(f"{gid}: reviewed package digest changed")
        record = {"clientVersion": client_version, "platform": "mobile" if mobile else "desktop",
                  "registrySha256": hashlib.sha256(raw).hexdigest(), "packages": candidates}
        snapshot.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")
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
    shared = games / "_shared"
    hosts = shared / "game-host-manifests.json"
    renderers = shared / "game-host-renderers.json"
    if not shared.exists():
        return
    manifests = {m["id"]: m for m in json.loads(hosts.read_text(encoding="utf-8"))}
    views = json.loads(renderers.read_text(encoding="utf-8"))
    for gid, (_, files) in selected.items():
        meta = manifest(files["index.html"])
        if meta.get("runtime") != "host":
            manifests.pop(gid, None)
            views.pop(gid, None)
            continue
        manifests[gid] = meta
        if gid == "pressure-edging-v2":
            (shared / "pressure-edging-v2-manifest.json").write_text(json.dumps(meta), encoding="utf-8")
        scripts = ["_shared/game-runtime-mobile-bridge.js", "_shared/game-i18n.js"]
        scripts.extend(f"{gid}/{name}" for name in ("i18n.js", "game.js") if name in files)
        views[gid] = {"scripts": scripts, "voices": sorted(
            name for name in files if name.startswith("voices/") and name.endswith(".mp3"))}
    hosts.write_text(json.dumps(list(manifests.values()), ensure_ascii=False), encoding="utf-8")
    renderers.write_text(json.dumps(views, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", action="store_true")
    action.add_argument("--bundle", action="store_true",
                        help="CI: verify one official snapshot, record its pins and install those exact bytes")
    action.add_argument("--lock", action="store_true", help="Verify candidate packages and pin them for CI")
    parser.add_argument("--version")
    args = parser.parse_args()
    if (args.apply or args.bundle) and os.environ.get("GITHUB_ACTIONS") != "true":
        parser.error("installation is reserved for disposable GitHub Actions checkouts")
    root = Path(__file__).resolve().parents[1]
    client = args.version or json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    prepare(root, client, args.apply or args.bundle, lock=args.lock,
            snapshot=root / "official-games.snapshot.json" if args.bundle else None)
