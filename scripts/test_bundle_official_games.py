import hashlib
import io
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

from bundle_official_games import prepare, safe_name, version


class BundleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.key = Path(temp.name) / "testkey"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(cls.key)], check=True)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.games = self.root / "backend/games"
        self.games.mkdir(parents=True)
        (self.root / "scripts").mkdir()
        (self.root / "scripts/official-game-signers").write_text(
            "release " + self.key.with_suffix(".pub").read_text(), encoding="utf-8")
        self.entries = []
        self.packages = {}
        self.requested = []

    def add(self, gid, version="1.0.1", *, manifest_fields=None, extra=None, html="", sign=True, **fields):
        meta = {"id": gid, "version": version, **(manifest_fields or {})}
        files = {
            "index.html": f'<script id="game-manifest">{json.dumps(meta)}</script>{html}'.encode(),
            "audio/sound.wav": b"sound",
            **(extra or {}),
        }
        if sign:
            inventory = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
            files["release.sig"] = subprocess.run(
                ["ssh-keygen", "-Y", "sign", "-n", "undersilicon-game-v1", "-f", str(self.key)],
                input=json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode(),
                capture_output=True, check=True).stdout
        data = io.BytesIO()
        with ZipFile(data, "w") as archive:
            for key, value in files.items():
                archive.writestr(key, value)
        url = f"packages/{gid}.zip"
        self.packages[url] = data.getvalue()
        row = dict(meta, manifest=meta, official=True, test=False, cacheable=True, packageUrl=url,
                   packageSize=len(data.getvalue()), packageSha256=hashlib.sha256(data.getvalue()).hexdigest(),
                   files=[dict(path=k, sha256=hashlib.sha256(v).hexdigest(), size=len(v)) for k, v in files.items()])
        row.update(fields)
        self.entries.append(row)
        return row

    def read(self, url, limit):
        if url == "registry.json":
            return json.dumps({"schemaVersion": 2, "games": self.entries}).encode()
        self.requested.append(url)
        return self.packages[url]

    def run_bundle(self):
        prepare(self.root, "1.0.44", False, self.read, lock=True)
        self.requested.clear()
        return prepare(self.root, "1.0.44", True, self.read)

    def test_shipping_requires_reviewed_digest(self):
        self.add("new")
        prepare(self.root, "1.0.44", False, self.read, lock=True)
        self.entries.clear()
        self.add("new", version="1.0.2")
        with self.assertRaisesRegex(ValueError, "release changed"):
            prepare(self.root, "1.0.44", True, self.read)
        self.assertFalse((self.games / "new").exists())

    def test_prerelease_client_is_not_a_stable_release(self):
        self.add("new", minClientVersion="1.0.44")
        self.assertEqual(prepare(self.root, "1.0.44-beta.5", False, self.read), [])
        self.assertLess(version("1.0.44-rc.1"), version("1.0.44"))
        self.assertLess(version("1.0.44-beta.2"), version("1.0.44-beta.11"))
        self.assertEqual(version("1.0.44+123"), version("1.0.44"))

    def test_eligibility_and_upgrade(self):
        for gid in ["qa-sample", "zz-debug", "device-control"]:
            self.add(gid)
        self.add("probe", test=True)
        self.add("author", official=False)
        self.add("future", minClientVersion="2.0.0")
        self.add("beta", version="1.1.0-beta.1")
        self.add("real")
        self.assertEqual(self.run_bundle(), ["real"])
        self.assertEqual(self.requested, ["packages/real.zip"])
        old = self.games / "real/audio/extra.txt"
        old.write_bytes(b"obsolete")
        self.entries.clear()
        self.add("real", version="1.0.0")
        self.assertEqual(self.run_bundle(), [])
        self.assertTrue(old.exists())
        self.entries.clear()
        self.add("real", version="1.0.2")
        self.assertEqual(self.run_bundle(), ["real"])
        self.assertFalse(old.exists())

    def test_flutter_index_and_subfolders(self):
        games = self.root / "assets/games"
        games.mkdir(parents=True)
        spec = self.root / "pubspec.yaml"
        spec.write_text("flutter:\n  assets:\n    - assets/games/\n", encoding="utf-8")
        index = games / "manifest_index.json"
        index.write_text('{"games":["local"]}', encoding="utf-8")
        self.add("new")
        self.assertEqual(self.run_bundle(), ["new"])
        self.assertEqual(json.loads(index.read_text())["games"], ["local", "new"])
        self.assertIn("assets/games/new/audio/sound.wav", spec.read_text())
        self.assertEqual((games / "new/audio/sound.wav").read_bytes(), b"sound")

    def test_bad_digest_does_not_partially_install(self):
        self.add("first")
        self.add("second", packageSha256="0" * 64)
        with self.assertRaisesRegex(ValueError, "digest"):
            self.run_bundle()
        self.assertFalse((self.games / "first").exists())

    def test_files_are_verified_separately(self):
        self.add("new")["files"][0]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "digest"):
            self.run_bundle()

    def test_reject_missing_classification_or_external_package(self):
        row = self.add("new", packageUrl="https://invalid.example/package.zip")
        with self.assertRaises(ValueError):
            self.run_bundle()
        del row["official"]
        with self.assertRaisesRegex(ValueError, "classifications"):
            self.run_bundle()
        self.assertEqual(self.requested, [])

    def test_paths(self):
        for path in ["a/../b", "aux.txt", "dir\\name", "x:stream", "/absolute", ".hidden", "node_modules/file"]:
            with self.assertRaises(ValueError):
                safe_name(path)

    def bundle(self):
        self.snapshot = self.root / "official-games.snapshot.json"
        return prepare(self.root, "1.0.44", True, self.read, snapshot=self.snapshot)

    def test_auto_snapshot_no_manual_lock_and_no_second_read(self):
        self.add("third-party", official=False)
        self.add("testing", test=True)
        self.add("future", minClientVersion="1.0.45")
        row = self.add("real")
        self.assertEqual(self.bundle(), ["real"])
        self.assertEqual(self.requested, ["packages/real.zip"])
        info = json.loads(self.snapshot.read_text())
        self.assertEqual(info["packages"], {"real": {"version": "1.0.1", "sha256": row["packageSha256"]}})
        self.assertEqual(info["platform"], "desktop")
        self.assertEqual((self.games / "real/audio/sound.wav").read_bytes(), b"sound")

    def test_auto_rejects_embedded_incompatible_game_before_writes(self):
        self.add("good")
        self.add("bad", manifest_fields={"minClientVersion": "2.0.1"}, minClientVersion="1.0.0")
        with self.assertRaisesRegex(ValueError, "incompatible"):
            self.bundle()
        self.assertFalse(self.snapshot.exists())
        self.assertFalse((self.games / "good").exists())

    def test_auto_keeps_reviewed_floor_and_refuses_replacement(self):
        self.add("real")
        prepare(self.root, "1.0.44", False, self.read, lock=True)
        self.entries.clear()
        self.add("real", extra={"added.txt": b"unexpected"})
        with self.assertRaisesRegex(ValueError, "digest changed"):
            self.bundle()
        self.entries.clear()
        self.add("real", "1.0.0")
        with self.assertRaisesRegex(ValueError, "downgraded"):
            self.bundle()
        self.entries.clear()
        self.add("real", "1.0.2")
        self.assertEqual(self.bundle(), ["real"])

    def test_auto_rejects_missing_legacy_core_and_duplicate_id(self):
        self.add("surge-edging")
        with self.assertRaisesRegex(ValueError, "missing matching"):
            self.bundle()
        self.add("surge-edging", official=False)
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            self.bundle()

    def test_auto_rejects_unsigned_and_forged_inventory(self):
        self.add("demo", sign=False)
        with self.assertRaisesRegex(ValueError, "signature"):
            self.bundle()
        self.entries.clear()
        self.add("demo")
        with ZipFile(io.BytesIO(self.packages["packages/demo.zip"])) as z:
            signature = z.read("release.sig")
        self.entries.clear()
        self.add("demo", sign=False, extra={"other.js": b"modified", "release.sig": signature})
        with self.assertRaisesRegex(ValueError, "signature"):
            self.bundle()
        self.assertFalse((self.games / "demo").exists())

    def test_legacy_allowance_never_trusts_a_name_or_version_alone(self):
        self.add("rc-car", "1.0.3", sign=False)
        with self.assertRaisesRegex(ValueError, "historical release digest"):
            self.bundle()
        self.entries.clear()
        self.add("rc-car", "1.0.4", sign=False)
        with self.assertRaisesRegex(ValueError, "signature"):
            self.bundle()

    def test_legacy_renderer_is_baseline_not_upgrade_target(self):
        old = self.root / "play-registry/games/surge-edging/index.html"
        old.parent.mkdir(parents=True)
        old.write_text('<script id="game-manifest">{"id":"surge-edging","version":"1.0.0"}</script>')
        self.add("surge-edging", manifest_fields={"runtime": "host"},
                 html='<script src="/bridge-api/game-runtime-bridge.js"></script>',
                 extra={"game-core.js": b"new core"})
        self.bundle()
        self.assertEqual((self.games / "surge-edging/game-core.js").read_bytes(), b"new core")
        self.assertIn("1.0.0", old.read_text())

    def test_flutter_refreshes_hosted_resources(self):
        shared = self.root / "assets/games/_shared"
        shared.mkdir(parents=True)
        (self.root / "pubspec.yaml").write_text("flutter:\n  assets:\n    - assets/games/\n")
        (shared.parent / "manifest_index.json").write_text('{"games":[]}')
        hosts = shared / "game-host-manifests.json"
        hosts.write_text('[{"id":"demo","version":"1.0.0"}]')
        views = shared / "game-host-renderers.json"
        views.write_text('{}')
        self.add("demo", manifest_fields={"runtime": "host"},
                 html='<script src="/bridge-api/game-runtime-bridge.js"></script>',
                 extra={"game-core.js": b"script", "game.js": b"script", "voices/en/start.mp3": b"audio"})
        self.bundle()
        self.assertEqual(json.loads(hosts.read_text())[0]["version"], "1.0.1")
        self.assertEqual(json.loads(views.read_text())["demo"]["voices"], ["voices/en/start.mp3"])


if __name__ == "__main__":
    unittest.main()
