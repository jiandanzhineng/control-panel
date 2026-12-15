import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

from bundle_official_games import prepare, safe_name, version


class BundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.games = self.root / "backend/games"
        self.games.mkdir(parents=True)
        (self.root / "scripts").mkdir()
        self.entries = []
        self.packages = {}
        self.requested = []

    def add(self, gid, version="1.0.1", **fields):
        meta = {"id": gid, "version": version}
        files = {
            "index.html": f'<script id="game-manifest">{json.dumps(meta)}</script>'.encode(),
            "audio/sound.wav": b"sound",
        }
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


if __name__ == "__main__":
    unittest.main()
