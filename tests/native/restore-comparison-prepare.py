"""Prepare fresh synthetic legacy/candidate/default profiles without starting the app."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("performance_fixture", HERE / "performance-fixture.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)

parser = argparse.ArgumentParser()
parser.add_argument("--root", type=Path, required=True)
parser.add_argument("--exe", required=True)
parser.add_argument("--source-manifest", type=Path, required=True)
parser.add_argument("--source-sha256", required=True)
parser.add_argument("--first-port", type=int, required=True)
parser.add_argument("--modes", nargs="+", choices=["baseline","candidate","default"], default=["baseline","candidate"])
args = parser.parse_args()
root = args.root.resolve()
if root.exists():
    raise ValueError("Comparison root must be new")
assert hashlib.sha256(args.source_manifest.read_bytes()).hexdigest() == args.source_sha256
assert Path(args.exe).is_absolute()
assert len(set(args.modes)) == len(args.modes), "Each mode needs one fresh profile"
root.mkdir(parents=True)
configs = []
for index, mode in enumerate(args.modes):
    profile = root / mode
    fixture.create(profile, "ten-notes")
    data = profile / "appdata" / "PebbleNote"
    connection = sqlite3.connect((data / "pebblenote.db").as_uri() + "?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    expected = [dict(row) for row in connection.execute("SELECT id,title,content_text,doc FROM notes WHERE visible=1 ORDER BY id")]
    connection.close()
    assert len(expected) == 10
    expected_path = profile / "expected-notes.json"
    expected_path.write_text(json.dumps(expected, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    config = {
        "runId": root.name + "-" + mode, "comparisonMode": mode,
        "exe": args.exe, "expectedExeSha256": None,
        "sourceManifest": str(args.source_manifest.resolve()), "expectedSourceManifestSha256": args.source_sha256,
        "profileRoot": str(profile), "dataDir": str(data),
        "markerFile": str(profile / ".pebblenote-validation"),
        "cdpPort": args.first_port + index, "python": __import__("sys").executable,
        "rawCdpOnly": True, "startupMemory": {"samples": 60, "intervalMs": 1000},
        "expectedNotes": str(expected_path),
        "expectedNotesSha256": hashlib.sha256(expected_path.read_bytes()).hexdigest(),
        "expectedHarnessSha256": {
            "tests/native/" + name: hashlib.sha256((HERE / name).read_bytes()).hexdigest()
            for name in ("performance-memory.ps1", "startup-memory.mjs", "launch-raw.mjs", "cdp-raw.mjs", "performance-control.mjs", "restore-comparison.mjs", "restore-comparison-summary.mjs", "restore-environment.mjs", "host-context.mjs")
        },
        "env": {} if mode == "default" else {"PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY": "2" if mode == "candidate" else "legacy"},
        "bindingRequired": "Set expectedExeSha256 from the completed pinned artifact before execution",
    }
    if mode == "default":
        config["requireAbsentEnv"] = ["PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY"]
    config_path = profile / "config.json"
    config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    configs.append(str(config_path))
plan = {
    "preparedOnly": True, "executionAuthorized": False,
    "initialOrder": configs, "expectedExeSha256": None,
    "cacheBoundary": "Fresh separate WebView profiles; OS file cache is not flushed or controlled. Modes run in requested order; order bias remains.",
    "repeatDecision": "Start with one pair. Inspect validity, host load, startup peak and first/last presentation. If effect is small, inconsistent or order-sensitive, coordinate a new reverse-order pair with fresh profiles.",
    "gates": ["Root restore interruption runs finish first", "Root supplies completed EXE SHA256 and app-use handoff", "No other owned build/browser/native workload during the memory pair"],
}
(root / "comparison-plan.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps(plan, ensure_ascii=False))
