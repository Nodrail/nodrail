from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch
import tempfile

import version


class Versions(TestCase):
    def test_components_and_drift(self):
        for part, expected in (
            ("patch", "1.2.4"),
            ("minor", "1.3.0"),
            ("major", "2.0.0"),
        ):
            self.assertEqual(version.bump("1.2.3", part), expected)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for paths in version.PRODUCTS.values():
                for name, _, _ in paths:
                    (root / name).parent.mkdir(exist_ok=True, parents=True)
                    (root / name).write_bytes((version.ROOT / name).read_bytes())
            with patch.object(version, "ROOT", root):
                sdk = version.inspect("python")
                old = version.inspect("engine")
                version.inspect("engine", "minor")
                self.assertEqual(version.inspect("engine"), version.bump(old, "minor"))
                self.assertEqual(version.inspect("python"), sdk)
                self.assertEqual(
                    version.inspect("python", "patch"), version.bump(sdk, "patch")
                )
                plugin = root / "plugins/codex/plugin.json"
                plugin.write_text("{}")
                with self.assertRaises(ValueError):
                    version.inspect("engine", "major")


if __name__ == "__main__":
    main()
