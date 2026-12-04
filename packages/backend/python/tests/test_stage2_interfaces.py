"""Stage 2 backend CLI and stdio subprocess verification."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

PY_ROOT = Path(__file__).resolve().parents[1]


class Stage2Interfaces(unittest.TestCase):
    def cli(self, *args, payload=None, expected=0):
        result = subprocess.run([sys.executable, "-B", "-m", "analysis_agent.cli", *map(str, args)],
                                input=None if payload is None else json.dumps(payload),
                                cwd=PY_ROOT, env={**os.environ, "PYTHONUTF8": "1"},
                                capture_output=True, encoding="utf-8", timeout=15)
        self.assertEqual(result.returncode, expected, result.stderr)
        self.assertNotIn("RuntimeWarning", result.stderr)
        return json.loads(result.stdout)

    def test_cli_stdio_parity_and_validation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain = root / "brain"
            material = root / "source.json"
            material.write_text(json.dumps({"text": "以后交接时先找接手人", "visibility": "public"}), encoding="utf-8")
            received = self.cli("ingest", "--input", material, "--kind", "interview", "--out", brain,
                                "--source-id", "meeting-1", "--leader-id", "leader-1")
            self.assertTrue(received["ok"])
            handle = received["whisper_ids"][0]
            reviews = self.cli("stdio", payload={"action": "list_whispers", "brain_dir": str(brain)})
            self.assertEqual(reviews["whispers"][0]["whisper_id"], handle)
            result = self.cli("stdio", payload={"action": "resolve_whisper", "brain_dir": str(brain),
                                                "whisper_id": handle, "decision": "adopt_new",
                                                "leader_id": "leader-1", "note": "已确认"})
            self.assertEqual(result["decision"]["leader_id"], "leader-1")
            compiled = self.cli("compile", "--brain", brain)
            self.assertEqual(compiled["compiled"]["version"], result["compiled"]["version"])
            failed = self.cli("stdio", payload={"action": "compile", "mode": "invalid"}, expected=1)
            self.assertFalse(failed["ok"])
