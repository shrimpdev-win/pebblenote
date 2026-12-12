"""Prepare two owned functional profiles; never start or modify an existing app."""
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
parser.add_argument("--base-config", type=Path, required=True)
parser.add_argument("--root", type=Path, required=True)
parser.add_argument("--only", choices=("order-flush", "transition"))
args = parser.parse_args()
base = json.loads(args.base_config.read_text(encoding="utf-8-sig"))
root = args.root.resolve()
assert not root.exists(), "Fresh functional profile root required"
assert hashlib.sha256(Path(base["exe"]).read_bytes()).hexdigest() == base["expectedExeSha256"]
assert hashlib.sha256(Path(base["sourceManifest"]).read_bytes()).hexdigest() == base["expectedSourceManifestSha256"]
root.mkdir(parents=True)
for offset, mode in enumerate(("order-flush", "transition")):
    if args.only and args.only != mode:
        continue
    profile = root / mode
    fixture.create(profile, "ten-notes")
    data = profile / "appdata" / "PebbleNote"
    conn = sqlite3.connect(data / "pebblenote.db")
    conn.row_factory = sqlite3.Row
    if mode == "order-flush":
        for index, note_id in enumerate((4, 9, 1, 7, 3, 10, 2, 6, 8, 5)):
            conn.execute("UPDATE notes SET z=?,always_on_top=?,x=?,y=?,w=?,h=? WHERE id=?", (
                101 + index * 13, int(note_id in (2, 7, 9)), 70 + index * 9, 70 + index * 7,
                280 + (index % 3) * 20, 260 + (index % 2) * 20, note_id))
    conn.commit()
    expected = [dict(row) for row in conn.execute("SELECT id,title,content_text,doc,x,y,w,h,z,always_on_top,visible FROM notes ORDER BY id")]
    assert len(expected) == 10
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    expected_path = profile / "expected-notes.json"
    expected_path.write_text(json.dumps(expected, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    config = {key: base[key] for key in ("exe", "expectedExeSha256", "sourceManifest", "expectedSourceManifestSha256", "python", "sourceBoundary")}
    config.update({
        "mode": mode, "runId": root.name + "-" + mode,
        "profileRoot": str(profile), "dataDir": str(data),
        "markerFile": str(profile / ".pebblenote-validation"),
        "cdpPort": 19460 + offset, "rawCdpOnly": True,
        "expectedNotes": str(expected_path),
        "expectedNotesSha256": hashlib.sha256(expected_path.read_bytes()).hexdigest(),
        "restorePolicy": "default", "env": {},
        "requireAbsentEnv": ["PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY"],
        "controlledForeground": bool(base.get("controlledForeground", False)),
        "evidenceDir": str(HERE.parents[1] / "docs" / "evidence" / (root.name + "-" + mode)),
    })
    (profile / "config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"preparedOnly": True, "mode": mode, "profile": str(profile), "notes": len(expected)}))
